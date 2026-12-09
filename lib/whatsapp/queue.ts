import { type GeminiTextGenerator } from '../ai/gemini.js';
import { type Logger } from '../logger.js';
import { type FetchLike, type ParsedIncomingMessageEvent } from '../meta/whatsapp.js';
import { type BackendPersistence } from '../storage.js';
import {
  defaultMessageProcessor,
  type MessageProcessingOutcome,
  type WhatsAppMessageProcessor,
} from './processor.js';

export interface QueuedMessageJob {
  eventDbId?: number;
  event: ParsedIncomingMessageEvent;
  requestId: string;
}

export interface QueueDispatchResult {
  mode: 'external_queue' | 'inline';
  queued?: boolean;
  outcome?: MessageProcessingOutcome;
}

export interface MessageQueueAdapter {
  dispatch: (job: QueuedMessageJob) => Promise<QueueDispatchResult>;
}

/**
 * Sends claimed inbound message jobs to a configured asynchronous worker webhook
 * (e.g., Upstash QStash, Supabase pgmq relay, or `/api/v1/whatsapp-ai/worker`)
 * authenticated via Bearer `WHATSAPP_QUEUE_SECRET`.
 */
export class WebhookQueueAdapter implements MessageQueueAdapter {
  private readonly queueWebhookUrl: string;
  private readonly queueSecret: string;
  private readonly fetchImpl: FetchLike;

  constructor(queueWebhookUrl: string, queueSecret: string, fetchImpl: FetchLike = fetch) {
    this.queueWebhookUrl = queueWebhookUrl;
    this.queueSecret = queueSecret;
    this.fetchImpl = fetchImpl;
  }

  public async dispatch(job: QueuedMessageJob): Promise<QueueDispatchResult> {
    const res = await this.fetchImpl(this.queueWebhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.queueSecret}`,
        'X-Request-Id': job.requestId,
      },
      body: JSON.stringify(job),
      signal: AbortSignal.timeout(5_000),
    });

    if (!res.ok) {
      throw new Error(`Async worker queue returned HTTP ${res.status}`);
    }

    return {
      mode: 'external_queue',
      queued: true,
    };
  }
}

/**
 * Executes inbound message processing immediately via the modular processor when no external
 * worker queue URL is configured.
 */
export class InlineMessageQueueAdapter implements MessageQueueAdapter {
  private readonly persistence: BackendPersistence;
  private readonly gemini: GeminiTextGenerator | null;
  private readonly graphApiVersion: string;
  private readonly fetchImpl?: FetchLike;
  private readonly processor: WhatsAppMessageProcessor;
  private readonly logger: Logger;

  constructor(options: {
    persistence: BackendPersistence;
    gemini: GeminiTextGenerator | null;
    graphApiVersion: string;
    fetchImpl?: FetchLike;
    processor?: WhatsAppMessageProcessor;
    logger: Logger;
  }) {
    this.persistence = options.persistence;
    this.gemini = options.gemini;
    this.graphApiVersion = options.graphApiVersion;
    this.fetchImpl = options.fetchImpl;
    this.processor = options.processor ?? defaultMessageProcessor;
    this.logger = options.logger;
  }

  public async dispatch(job: QueuedMessageJob): Promise<QueueDispatchResult> {
    const outcome = await this.processor.processIncomingMessage({
      event: job.event,
      eventDbId: job.eventDbId,
      persistence: this.persistence,
      gemini: this.gemini,
      graphApiVersion: this.graphApiVersion,
      fetchImpl: this.fetchImpl,
      logger: this.logger,
    });

    return {
      mode: 'inline',
      outcome,
    };
  }
}
