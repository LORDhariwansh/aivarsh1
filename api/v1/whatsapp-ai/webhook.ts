import {
  ConfigError,
  getWebhookEventConfig,
  getWebhookVerifyConfig,
  type EnvSource,
} from '../../../lib/config.js';
import {
  errorResponse,
  initRequestContext,
  jsonResponse,
  methodNotAllowedResponse,
  textResponse,
  type ResponseContext,
} from '../../../lib/http.js';
import { type Logger } from '../../../lib/logger.js';
import {
  InvalidWebhookStructureError,
  parseWhatsAppWebhookPayload,
} from '../../../lib/meta/whatsapp.js';
import {
  MAX_WEBHOOK_BODY_BYTES,
  PayloadTooLargeError,
  readRawBodyWithLimit,
  timingSafeEqualString,
  verifyMetaWebhookSignature,
} from '../../../lib/security.js';
import { defaultIdempotencyStore, type IdempotencyStore } from '../../../lib/storage.js';

export interface WebhookHandlerDeps {
  env?: EnvSource;
  idempotencyStore?: IdempotencyStore;
  maxBodyBytes?: number;
}

const MAX_CHALLENGE_LENGTH = 256;

async function handleWebhookVerification(
  ctx: ResponseContext,
  env: EnvSource,
  logger: Logger
): Promise<Response> {
  let verifyConfig;
  try {
    verifyConfig = getWebhookVerifyConfig(env);
  } catch (err) {
    const missing = err instanceof ConfigError ? err.missingKeys.length : 0;
    logger.error('webhook_verify_config_missing', { missingKeyCount: missing });
    return errorResponse(ctx, 500, 'SERVER_CONFIG_ERROR', 'Webhook verification is not configured.');
  }

  const url = new URL(ctx.request.url);
  const mode = url.searchParams.get('hub.mode')?.trim() ?? '';
  const verifyToken = url.searchParams.get('hub.verify_token')?.trim() ?? '';
  const challenge = url.searchParams.get('hub.challenge') ?? '';

  if (!mode || !verifyToken || !challenge || challenge.length > MAX_CHALLENGE_LENGTH) {
    logger.warn('webhook_verify_missing_params', {
      hasMode: Boolean(mode),
      hasVerifyToken: Boolean(verifyToken),
      hasChallenge: Boolean(challenge),
    });
    return errorResponse(
      ctx,
      400,
      'INVALID_VERIFICATION_PARAMETERS',
      'Missing or invalid webhook verification query parameters.'
    );
  }

  const modeMatches = mode === 'subscribe';
  const tokenMatches = timingSafeEqualString(verifyToken, verifyConfig.metaWebhookVerifyToken);

  if (!modeMatches || !tokenMatches) {
    logger.warn('webhook_verify_forbidden', { modeMatches });
    return textResponse(ctx, 403, 'Forbidden');
  }

  logger.info('webhook_verify_succeeded');
  return textResponse(ctx, 200, challenge);
}

