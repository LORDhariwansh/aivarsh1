import { GeminiGenerationError, type GeminiTextGenerator } from '../ai/gemini.js';
import { type Logger } from '../logger.js';
import {
  MetaWhatsAppSendError,
  sendWhatsAppTextMessage,
  type FetchLike,
  type ParsedIncomingMessageEvent,
} from '../meta/whatsapp.js';
import { type BackendPersistence, type ResolvedTenantIntegration } from '../storage.js';

export type MessageProcessingOutcomeKind =
  | 'replied'
  | 'duplicate_reply_suppressed'
  | 'skipped_no_tenant_integration'
  | 'skipped_ai_disabled'
  | 'skipped_ai_unavailable'
  | 'skipped_missing_sender'
  | 'skipped_self_echo'
  | 'skipped_unsupported_type'
  | 'failed_ai'
  | 'failed_whatsapp';

export interface MessageProcessingOutcome {
  outcome: MessageProcessingOutcomeKind;
  messageId: string;
  tenantId?: string;
  outboundMessageId?: string;
  errorCode?: string;
}

export interface MessageHandlerContext {
  event: ParsedIncomingMessageEvent;
  eventDbId?: number;
  integration: ResolvedTenantIntegration;
  persistence: BackendPersistence;
  gemini: GeminiTextGenerator | null;
  graphApiVersion: string;
  fetchImpl?: FetchLike;
  logger: Logger;
  allowRetryFailedAi?: boolean;
}

export type MessageTypeHandler = (ctx: MessageHandlerContext) => Promise<MessageProcessingOutcome>;

function normalizePhoneDigits(phone?: string): string {
  return phone ? phone.replace(/\D/g, '') : '';
}

async function handleTextMessage(ctx: MessageHandlerContext): Promise<MessageProcessingOutcome> {
  const {
    event,
    eventDbId,
    integration,
    persistence,
    gemini,
    graphApiVersion,
    fetchImpl,
    logger,
    allowRetryFailedAi,
  } = ctx;

  if (!event.from) {
    return {
      outcome: 'skipped_missing_sender',
      messageId: event.messageId,
      tenantId: integration.tenantId,
    };
  }

  // Anti-loop guard: never generate an AI reply if sender matches the business's own number
  const senderDigits = normalizePhoneDigits(event.from);
  const businessDigits = normalizePhoneDigits(integration.displayPhoneNumber);
  if (senderDigits && businessDigits && senderDigits === businessDigits) {
    logger.info('whatsapp_self_echo_reply_prevented', {
      tenantId: integration.tenantId,
      messageId: event.messageId,
    });
    return {
      outcome: 'skipped_self_echo',
      messageId: event.messageId,
      tenantId: integration.tenantId,
      errorCode: 'SELF_ECHO_LOOP_PREVENTED',
    };
  }

  if (!integration.aiEnabled) {
    return {
      outcome: 'skipped_ai_disabled',
      messageId: event.messageId,
      tenantId: integration.tenantId,
    };
  }

  if (!gemini) {
    logger.warn('whatsapp_ai_unavailable', {
      tenantId: integration.tenantId,
      messageId: event.messageId,
    });
    return {
      outcome: 'skipped_ai_unavailable',
      messageId: event.messageId,
      tenantId: integration.tenantId,
      errorCode: 'GEMINI_NOT_CONFIGURED',
    };
  }

  const trimmedText = event.textBody?.trim() ?? '';
  if (!trimmedText) {
    return {
      outcome: 'skipped_unsupported_type',
      messageId: event.messageId,
      tenantId: integration.tenantId,
      errorCode: 'EMPTY_TEXT_MESSAGE',
    };
  }

  // Atomic DB uniqueness check on (tenant_id, inbound_message_id) prevents duplicate replies
  // while permitting worker retry recovery when a prior AI attempt failed before Meta send
  const claim = await persistence.claimInboundReply({
    tenantId: integration.tenantId,
    webhookEventId: eventDbId,
    phoneNumberId: integration.phoneNumberId,
    inboundMessageId: event.messageId,
    inboundMessageType: event.messageType,
    senderWaId: event.from,
    allowRetryFailedAi,
  });

  if (!claim.claimed || claim.logId === undefined) {
    logger.info('whatsapp_duplicate_reply_suppressed', {
      tenantId: integration.tenantId,
      messageId: event.messageId,
    });
    return {
      outcome: 'duplicate_reply_suppressed',
      messageId: event.messageId,
      tenantId: integration.tenantId,
    };
  }

  let aiReply;
  try {
    aiReply = await gemini.generateReply({
      userMessage: trimmedText,
      systemInstruction: integration.aiSystemInstruction,
      model: integration.aiModel,
    });
  } catch (err) {
    const code = err instanceof GeminiGenerationError ? err.code : 'GEMINI_ERROR';
    await persistence.markReplyResult(claim.logId, {
      replyStatus: 'failed_ai',
      errorCode: code,
      errorMessage: 'AI response generation failed',
    });
    logger.error('whatsapp_ai_generation_failed', {
      tenantId: integration.tenantId,
      messageId: event.messageId,
      errorCode: code,
    });
    return {
      outcome: 'failed_ai',
      messageId: event.messageId,
      tenantId: integration.tenantId,
      errorCode: code,
    };
  }

  await persistence.markReplyResult(claim.logId, {
    replyStatus: 'ai_generated',
    geminiModel: aiReply.model,
    aiLatencyMs: aiReply.latencyMs,
  });

  try {
    const sent = await sendWhatsAppTextMessage({
      phoneNumberId: integration.phoneNumberId,
      accessToken: integration.accessToken,
      graphApiVersion,
      to: event.from,
      body: aiReply.replyText,
      replyToMessageId: event.messageId,
      fetchImpl,
    });

    await persistence.markReplyResult(claim.logId, {
      replyStatus: 'sent',
      outboundMessageId: sent.outboundMessageId,
      geminiModel: aiReply.model,
      aiLatencyMs: aiReply.latencyMs,
      whatsappLatencyMs: sent.latencyMs,
    });

    logger.info('whatsapp_ai_reply_sent', {
      tenantId: integration.tenantId,
      messageId: event.messageId,
      outboundMessageId: sent.outboundMessageId,
      geminiModel: aiReply.model,
      aiLatencyMs: aiReply.latencyMs,
      whatsappLatencyMs: sent.latencyMs,
    });

    return {
      outcome: 'replied',
      messageId: event.messageId,
      tenantId: integration.tenantId,
      outboundMessageId: sent.outboundMessageId,
    };
  } catch (err) {
    const code = err instanceof MetaWhatsAppSendError ? err.errorCode : 'WHATSAPP_SEND_ERROR';
    await persistence.markReplyResult(claim.logId, {
      replyStatus: 'failed_whatsapp',
      geminiModel: aiReply.model,
      aiLatencyMs: aiReply.latencyMs,
      errorCode: code,
      errorMessage: 'Meta WhatsApp Cloud API reply dispatch failed',
    });
    logger.error('whatsapp_reply_dispatch_failed', {
      tenantId: integration.tenantId,
      messageId: event.messageId,
      errorCode: code,
    });
    return {
      outcome: 'failed_whatsapp',
      messageId: event.messageId,
      tenantId: integration.tenantId,
      errorCode: code,
    };
  }
}

