import { type GeminiTextGenerator, createGeminiTextGenerator } from '../../../lib/ai/gemini.js';
import {
  ConfigError,
  getGeminiConfig,
  getWebhookEventConfig,
  type EnvSource,
} from '../../../lib/config.js';
import {
  errorResponse,
  initRequestContext,
  jsonResponse,
  methodNotAllowedResponse,
} from '../../../lib/http.js';
import { type FetchLike, type ParsedIncomingMessageEvent } from '../../../lib/meta/whatsapp.js';
import {
  MAX_WEBHOOK_BODY_BYTES,
  PayloadTooLargeError,
  readRawBodyWithLimit,
  verifyWorkerBearerToken,
} from '../../../lib/security.js';
import {
  PersistenceUnavailableError,
  resolvePostgresPersistence,
  type BackendPersistence,
} from '../../../lib/storage.js';
import { defaultMessageProcessor } from '../../../lib/whatsapp/processor.js';
import { type QueuedMessageJob } from '../../../lib/whatsapp/queue.js';

export interface WorkerHandlerDeps {
  env?: EnvSource;
  persistence?: BackendPersistence;
  gemini?: GeminiTextGenerator | null;
  fetchImpl?: FetchLike;
}

/**
 * Authenticated asynchronous queue worker endpoint for deferred WhatsApp AI reply execution.
 * Protected by `WHATSAPP_QUEUE_SECRET` Bearer authentication.
 */
export async function handleWorker(
  request: Request,
  deps: WorkerHandlerDeps = {}
): Promise<Response> {
  const env = deps.env ?? process.env;
  const init = initRequestContext(request, ['POST'], env);
  if (!init.ok) return init.response;
  if (init.preflight) return init.preflight;

  const { ctx, logger } = init;
  if (request.method !== 'POST') {
    return methodNotAllowedResponse(ctx);
  }

  let eventConfig;
  try {
    eventConfig = getWebhookEventConfig(env);
  } catch (err) {
    const missing = err instanceof ConfigError ? err.missingKeys.length : 0;
    logger.error('worker_config_missing', { missingKeyCount: missing });
    return errorResponse(ctx, 500, 'SERVER_CONFIG_ERROR', 'Worker service is not configured.');
  }

  if (!eventConfig.queueSecret) {
    logger.error('worker_secret_missing');
    return errorResponse(ctx, 500, 'WORKER_NOT_CONFIGURED', 'Queue worker authentication secret is not set.');
  }

  const isAuthorized = verifyWorkerBearerToken(
    request.headers.get('authorization'),
    eventConfig.queueSecret
  );
  if (!isAuthorized) {
    logger.warn('worker_unauthorized');
    return errorResponse(ctx, 401, 'UNAUTHORIZED_WORKER_CALL', 'Invalid worker authorization token.');
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRawBodyWithLimit(request, MAX_WEBHOOK_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return errorResponse(ctx, 413, 'PAYLOAD_TOO_LARGE', 'Worker payload exceeds size limit.');
    }
    return errorResponse(ctx, 400, 'BODY_READ_ERROR', 'Unable to read worker payload.');
  }

  let job: Partial<QueuedMessageJob>;
  try {
    job = JSON.parse(rawBody.toString('utf8')) as Partial<QueuedMessageJob>;
  } catch {
    return errorResponse(ctx, 400, 'INVALID_JSON_PAYLOAD', 'Worker job must be valid JSON.');
  }

  const event = job.event as ParsedIncomingMessageEvent | undefined;
  if (!event || event.kind !== 'message' || typeof event.messageId !== 'string') {
    return errorResponse(ctx, 400, 'INVALID_WORKER_JOB', 'Missing queued WhatsApp message event.');
  }

  let persistence: BackendPersistence;
  try {
    persistence =
      deps.persistence ??
      resolvePostgresPersistence({
        databaseUrl: eventConfig.databaseUrl,
        tokenEncryptionKey: eventConfig.tokenEncryptionKey,
        requireDatabase: true,
        requireEncryptionKey: true,
      });
  } catch (err) {
    const code = err instanceof PersistenceUnavailableError ? err.code : 'PERSISTENCE_UNAVAILABLE';
    return errorResponse(ctx, 503, code, 'Database persistence is not configured.');
  }

  const geminiGenerator =
    deps.gemini !== undefined ? deps.gemini : createGeminiTextGenerator(getGeminiConfig(env));

  if (job.eventDbId !== undefined) {
    await persistence.updateWebhookEventStatus(job.eventDbId, 'processing', {
      incrementAttempt: true,
    });
  }

  const outcome = await defaultMessageProcessor.processIncomingMessage({
    event,
    eventDbId: job.eventDbId,
    persistence,
    gemini: geminiGenerator,
    graphApiVersion: eventConfig.metaGraphApiVersion,
    fetchImpl: deps.fetchImpl,
    logger,
    allowRetryFailedAi: true,
  });

  if (job.eventDbId !== undefined) {
    const finalStatus =
      outcome.outcome === 'replied'
        ? 'processed'
        : outcome.outcome === 'failed_ai' || outcome.outcome === 'failed_whatsapp'
        ? 'failed'
        : 'skipped';
    await persistence.updateWebhookEventStatus(job.eventDbId, finalStatus, {
      lastError: outcome.errorCode,
      tenantId: outcome.tenantId,
    });
  }

  const isUpstreamError = outcome.outcome === 'failed_ai' || outcome.outcome === 'failed_whatsapp';
  return jsonResponse(ctx, isUpstreamError ? 502 : 200, {
    success: !isUpstreamError,
    outcome: outcome.outcome,
    messageId: outcome.messageId,
    tenantId: outcome.tenantId,
    ...(outcome.outboundMessageId ? { outboundMessageId: outcome.outboundMessageId } : {}),
    ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
    requestId: ctx.requestId,
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleWorker(request);
  },
};