async function handleWebhookEventPost(
  ctx: ResponseContext,
  env: EnvSource,
  deps: WebhookHandlerDeps,
  logger: Logger
): Promise<Response> {
  let eventConfig;
  try {
    eventConfig = getWebhookEventConfig(env);
  } catch (err) {
    const missing = err instanceof ConfigError ? err.missingKeys.length : 0;
    logger.error('webhook_event_config_missing', { missingKeyCount: missing });
    return errorResponse(ctx, 500, 'SERVER_CONFIG_ERROR', 'Webhook receiver is not configured.');
  }

  // 1. Read raw bytes with strict payload limit
  let rawBody: Buffer;
  try {
    rawBody = await readRawBodyWithLimit(
      ctx.request,
      deps.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES
    );
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      logger.warn('webhook_payload_too_large');
      return errorResponse(ctx, 413, 'PAYLOAD_TOO_LARGE', 'Webhook payload exceeds size limit.');
    }
    logger.error('webhook_body_read_error', { error: err });
    return errorResponse(ctx, 400, 'BODY_READ_ERROR', 'Failed to read request body.');
  }

  // 2. Verify Meta X-Hub-Signature-256 against exact raw body bytes
  const signatureHeader = ctx.request.headers.get('x-hub-signature-256');
  const isValidSignature = verifyMetaWebhookSignature(
    rawBody,
    signatureHeader,
    eventConfig.metaAppSecret
  );

  if (!isValidSignature) {
    logger.warn('webhook_invalid_signature', {
      hasSignatureHeader: Boolean(signatureHeader),
    });
    return errorResponse(
      ctx,
      401,
      'INVALID_WEBHOOK_SIGNATURE',
      'Webhook HMAC signature verification failed.'
    );
  }

  // 3. Parse JSON safely
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawBody.toString('utf8')) as unknown;
  } catch {
    logger.warn('webhook_invalid_json');
    return errorResponse(ctx, 400, 'INVALID_JSON_PAYLOAD', 'Request body must be valid JSON.');
  }

  // 4. Validate structure and normalize message / status / unsupported events
  let batch;
  try {
    batch = parseWhatsAppWebhookPayload(rawJson);
  } catch (err) {
    if (err instanceof InvalidWebhookStructureError) {
      logger.warn('webhook_invalid_structure', { reason: err.message });
      return errorResponse(ctx, 400, 'INVALID_WEBHOOK_STRUCTURE', err.message);
    }
    logger.error('webhook_parse_unexpected_error', { error: err });
    return errorResponse(ctx, 500, 'INTERNAL_ERROR', 'Unable to process webhook payload.');
  }

  // 5. Idempotency check across normalized events
  const store = deps.idempotencyStore ?? defaultIdempotencyStore;
  let receivedMessages = 0;
  let receivedStatuses = 0;
  let receivedUnsupported = 0;
  let duplicateEvents = 0;

  for (const event of batch.events) {
    const isFirstSeen = await store.claimEvent(event.eventKey);
    if (!isFirstSeen) {
      duplicateEvents += 1;
      continue;
    }

    if (event.kind === 'message') {
      receivedMessages += 1;
    } else if (event.kind === 'status') {
      receivedStatuses += 1;
    } else {
      receivedUnsupported += 1;
    }
  }

  const receivedTotal = receivedMessages + receivedStatuses + receivedUnsupported;

  logger.info('webhook_batch_received', {
    objectType: batch.objectType,
    entryCount: batch.entryCount,
    receivedMessages,
    receivedStatuses,
    receivedUnsupported,
    duplicateEvents,
    messageTypes: batch.events
      .filter((e) => e.kind === 'message')
      .map((e) => e.messageType),
    statusTypes: batch.events
      .filter((e) => e.kind === 'status')
      .map((e) => e.status),
  });

  // Never falsely indicate that messages or replies were processed before a queue worker exists
  return jsonResponse(ctx, 200, {
    success: true,
    status: receivedTotal === 0 && duplicateEvents > 0 ? 'duplicate_ignored' : 'received',
    messagesProcessed: false,
    repliesDispatched: false,
    processingState: 'verified_and_acknowledged_only',
    note: 'Webhook signature verified and event payload acknowledged without asynchronous message execution. Connect a PostgreSQL persistence and queue worker before enabling automated replies.',
    summary: {
      objectType: batch.objectType,
      receivedMessages,
      receivedStatuses,
      receivedUnsupported,
      duplicateEvents,
    },
    requestId: ctx.requestId,
  });
}

export async function handleWebhook(
  request: Request,
  deps: WebhookHandlerDeps = {}
): Promise<Response> {
  const env = deps.env ?? process.env;
  const init = initRequestContext(request, ['GET', 'POST'], env);
  if (!init.ok) return init.response;
  if (init.preflight) return init.preflight;

  const { ctx, logger } = init;

  if (request.method === 'GET') {
    return handleWebhookVerification(ctx, env, logger);
  }

  if (request.method === 'POST') {
    return handleWebhookEventPost(ctx, env, deps, logger);
  }

  return methodNotAllowedResponse(ctx);
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleWebhook(request);
  },
};