function createUnsupportedMediaHandler(mediaKind: string): MessageTypeHandler {
  return async (ctx) => {
    const { event, integration, logger } = ctx;
    logger.info('whatsapp_media_message_acknowledged_only', {
      tenantId: integration.tenantId,
      messageId: event.messageId,
      messageType: mediaKind,
      hasMediaMimeType: Boolean(event.mediaMimeType),
    });
    return {
      outcome: 'skipped_unsupported_type',
      messageId: event.messageId,
      tenantId: integration.tenantId,
      errorCode: `UNSUPPORTED_MESSAGE_TYPE_${mediaKind.toUpperCase()}`,
    };
  };
}

export class WhatsAppMessageProcessor {
  private readonly handlers: Map<string, MessageTypeHandler>;

  constructor(customHandlers?: Record<string, MessageTypeHandler>) {
    this.handlers = new Map<string, MessageTypeHandler>([
      ['text', handleTextMessage],
      ['image', createUnsupportedMediaHandler('image')],
      ['audio', createUnsupportedMediaHandler('audio')],
      ['document', createUnsupportedMediaHandler('document')],
      ['video', createUnsupportedMediaHandler('video')],
      ['sticker', createUnsupportedMediaHandler('sticker')],
      ['interactive', createUnsupportedMediaHandler('interactive')],
      ['button', createUnsupportedMediaHandler('button')],
    ]);

    if (customHandlers) {
      for (const [type, handler] of Object.entries(customHandlers)) {
        this.handlers.set(type, handler);
      }
    }
  }

  public async processIncomingMessage(params: {
    event: ParsedIncomingMessageEvent;
    eventDbId?: number;
    persistence: BackendPersistence;
    gemini: GeminiTextGenerator | null;
    graphApiVersion: string;
    fetchImpl?: FetchLike;
    logger: Logger;
    allowRetryFailedAi?: boolean;
  }): Promise<MessageProcessingOutcome> {
    const { event, persistence, logger } = params;

    const integration = persistence.findActiveIntegrationByRouting
      ? await persistence.findActiveIntegrationByRouting({
          phoneNumberId: event.phoneNumberId,
          wabaId: event.wabaId,
        })
      : null;

    if (!integration) {
      logger.warn('whatsapp_integration_not_found_for_routing', {
        messageId: event.messageId,
        hasPhoneNumberId: Boolean(event.phoneNumberId),
        hasWabaId: Boolean(event.wabaId),
      });
      return {
        outcome: 'skipped_no_tenant_integration',
        messageId: event.messageId,
        errorCode: 'TENANT_INTEGRATION_NOT_ACTIVE',
      };
    }

    const handler =
      this.handlers.get(event.messageType) ?? createUnsupportedMediaHandler(event.messageType);

    return handler({
      ...params,
      integration,
    });
  }
}

export const defaultMessageProcessor = new WhatsAppMessageProcessor();
