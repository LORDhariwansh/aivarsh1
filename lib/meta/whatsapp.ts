import { createHash } from 'node:crypto';
import { redactString } from '../logger.js';
import { isRetryableHttpStatus, RetryableUpstreamError, withTransientRetry } from '../retry.js';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface BuildOAuthAuthorizeUrlParams {
  appId: string;
  redirectUri: string;
  graphApiVersion: string;
  state: string;
  configId?: string;
  scopes?: string[];
}

export const DEFAULT_WHATSAPP_OAUTH_SCOPES = [
  'whatsapp_business_management',
  'whatsapp_business_messaging',
];

export function buildMetaOAuthAuthorizeUrl(params: BuildOAuthAuthorizeUrlParams): string {
  const url = new URL(`https://www.facebook.com/${params.graphApiVersion}/dialog/oauth`);
  url.searchParams.set('client_id', params.appId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', params.state);

  if (params.configId) {
    url.searchParams.set('config_id', params.configId);
  } else {
    const scopes = params.scopes ?? DEFAULT_WHATSAPP_OAUTH_SCOPES;
    url.searchParams.set('scope', scopes.join(','));
  }

  return url.toString();
}

export interface ExchangeOAuthCodeParams {
  code: string;
  appId: string;
  appSecret: string;
  redirectUri: string;
  graphApiVersion: string;
  fetchImpl?: FetchLike;
}

export interface ExchangeOAuthCodeResult {
  accessToken: string;
  tokenType: string;
  expiresInSeconds?: number;
}

export class MetaOAuthExchangeError extends Error {
  public readonly statusCode: number;
  public readonly metaErrorType?: string;

  constructor(message: string, statusCode = 502, metaErrorType?: string) {
    super(message);
    this.name = 'MetaOAuthExchangeError';
    this.statusCode = statusCode;
    this.metaErrorType = metaErrorType;
  }
}

export async function exchangeOAuthCodeForToken(
  params: ExchangeOAuthCodeParams
): Promise<ExchangeOAuthCodeResult> {
  const fetchFn = params.fetchImpl ?? fetch;
  const endpoint = `https://graph.facebook.com/${params.graphApiVersion}/oauth/access_token`;

  const formBody = new URLSearchParams({
    client_id: params.appId,
    redirect_uri: params.redirectUri,
    client_secret: params.appSecret,
    code: params.code,
  });

  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: formBody.toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    const safeMsg = err instanceof Error ? redactString(err.message) : 'Network failure';
    throw new MetaOAuthExchangeError(`Meta OAuth request failed: ${safeMsg}`, 502);
  }

  let parsedBody: Record<string, unknown> | null = null;
  try {
    parsedBody = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new MetaOAuthExchangeError('Meta OAuth endpoint returned invalid JSON', 502);
  }

  if (!response.ok) {
    const metaErr =
      parsedBody && typeof parsedBody.error === 'object' && parsedBody.error !== null
        ? (parsedBody.error as Record<string, unknown>)
        : undefined;
    const errorType = typeof metaErr?.type === 'string' ? metaErr.type : 'OAuthException';
    throw new MetaOAuthExchangeError(
      `Meta OAuth token exchange rejected with HTTP ${response.status}`,
      502,
      errorType
    );
  }

  const accessToken = parsedBody?.access_token;
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
    throw new MetaOAuthExchangeError(
      'Meta OAuth response did not contain a valid access token',
      502
    );
  }

  const tokenType =
    typeof parsedBody.token_type === 'string' && parsedBody.token_type.trim().length > 0
      ? parsedBody.token_type
      : 'bearer';

  const rawExpires = parsedBody.expires_in;
  const numericExpires =
    typeof rawExpires === 'number'
      ? rawExpires
      : typeof rawExpires === 'string' && rawExpires.trim().length > 0
      ? Number(rawExpires)
      : NaN;
  const expiresInSeconds = Number.isFinite(numericExpires) ? numericExpires : undefined;

  return {
    accessToken,
    tokenType,
    expiresInSeconds,
  };
}

export interface SendWhatsAppTextParams {
  phoneNumberId: string;
  accessToken: string;
  graphApiVersion: string;
  to: string;
  body: string;
  replyToMessageId?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: FetchLike;
}

export interface SendWhatsAppTextResult {
  outboundMessageId: string;
  latencyMs: number;
}

export class MetaWhatsAppSendError extends Error {
  public readonly statusCode: number;
  public readonly errorCode: string;

