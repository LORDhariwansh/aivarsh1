import { type GeminiTextGenerator, createGeminiTextGenerator } from '../../../lib/ai/gemini.js';
import {
  ConfigError,
  getGeminiConfig,
  getWebhookEventConfig,
  getWebhookVerifyConfig,
  type EnvSource,
} from '../../../lib/config.js';
import {
  applyRateLimit,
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
  type FetchLike,
} from '../../../lib/meta/whatsapp.js';
import { type RateLimitStore } from '../../../lib/rateLimit.js';
import {
  MAX_WEBHOOK_BODY_BYTES,
  PayloadTooLargeError,
  readRawBodyWithLimit,
  timingSafeEqualString,
  verifyMetaWebhookSignature,
} from '../../../lib/security.js';
import {
  PersistenceUnavailableError,
  resolvePostgresPersistence,
  sha256PayloadDigest,
  type BackendPersistence,
} from '../../../lib/storage.js';
import {
  InlineMessageQueueAdapter,
  WebhookQueueAdapter,
  type MessageQueueAdapter,
} from '../../../lib/whatsapp/queue.js';

export interface WebhookHandlerDeps {
  env?: EnvSource;
  persistence?: BackendPersistence;
  gemini?: GeminiTextGenerator | null;
  queueAdapter?: MessageQueueAdapter;
  rateLimitStore?: RateLimitStore;
  fetchImpl?: FetchLike;
  maxBodyBytes?: number;
  nowMs?: number;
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

  // 1. Read raw UTF-8 bytes with strict payload limit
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

  // 2. Verify Meta X-Hub-Signature-256 against exact raw bytes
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

  // 3. Parse JSON & validate WhatsApp Cloud API schema
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawBody.toString('utf8')) as unknown;
  } catch {
    logger.warn('webhook_invalid_json');
    return errorResponse(ctx, 400, 'INVALID_JSON_PAYLOAD', 'Request body must be valid JSON.');
  }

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

  // 4. Resolve durable PostgreSQL persistence (refuses silent in-memory fallback)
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
    logger.error('webhook_persistence_unavailable', { errorCode: code });
    return errorResponse(
      ctx,
      503,
      code,
      'Persistent database storage and encryption key are required to receive WhatsApp webhooks.'
    );
  }

  const geminiGenerator =
    deps.gemini !== undefined ? deps.gemini : createGeminiTextGenerator(getGeminiConfig(env));

  const queueAdapter: MessageQueueAdapter =
    deps.queueAdapter ??
    (eventConfig.queueWebhookUrl && eventConfig.queueSecret
      ? new WebhookQueueAdapter(eventConfig.queueWebhookUrl, eventConfig.queueSecret, deps.fetchImpl)
      : new InlineMessageQueueAdapter({
          persistence,
          gemini: geminiGenerator,
          graphApiVersion: eventConfig.metaGraphApiVersion,
          fetchImpl: deps.fetchImpl,
          logger,
        }));

  const payloadSha256 = sha256PayloadDigest(rawBody);
  const routingTenantCache = new Map<string, string | undefined>();

  async function resolveTenantIdForEvent(
    phoneNumberId?: string,
    wabaId?: string
  ): Promise<string | undefined> {
    if (!phoneNumberId && !wabaId) return undefined;
    const cacheKey = `${phoneNumberId ?? ''}:${wabaId ?? ''}`;
    if (routingTenantCache.has(cacheKey)) {
      return routingTenantCache.get(cacheKey);
    }
    const found = persistence.findActiveIntegrationByRouting
      ? await persistence.findActiveIntegrationByRouting({ phoneNumberId, wabaId })
      : null;
    const tid = found?.tenantId;
    routingTenantCache.set(cacheKey, tid);
    return tid;
  }

  let receivedMessages = 0;
  let receivedStatuses = 0;
  let receivedSmbEchoes = 0;
  let receivedStateSyncs = 0;
  let receivedHistoryChunks = 0;
  let receivedAccountUpdates = 0;
  let receivedUnsupported = 0;
  let duplicateEvents = 0;
  let queuedMessages = 0;
  let repliesSent = 0;
  let duplicateRepliesSuppressed = 0;
  let skippedUnavailable = 0;
  let failedProcessing = 0;

  for (const event of batch.events) {
    const eventPhoneNumberId =
      event.kind === 'unsupported' ? undefined : event.phoneNumberId;
    const eventMessageId =
      event.kind === 'message' || event.kind === 'status' || event.kind === 'smb_message_echo'
        ? event.messageId
        : undefined;

    const tenantId =
      event.kind !== 'unsupported'
        ? await resolveTenantIdForEvent(eventPhoneNumberId, event.wabaId)
        : undefined;

    const claim = await persistence.claimWebhookEvent({
      provider: 'meta_whatsapp',
      eventKey: event.eventKey,
      tenantId,
      wabaId: event.wabaId,
      phoneNumberId: eventPhoneNumberId,
      eventKind: event.kind,
      messageId: eventMessageId,
      messageType:
        event.kind === 'message' || event.kind === 'smb_message_echo'
          ? event.messageType
          : undefined,
      statusValue:
        event.kind === 'status'
          ? event.status
          : event.kind === 'account_update'
          ? event.event
          : event.kind === 'smb_app_state_sync'
          ? event.action
          : event.kind === 'history' && event.progress !== undefined
          ? `${event.progress}%`
          : undefined,
      payloadSha256,
      payloadSummary: {
        objectType: batch.objectType,
        kind: event.kind,
        ...(event.kind === 'message' ? { messageType: event.messageType } : {}),
        ...(event.kind === 'smb_message_echo'
          ? { messageType: event.messageType, source: 'smb_app_echo' }
          : {}),
        ...(event.kind === 'status' ? { status: event.status, errorCode: event.errorCode } : {}),
        ...(event.kind === 'smb_app_state_sync'
          ? { syncType: event.syncType, action: event.action }
          : {}),
        ...(event.kind === 'history'
          ? {
              phase: event.phase,
              chunkOrder: event.chunkOrder,
              progress: event.progress,
              messageCount: event.messages.length,
            }
          : {}),
        ...(event.kind === 'account_update' ? { event: event.event } : {}),
        ...(event.kind === 'unsupported' ? { field: event.field } : {}),
      },
      processingStatus: 'received',
    });

    if (!claim.inserted) {
      duplicateEvents += 1;
      continue;
    }

    if (event.kind === 'status') {
      receivedStatuses += 1;
      if (persistence.updateOutboundDeliveryStatus) {
        await persistence.updateOutboundDeliveryStatus(event.messageId, event.status);
      }
      if (claim.eventDbId !== undefined) {
        await persistence.updateWebhookEventStatus(claim.eventDbId, 'processed', {
          tenantId,
        });
      }
      continue;
    }

    // Coexistence WhatsApp Business App outbound echoes: log cleanly and NEVER trigger AI replies
    if (event.kind === 'smb_message_echo') {
      receivedSmbEchoes += 1;
      if (tenantId && event.phoneNumberId && persistence.recordNonReplyMessage) {
        await persistence.recordNonReplyMessage({
          tenantId,
          webhookEventId: claim.eventDbId,
          phoneNumberId: event.phoneNumberId,
          inboundMessageId: event.messageId,
          inboundMessageType: event.messageType,
          peerWaId: event.to ?? event.from,
          messageSource: 'smb_app_echo',
          replyStatus: 'echo_logged',
        });
      }
      logger.info('whatsapp_coexistence_smb_echo_logged', {
        tenantId,
        messageId: event.messageId,
        messageType: event.messageType,
      });
      if (claim.eventDbId !== undefined) {
        await persistence.updateWebhookEventStatus(claim.eventDbId, 'processed', {
          tenantId,
        });
      }
      continue;
    }

    // Coexistence SMB contacts sync (`smb_app_state_sync`)
    if (event.kind === 'smb_app_state_sync') {
      receivedStateSyncs += 1;
      if (tenantId && event.phoneNumberId && persistence.upsertSyncedContact) {
        await persistence.upsertSyncedContact({
          tenantId,
          phoneNumberId: event.phoneNumberId,
          contactKey: event.contactKey,
          contactWaId: event.phoneNumber,
          bsuid: event.bsuid,
          parentBsuid: event.parentBsuid,
          fullName: event.fullName,
          firstName: event.firstName,
          username: event.username,
          syncAction: event.action,
        });
      }
      logger.info('whatsapp_coexistence_contacts_synced', {
        tenantId,
        action: event.action,
        hasBsuid: Boolean(event.bsuid),
      });
      if (claim.eventDbId !== undefined) {
        await persistence.updateWebhookEventStatus(claim.eventDbId, 'processed', {
          tenantId,
        });
      }
      continue;
    }

    // Coexistence 180-day chat history backfill chunks (`history`): archive without AI auto-replies
    if (event.kind === 'history') {
      receivedHistoryChunks += 1;
      if (tenantId && event.phoneNumberId) {
        if (persistence.recordNonReplyMessage) {
          for (const msg of event.messages) {
            await persistence.recordNonReplyMessage({
              tenantId,
              webhookEventId: claim.eventDbId,
              phoneNumberId: event.phoneNumberId,
              inboundMessageId: msg.messageId,
              inboundMessageType: msg.messageType,
              peerWaId: msg.from ?? msg.to,
              messageSource: 'history_import',
              replyStatus: 'history_archived',
            });
          }
        }
        if (persistence.recordHistoryChunkProgress) {
          await persistence.recordHistoryChunkProgress(tenantId, {
            phase: event.phase,
            chunkOrder: event.chunkOrder,
            progress: event.progress,
          });
        }
      }
      logger.info('whatsapp_coexistence_history_chunk_processed', {
        tenantId,
        phase: event.phase,
        chunkOrder: event.chunkOrder,
        progress: event.progress,
        messageCount: event.messages.length,
      });
      if (claim.eventDbId !== undefined) {
        await persistence.updateWebhookEventStatus(claim.eventDbId, 'processed', {
          tenantId,
        });
      }
      continue;
    }

    // WABA / Partner / Coexistence lifecycle events (`account_update`)
    if (event.kind === 'account_update') {
      receivedAccountUpdates += 1;
      if (persistence.applyAccountUpdateLifecycle) {
        await persistence.applyAccountUpdateLifecycle({
          wabaId: event.wabaId,
          phoneNumberId: event.phoneNumberId,
          event: event.event,
          reason: event.disconnectionReason,
        });
      }
      logger.info('whatsapp_account_update_processed', {
        tenantId,
        wabaId: event.wabaId,
        event: event.event,
        reason: event.disconnectionReason,
      });
      if (claim.eventDbId !== undefined) {
        await persistence.updateWebhookEventStatus(claim.eventDbId, 'processed', {
          tenantId,
        });
      }
      continue;
    }

    if (event.kind === 'unsupported') {
      receivedUnsupported += 1;
      if (claim.eventDbId !== undefined) {
        await persistence.updateWebhookEventStatus(claim.eventDbId, 'skipped');
      }
      continue;
    }

    // Inbound WhatsApp message
    receivedMessages += 1;
    try {
      const dispatched = await queueAdapter.dispatch({
        eventDbId: claim.eventDbId,
        event,
        requestId: ctx.requestId,
      });

      if (dispatched.mode === 'external_queue') {
        queuedMessages += 1;
        if (claim.eventDbId !== undefined) {
          await persistence.updateWebhookEventStatus(claim.eventDbId, 'queued', {
            tenantId,
          });
        }
        continue;
      }

      const outcome = dispatched.outcome;
      if (!outcome) {
        skippedUnavailable += 1;
        continue;
      }

      if (outcome.outcome === 'replied') {
        repliesSent += 1;
        if (claim.eventDbId !== undefined) {
          await persistence.updateWebhookEventStatus(claim.eventDbId, 'processed', {
            incrementAttempt: true,
            tenantId: outcome.tenantId ?? tenantId,
          });
        }
      } else if (outcome.outcome === 'duplicate_reply_suppressed') {
        duplicateRepliesSuppressed += 1;
        if (claim.eventDbId !== undefined) {
          await persistence.updateWebhookEventStatus(claim.eventDbId, 'skipped', {
            tenantId: outcome.tenantId ?? tenantId,
          });
        }
      } else if (
        outcome.outcome === 'failed_ai' ||
        outcome.outcome === 'failed_whatsapp'
      ) {
        failedProcessing += 1;
        if (claim.eventDbId !== undefined) {
          await persistence.updateWebhookEventStatus(claim.eventDbId, 'failed', {
            incrementAttempt: true,
            lastError: outcome.errorCode,
            tenantId: outcome.tenantId ?? tenantId,
          });
        }
      } else {
        skippedUnavailable += 1;
        if (claim.eventDbId !== undefined) {
          await persistence.updateWebhookEventStatus(claim.eventDbId, 'skipped', {
            lastError: outcome.errorCode,
            tenantId: outcome.tenantId ?? tenantId,
          });
        }
      }
    } catch (err) {
      failedProcessing += 1;
      logger.error('webhook_message_dispatch_error', {
        messageId: event.messageId,
        error: err,
      });
      if (claim.eventDbId !== undefined) {
        await persistence.updateWebhookEventStatus(claim.eventDbId, 'failed', {
          incrementAttempt: true,
          lastError: 'DISPATCH_EXCEPTION',
          tenantId,
        });
      }
    }
  }

  const allDuplicates =
    receivedMessages +
      receivedStatuses +
      receivedSmbEchoes +
      receivedStateSyncs +
      receivedHistoryChunks +
      receivedAccountUpdates +
      receivedUnsupported ===
      0 && duplicateEvents > 0;
  const messagesProcessed = repliesSent > 0 || duplicateRepliesSuppressed > 0;
  const repliesDispatched = repliesSent > 0;

  let processingState: string;
  if (allDuplicates) {
    processingState = 'duplicate_ignored';
  } else if (queuedMessages > 0 && repliesSent === 0) {
    processingState = 'persisted_and_queued_for_async_worker';
  } else if (repliesSent > 0) {
    processingState = 'persisted_and_replied';
  } else if (failedProcessing > 0) {
    processingState = 'persisted_with_processing_errors';
  } else if (skippedUnavailable > 0) {
    processingState = 'persisted_without_ai_dispatch';
  } else {
    processingState = 'persisted_and_acknowledged';
  }

  logger.info('webhook_batch_completed', {
    objectType: batch.objectType,
    entryCount: batch.entryCount,
    receivedMessages,
    receivedStatuses,
    receivedSmbEchoes,
    receivedStateSyncs,
    receivedHistoryChunks,
    receivedAccountUpdates,
    receivedUnsupported,
    duplicateEvents,
    queuedMessages,
    repliesSent,
    duplicateRepliesSuppressed,
    skippedUnavailable,
    failedProcessing,
    processingState,
  });

  return jsonResponse(ctx, 200, {
    success: true,
    status: allDuplicates ? 'duplicate_ignored' : 'received',
    messagesProcessed,
    repliesDispatched,
    processingState,
    summary: {
      objectType: batch.objectType,
      receivedMessages,
      receivedStatuses,
      receivedSmbEchoes,
      receivedStateSyncs,
      receivedHistoryChunks,
      receivedAccountUpdates,
      receivedUnsupported,
      duplicateEvents,
      queuedMessages,
      repliesSent,
      duplicateRepliesSuppressed,
      skippedUnavailable,
      failedProcessing,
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
    const rateLimited = await applyRateLimit(
      ctx,
      { keyPrefix: 'webhook_get', limit: 60, windowMs: 60_000 },
      deps.rateLimitStore,
      deps.nowMs
    );
    if (rateLimited) return rateLimited;
    return handleWebhookVerification(ctx, env, logger);
  }

  if (request.method === 'POST') {
    const rateLimited = await applyRateLimit(
      ctx,
      { keyPrefix: 'webhook_post', limit: 300, windowMs: 60_000 },
      deps.rateLimitStore,
      deps.nowMs
    );
    if (rateLimited) return rateLimited;
    return handleWebhookEventPost(ctx, env, deps, logger);
  }

  return methodNotAllowedResponse(ctx);
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleWebhook(request);
  },
};