  constructor(message: string, statusCode = 502, errorCode = 'WHATSAPP_SEND_FAILED') {
    super(message);
    this.name = 'MetaWhatsAppSendError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

/**
 * Dispatches an outbound WhatsApp text reply via Meta Graph API using the tenant's decrypted
 * access token (Bearer header) with bounded timeout and retry on transient 429/5xx failures.
 */
export async function sendWhatsAppTextMessage(
  params: SendWhatsAppTextParams
): Promise<SendWhatsAppTextResult> {
  const fetchFn = params.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const timeoutMs = params.timeoutMs ?? 5_000;
  const maxAttempts = Math.max(1, (params.maxRetries ?? 1) + 1);
  const endpoint = `https://graph.facebook.com/${params.graphApiVersion}/${encodeURIComponent(
    params.phoneNumberId
  )}/messages`;

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: params.to,
    ...(params.replyToMessageId ? { context: { message_id: params.replyToMessageId } } : {}),
    type: 'text',
    text: {
      preview_url: false,
      body: params.body.slice(0, 4096),
    },
  };

  try {
    const outboundMessageId = await withTransientRetry(
      async () => {
        let response: Response;
        try {
          response = await fetchFn(endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${params.accessToken}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (err) {
          const safeMsg = err instanceof Error ? redactString(err.message) : 'Network failure';
          throw new RetryableUpstreamError(`Meta send request failed: ${safeMsg}`);
        }

        let bodyJson: Record<string, unknown> | null = null;
        try {
          bodyJson = (await response.json()) as Record<string, unknown>;
        } catch {
          if (isRetryableHttpStatus(response.status)) {
            throw new RetryableUpstreamError(
              `Meta send returned retryable HTTP ${response.status} with invalid JSON`,
              response.status
            );
          }
          throw new MetaWhatsAppSendError(
            `Meta WhatsApp API returned HTTP ${response.status}`,
            response.status,
            'META_INVALID_JSON'
          );
        }

        if (!response.ok) {
          const metaErr =
            bodyJson && typeof bodyJson.error === 'object' && bodyJson.error !== null
              ? (bodyJson.error as Record<string, unknown>)
              : undefined;
          const metaCode =
            typeof metaErr?.code === 'number' ? `META_${metaErr.code}` : `META_HTTP_${response.status}`;

          if (isRetryableHttpStatus(response.status)) {
            throw new RetryableUpstreamError(
              `Meta WhatsApp API temporary failure HTTP ${response.status}`,
              response.status
            );
          }

          throw new MetaWhatsAppSendError(
            `Meta WhatsApp API rejected outbound message with HTTP ${response.status}`,
            response.status,
            metaCode
          );
        }

        const messagesArr = Array.isArray(bodyJson?.messages) ? bodyJson.messages : [];
        const firstMsg = isRecord(messagesArr[0]) ? messagesArr[0] : undefined;
        const msgId = firstMsg && typeof firstMsg.id === 'string' ? firstMsg.id : undefined;

        if (!msgId) {
          throw new MetaWhatsAppSendError(
            'Meta WhatsApp API response did not include an outbound message id',
            502,
            'META_MISSING_MESSAGE_ID'
          );
        }

        return msgId;
      },
      {
        maxAttempts,
        baseDelayMs: 150,
        maxDelayMs: 600,
        shouldRetry: (err) => err instanceof RetryableUpstreamError,
      }
    );

    return {
      outboundMessageId,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (err instanceof MetaWhatsAppSendError) {
      throw err;
    }
    const status = err instanceof RetryableUpstreamError ? err.statusCode ?? 502 : 502;
    const safeMsg = err instanceof Error ? redactString(err.message) : 'WhatsApp send failed';
    throw new MetaWhatsAppSendError(safeMsg, status, 'WHATSAPP_SEND_TIMEOUT_OR_NETWORK');
  }
}

export interface ParsedIncomingMessageEvent {
  kind: 'message';
  eventKey: string;
  wabaId?: string;
  phoneNumberId?: string;
  messageId: string;
  messageType: string;
  timestamp?: string;
  // Sensitive PII / message content held strictly in-memory for processing; NEVER log directly
  from?: string;
  textBody?: string;
  mediaMimeType?: string;
}

export interface ParsedStatusEvent {
  kind: 'status';
  eventKey: string;
  wabaId?: string;
  phoneNumberId?: string;
  messageId: string;
  status: string;
  timestamp?: string;
  errorCode?: number;
}

export interface ParsedUnsupportedEvent {
  kind: 'unsupported';
  eventKey: string;
  objectType: string;
  field?: string;
  wabaId?: string;
}

export type NormalizedWebhookEvent =
  | ParsedIncomingMessageEvent
  | ParsedStatusEvent
  | ParsedUnsupportedEvent;

export interface ParsedWebhookBatch {
  objectType: string;
  entryCount: number;
  events: NormalizedWebhookEvent[];
}

export class InvalidWebhookStructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidWebhookStructureError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hashObjectDeterministic(obj: unknown): string {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 32);
}

export function parseWhatsAppWebhookPayload(payload: unknown): ParsedWebhookBatch {
  if (!isRecord(payload)) {
    throw new InvalidWebhookStructureError('Webhook body must be a JSON object');
  }

  if (typeof payload.object !== 'string' || payload.object.trim().length === 0) {
    throw new InvalidWebhookStructureError('Webhook payload must include a valid "object" field');
  }

  if (!Array.isArray(payload.entry)) {
    throw new InvalidWebhookStructureError('Webhook payload must include an "entry" array');
  }

  const objectType = payload.object.trim();
  const events: NormalizedWebhookEvent[] = [];

  if (objectType !== 'whatsapp_business_account') {
    events.push({
      kind: 'unsupported',
      eventKey: `unsupported:${objectType}:${hashObjectDeterministic(payload.entry)}`,
      objectType,
    });
    return {
      objectType,
      entryCount: payload.entry.length,
      events,
    };
  }

  for (const entryItem of payload.entry) {
    if (!isRecord(entryItem)) {
      throw new InvalidWebhookStructureError('Each webhook entry must be an object');
    }

    const wabaId = typeof entryItem.id === 'string' ? entryItem.id : undefined;
    const changes = Array.isArray(entryItem.changes) ? entryItem.changes : [];

    for (const change of changes) {
      if (!isRecord(change)) continue;
      const field = typeof change.field === 'string' ? change.field : undefined;

      if (field !== 'messages' || !isRecord(change.value)) {
        events.push({
          kind: 'unsupported',
          eventKey: `unsupported_field:${wabaId ?? 'unknown'}:${field ?? 'unknown'}:${hashObjectDeterministic(change)}`,
          objectType,
          field,
          wabaId,
        });
        continue;
      }

      const valueObj = change.value;
      const metadata = isRecord(valueObj.metadata) ? valueObj.metadata : undefined;
      const phoneNumberId =
        metadata && typeof metadata.phone_number_id === 'string'
          ? metadata.phone_number_id
          : undefined;

      let matchedMessagesOrStatuses = false;

      if (Array.isArray(valueObj.messages)) {
        for (const msg of valueObj.messages) {
          if (!isRecord(msg) || typeof msg.id !== 'string' || msg.id.length === 0) continue;
          matchedMessagesOrStatuses = true;
          const messageType = typeof msg.type === 'string' ? msg.type : 'unknown';
          const from = typeof msg.from === 'string' && msg.from.length > 0 ? msg.from : undefined;

          let textBody: string | undefined;
          if (messageType === 'text' && isRecord(msg.text) && typeof msg.text.body === 'string') {
            textBody = msg.text.body;
          }

          let mediaMimeType: string | undefined;
          if (
            (messageType === 'image' || messageType === 'audio' || messageType === 'document') &&
            isRecord(msg[messageType]) &&
            typeof msg[messageType].mime_type === 'string'
          ) {
            mediaMimeType = msg[messageType].mime_type;
          }

          events.push({
            kind: 'message',
            eventKey: `wa_msg:${msg.id}`,
            wabaId,
            phoneNumberId,
            messageId: msg.id,
            messageType,
            timestamp: typeof msg.timestamp === 'string' ? msg.timestamp : undefined,
            from,
            textBody,
            mediaMimeType,
          });
        }
      }

      if (Array.isArray(valueObj.statuses)) {
        for (const st of valueObj.statuses) {
          if (
            !isRecord(st) ||
            typeof st.id !== 'string' ||
            st.id.length === 0 ||
            typeof st.status !== 'string' ||
            st.status.length === 0
          ) {
            continue;
          }
          matchedMessagesOrStatuses = true;
          const ts = typeof st.timestamp === 'string' ? st.timestamp : '0';
          const firstError =
            Array.isArray(st.errors) && isRecord(st.errors[0]) && typeof st.errors[0].code === 'number'
              ? st.errors[0].code
              : undefined;

          events.push({
            kind: 'status',
            eventKey: `wa_status:${st.id}:${st.status}:${ts}`,
            wabaId,
            phoneNumberId,
            messageId: st.id,
            status: st.status,
            timestamp: typeof st.timestamp === 'string' ? st.timestamp : undefined,
            errorCode: firstError,
          });
        }
      }

      if (!matchedMessagesOrStatuses) {
        events.push({
          kind: 'unsupported',
          eventKey: `wa_other:${wabaId ?? 'unknown'}:${hashObjectDeterministic(valueObj)}`,
          objectType,
          field,
          wabaId,
        });
      }
    }
  }

  return {
    objectType,
    entryCount: payload.entry.length,
    events,
  };
}
