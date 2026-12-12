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
  redirectUri?: string;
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

  // Embedded Signup FB.login authorization codes MUST omit redirect_uri to avoid Meta error 100/36008.
  const formBody = new URLSearchParams({
    client_id: params.appId,
    client_secret: params.appSecret,
    code: params.code,
  });
  if (params.redirectUri) {
    formBody.set('redirect_uri', params.redirectUri);
  }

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

export interface ParsedSmbMessageEchoEvent {
  kind: 'smb_message_echo';
  eventKey: string;
  wabaId?: string;
  phoneNumberId?: string;
  messageId: string;
  messageType: string;
  timestamp?: string;
  from?: string;
  to?: string;
  textBody?: string;
}

export interface ParsedSmbAppStateSyncEvent {
  kind: 'smb_app_state_sync';
  eventKey: string;
  wabaId?: string;
  phoneNumberId?: string;
  syncType: string;
  action: string;
  contactKey: string;
  phoneNumber?: string;
  bsuid?: string;
  parentBsuid?: string;
  fullName?: string;
  firstName?: string;
  username?: string;
  timestamp?: string;
}

export interface ParsedHistorySyncMessage {
  messageId: string;
  from?: string;
  to?: string;
  messageType: string;
  timestamp?: string;
  historyStatus?: string;
}

export interface ParsedHistorySyncEvent {
  kind: 'history';
  eventKey: string;
  wabaId?: string;
  phoneNumberId?: string;
  phase?: number;
  chunkOrder?: number;
  progress?: number;
  messages: ParsedHistorySyncMessage[];
}

export interface ParsedAccountUpdateEvent {
  kind: 'account_update';
  eventKey: string;
  wabaId?: string;
  phoneNumberId?: string;
  event: string;
  ownerBusinessId?: string;
  partnerAppId?: string;
  disconnectionReason?: string;
  initiatedBy?: string;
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
  | ParsedSmbMessageEchoEvent
  | ParsedSmbAppStateSyncEvent
  | ParsedHistorySyncEvent
  | ParsedAccountUpdateEvent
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

      if (!isRecord(change.value)) {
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

      if (field === 'smb_message_echoes') {
        const echoes = Array.isArray(valueObj.message_echoes) ? valueObj.message_echoes : [];
        let matchedEcho = false;
        for (const echo of echoes) {
          if (!isRecord(echo) || typeof echo.id !== 'string' || echo.id.length === 0) continue;
          matchedEcho = true;
          const messageType = typeof echo.type === 'string' ? echo.type : 'unknown';
          const textBody =
            messageType === 'text' && isRecord(echo.text) && typeof echo.text.body === 'string'
              ? echo.text.body
              : undefined;

          events.push({
            kind: 'smb_message_echo',
            eventKey: `wa_echo:${echo.id}`,
            wabaId,
            phoneNumberId,
            messageId: echo.id,
            messageType,
            timestamp: typeof echo.timestamp === 'string' ? echo.timestamp : undefined,
            from: typeof echo.from === 'string' ? echo.from : undefined,
            to: typeof echo.to === 'string' ? echo.to : undefined,
            textBody,
          });
        }
        if (!matchedEcho) {
          events.push({
            kind: 'unsupported',
            eventKey: `wa_echo_empty:${wabaId ?? 'unknown'}:${hashObjectDeterministic(valueObj)}`,
            objectType,
            field,
            wabaId,
          });
        }
        continue;
      }

      if (field === 'smb_app_state_sync') {
        const stateSyncItems = Array.isArray(valueObj.state_sync) ? valueObj.state_sync : [];
        let matchedState = false;
        for (const item of stateSyncItems) {
          if (!isRecord(item)) continue;
          matchedState = true;
          const contact = isRecord(item.contact) ? item.contact : {};
          const itemMetadata = isRecord(item.metadata) ? item.metadata : {};
          const syncType = typeof item.type === 'string' ? item.type : 'contact';
          const action = typeof item.action === 'string' ? item.action : 'add';
          const phoneNumber =
            typeof contact.phone_number === 'string' && contact.phone_number.trim()
              ? contact.phone_number.trim()
              : undefined;
          const bsuid =
            typeof contact.user_id === 'string' && contact.user_id.trim()
              ? contact.user_id.trim()
              : undefined;
          const contactKey =
            bsuid ?? phoneNumber ?? hashObjectDeterministic(contact);

          events.push({
            kind: 'smb_app_state_sync',
            eventKey: `wa_state_sync:${wabaId ?? 'unknown'}:${phoneNumberId ?? 'unknown'}:${hashObjectDeterministic(item)}`,
            wabaId,
            phoneNumberId,
            syncType,
            action,
            contactKey,
            phoneNumber,
            bsuid,
            parentBsuid:
              typeof contact.parent_user_id === 'string' ? contact.parent_user_id : undefined,
            fullName: typeof contact.full_name === 'string' ? contact.full_name : undefined,
            firstName: typeof contact.first_name === 'string' ? contact.first_name : undefined,
            username: typeof contact.username === 'string' ? contact.username : undefined,
            timestamp:
              typeof itemMetadata.timestamp === 'string' || typeof itemMetadata.timestamp === 'number'
                ? String(itemMetadata.timestamp)
                : undefined,
          });
        }
        if (!matchedState) {
          events.push({
            kind: 'unsupported',
            eventKey: `wa_state_sync_empty:${wabaId ?? 'unknown'}:${hashObjectDeterministic(valueObj)}`,
            objectType,
            field,
            wabaId,
          });
        }
        continue;
      }

      if (field === 'history') {
        const historyChunks = Array.isArray(valueObj.history) ? valueObj.history : [];
        let matchedChunk = false;
        for (const chunk of historyChunks) {
          if (!isRecord(chunk)) continue;
          matchedChunk = true;
          const chunkMeta = isRecord(chunk.metadata) ? chunk.metadata : {};
          const phase =
            typeof chunkMeta.phase === 'number' && Number.isFinite(chunkMeta.phase)
              ? chunkMeta.phase
              : undefined;
          const chunkOrder =
            typeof chunkMeta.chunk_order === 'number' && Number.isFinite(chunkMeta.chunk_order)
              ? chunkMeta.chunk_order
              : undefined;
          const progress =
            typeof chunkMeta.progress === 'number' && Number.isFinite(chunkMeta.progress)
              ? Math.min(Math.max(Math.trunc(chunkMeta.progress), 0), 100)
              : undefined;

          const parsedMessages: ParsedHistorySyncMessage[] = [];
          const threads = Array.isArray(chunk.threads) ? chunk.threads : [];
          for (const thread of threads) {
            if (!isRecord(thread)) continue;
            const threadMsgs = Array.isArray(thread.messages) ? thread.messages : [];
            for (const m of threadMsgs) {
              if (!isRecord(m) || typeof m.id !== 'string' || !m.id) continue;
              const historyCtx = isRecord(m.history_context) ? m.history_context : undefined;
              parsedMessages.push({
                messageId: m.id,
                from: typeof m.from === 'string' ? m.from : undefined,
                to: typeof m.to === 'string' ? m.to : undefined,
                messageType: typeof m.type === 'string' ? m.type : 'unknown',
                timestamp: typeof m.timestamp === 'string' ? m.timestamp : undefined,
                historyStatus:
                  historyCtx && typeof historyCtx.status === 'string' ? historyCtx.status : undefined,
              });
            }
          }

          events.push({
            kind: 'history',
            eventKey: `wa_history:${wabaId ?? 'unknown'}:${phoneNumberId ?? 'unknown'}:${phase ?? 'na'}:${chunkOrder ?? 'na'}:${hashObjectDeterministic(chunk)}`,
            wabaId,
            phoneNumberId,
            phase,
            chunkOrder,
            progress,
            messages: parsedMessages,
          });
        }
        if (!matchedChunk) {
          events.push({
            kind: 'unsupported',
            eventKey: `wa_history_empty:${wabaId ?? 'unknown'}:${hashObjectDeterministic(valueObj)}`,
            objectType,
            field,
            wabaId,
          });
        }
        continue;
      }

      if (field === 'account_update') {
        const acctEvent = typeof valueObj.event === 'string' ? valueObj.event : 'UNKNOWN';
        const wabaInfo = isRecord(valueObj.waba_info) ? valueObj.waba_info : undefined;
        const disconnectInfo = isRecord(valueObj.disconnection_info)
          ? valueObj.disconnection_info
          : undefined;
        const acctWabaId =
          wabaInfo && typeof wabaInfo.waba_id === 'string' ? wabaInfo.waba_id : wabaId;
        const acctPhoneNumberId =
          typeof valueObj.phone_number_id === 'string'
            ? valueObj.phone_number_id
            : phoneNumberId;

        events.push({
          kind: 'account_update',
          eventKey: `wa_acct:${acctWabaId ?? 'unknown'}:${acctEvent}:${hashObjectDeterministic(valueObj)}`,
          wabaId: acctWabaId,
          phoneNumberId: acctPhoneNumberId,
          event: acctEvent,
          ownerBusinessId:
            wabaInfo && typeof wabaInfo.owner_business_id === 'string'
              ? wabaInfo.owner_business_id
              : undefined,
          partnerAppId:
            wabaInfo && typeof wabaInfo.partner_app_id === 'string'
              ? wabaInfo.partner_app_id
              : undefined,
          disconnectionReason:
            disconnectInfo && typeof disconnectInfo.reason === 'string'
              ? disconnectInfo.reason
              : undefined,
          initiatedBy:
            disconnectInfo && typeof disconnectInfo.initiated_by === 'string'
              ? disconnectInfo.initiated_by
              : undefined,
        });
        continue;
      }

      if (field !== 'messages') {
        events.push({
          kind: 'unsupported',
          eventKey: `unsupported_field:${wabaId ?? 'unknown'}:${field ?? 'unknown'}:${hashObjectDeterministic(change)}`,
          objectType,
          field,
          wabaId,
        });
        continue;
      }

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

export interface DebugTokenDiscoveryResult {
  wabaId?: string;
  scopes: string[];
}

export interface WabaDetailsResult {
  id: string;
  name?: string;
  businessPortfolioId?: string;
  businessPortfolioName?: string;
}

export interface WabaPhoneNumberResult {
  phoneNumberId?: string;
  displayPhoneNumber?: string;
  verifiedName?: string;
  codeVerificationStatus?: string;
  allNumbersCount: number;
  allPhoneNumberIds?: string[];
}

export interface WabaSubscriptionResult {
  subscribed: boolean;
  errorMessage?: string;
}

async function metaGraphJsonRequest(
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'DELETE';
    bearerToken: string;
    body?: unknown;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
  }
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> | null }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.bearerToken}`,
    Accept: 'application/json',
  };
  const hasBody = options.body !== undefined;
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetchFn(url, {
    method: options.method ?? 'GET',
    headers,
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(options.timeoutMs ?? 8_000),
  });

  let parsedBody: Record<string, unknown> | null = null;
  try {
    parsedBody = (await response.json()) as Record<string, unknown>;
  } catch {
    parsedBody = null;
  }

  return { ok: response.ok, status: response.status, body: parsedBody };
}

/**
 * Inspects an OAuth user access token using the Meta app token to discover granted granular scopes
 * and the authorized WABA ID when browser WA_EMBEDDED_SIGNUP postMessage metadata was omitted.
 */
export async function discoverWabaIdFromToken(params: {
  appId: string;
  appSecret: string;
  accessToken: string;
  graphApiVersion: string;
  fetchImpl?: FetchLike;
}): Promise<DebugTokenDiscoveryResult> {
  const endpoint = `https://graph.facebook.com/${params.graphApiVersion}/debug_token?input_token=${encodeURIComponent(
    params.accessToken
  )}`;

  try {
    const res = await metaGraphJsonRequest(endpoint, {
      method: 'GET',
      bearerToken: `${params.appId}|${params.appSecret}`,
      fetchImpl: params.fetchImpl,
    });
    if (!res.ok || !res.body || !isRecord(res.body.data)) {
      return { scopes: [] };
    }

    const data = res.body.data;
    const rawScopes = Array.isArray(data.scopes)
      ? data.scopes.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : [];

    let wabaId: string | undefined;
    if (Array.isArray(data.granular_scopes)) {
      for (const entry of data.granular_scopes) {
        if (!isRecord(entry)) continue;
        const scope = typeof entry.scope === 'string' ? entry.scope : '';
        if (scope && !rawScopes.includes(scope)) {
          rawScopes.push(scope);
        }
        if (
          (scope === 'whatsapp_business_management' || scope === 'whatsapp_business_messaging') &&
          Array.isArray(entry.target_ids)
        ) {
          const candidate = entry.target_ids.find(
            (id): id is string => typeof id === 'string' && /^[0-9]{4,32}$/.test(id)
          );
          if (candidate) {
            wabaId = candidate;
            break;
          }
        }
      }
    }

    return { wabaId, scopes: rawScopes };
  } catch {
    return { scopes: [] };
  }
}

/**
 * Retrieves WhatsApp Business Account metadata and optional Business Portfolio owner details.
 */
export async function fetchWabaDetails(params: {
  wabaId: string;
  accessToken: string;
  graphApiVersion: string;
  fetchImpl?: FetchLike;
}): Promise<WabaDetailsResult> {
  const baseUrl = `https://graph.facebook.com/${params.graphApiVersion}/${encodeURIComponent(
    params.wabaId
  )}`;

  try {
    let res = await metaGraphJsonRequest(`${baseUrl}?fields=id,name,owner_business_info`, {
      method: 'GET',
      bearerToken: params.accessToken,
      fetchImpl: params.fetchImpl,
    });

    if (!res.ok) {
      res = await metaGraphJsonRequest(`${baseUrl}?fields=id,name`, {
        method: 'GET',
        bearerToken: params.accessToken,
        fetchImpl: params.fetchImpl,
      });
    }

    if (!res.ok || !res.body) {
      return { id: params.wabaId };
    }

    const name = typeof res.body.name === 'string' && res.body.name.trim() ? res.body.name.trim() : undefined;
    const ownerInfo = isRecord(res.body.owner_business_info) ? res.body.owner_business_info : undefined;
    const businessPortfolioId =
      ownerInfo && typeof ownerInfo.id === 'string' && /^[0-9]{4,32}$/.test(ownerInfo.id)
        ? ownerInfo.id
        : undefined;
    const businessPortfolioName =
      ownerInfo && typeof ownerInfo.name === 'string' && ownerInfo.name.trim()
        ? ownerInfo.name.trim()
        : undefined;

    return {
      id: typeof res.body.id === 'string' ? res.body.id : params.wabaId,
      name: name ?? businessPortfolioName,
      businessPortfolioId,
      businessPortfolioName,
    };
  } catch {
    return { id: params.wabaId };
  }
}

/**
 * Fetches phone numbers belonging to the connected WABA and selects the bound or first number.
 */
export async function fetchWabaPhoneNumbers(params: {
  wabaId: string;
  preferredPhoneNumberId?: string;
  accessToken: string;
  graphApiVersion: string;
  fetchImpl?: FetchLike;
}): Promise<WabaPhoneNumberResult> {
  const endpoint = `https://graph.facebook.com/${params.graphApiVersion}/${encodeURIComponent(
    params.wabaId
  )}/phone_numbers?fields=id,display_phone_number,verified_name,code_verification_status`;

  try {
    const res = await metaGraphJsonRequest(endpoint, {
      method: 'GET',
      bearerToken: params.accessToken,
      fetchImpl: params.fetchImpl,
    });
    if (!res.ok || !res.body || !Array.isArray(res.body.data)) {
      return { allNumbersCount: 0 };
    }

    const entries = res.body.data.filter(isRecord);
    if (entries.length === 0) {
      return { allNumbersCount: 0 };
    }

    const chosen =
      (params.preferredPhoneNumberId
        ? entries.find((item) => item.id === params.preferredPhoneNumberId)
        : undefined) ?? entries[0];

    const phoneNumberId =
      typeof chosen.id === 'string' && /^[0-9]{4,32}$/.test(chosen.id)
        ? chosen.id
        : params.preferredPhoneNumberId;
    const displayPhoneNumber =
      typeof chosen.display_phone_number === 'string' && chosen.display_phone_number.trim()
        ? chosen.display_phone_number.trim()
        : undefined;
    const verifiedName =
      typeof chosen.verified_name === 'string' && chosen.verified_name.trim()
        ? chosen.verified_name.trim()
        : undefined;
    const codeVerificationStatus =
      typeof chosen.code_verification_status === 'string'
        ? chosen.code_verification_status
        : undefined;

    const allPhoneNumberIds = entries
      .map((item) => (typeof item.id === 'string' && /^[0-9]{4,32}$/.test(item.id) ? item.id : null))
      .filter((id): id is string => id !== null);

    return {
      phoneNumberId,
      displayPhoneNumber,
      verifiedName,
      codeVerificationStatus,
      allNumbersCount: entries.length,
      allPhoneNumberIds,
    };
  } catch {
    return { allNumbersCount: 0 };
  }
}

/**
 * Subscribes the AI VARSH Meta app to webhooks on the newly onboarded WABA.
 */
export async function subscribeAppToWaba(params: {
  wabaId: string;
  accessToken: string;
  graphApiVersion: string;
  fetchImpl?: FetchLike;
}): Promise<WabaSubscriptionResult> {
  const endpoint = `https://graph.facebook.com/${params.graphApiVersion}/${encodeURIComponent(
    params.wabaId
  )}/subscribed_apps`;

  try {
    const res = await metaGraphJsonRequest(endpoint, {
      method: 'POST',
      bearerToken: params.accessToken,
      fetchImpl: params.fetchImpl,
    });
    if (res.ok && res.body?.success === true) {
      return { subscribed: true };
    }
    return {
      subscribed: false,
      errorMessage: `Meta subscribed_apps returned HTTP ${res.status}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? redactString(err.message) : 'Network failure';
    return { subscribed: false, errorMessage: msg };
  }
}

/**
 * Unsubscribes the AI VARSH Meta app from webhooks on a disconnected customer WABA.
 */
export async function unsubscribeAppFromWaba(params: {
  wabaId: string;
  accessToken: string;
  graphApiVersion: string;
  fetchImpl?: FetchLike;
}): Promise<{ unsubscribed: boolean }> {
  const endpoint = `https://graph.facebook.com/${params.graphApiVersion}/${encodeURIComponent(
    params.wabaId
  )}/subscribed_apps`;

  try {
    const res = await metaGraphJsonRequest(endpoint, {
      method: 'DELETE',
      bearerToken: params.accessToken,
      fetchImpl: params.fetchImpl,
    });
    return { unsubscribed: res.ok && res.body?.success !== false };
  } catch {
    return { unsubscribed: false };
  }
}

/**
 * Best-effort token/permission revocation when a customer disconnects WhatsApp Business.
 */
export async function revokeMetaTokenPermissions(params: {
  accessToken: string;
  graphApiVersion: string;
  fetchImpl?: FetchLike;
}): Promise<{ revoked: boolean }> {
  const endpoint = `https://graph.facebook.com/${params.graphApiVersion}/me/permissions`;

  try {
    const res = await metaGraphJsonRequest(endpoint, {
      method: 'DELETE',
      bearerToken: params.accessToken,
      fetchImpl: params.fetchImpl,
    });
    return { revoked: res.ok };
  } catch {
    return { revoked: false };
  }
}

export interface PhoneNumberCoexistenceStatusResult {
  phoneNumberId: string;
  displayPhoneNumber?: string;
  verifiedName?: string;
  codeVerificationStatus?: string;
  accountStatus?: string;
  isOnBizApp?: boolean;
  platformType?: string;
  verifiedByMeta: boolean;
  timedOut?: boolean;
  httpStatus?: number;
  errorMessage?: string;
}

/**
 * Verifies official Coexistence status flags (`is_on_biz_app` and `platform_type`)
 * on a phone number node. Never assumes Coexistence unless Meta confirms it.
 */
export async function fetchPhoneNumberStatus(params: {
  phoneNumberId: string;
  accessToken: string;
  graphApiVersion: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}): Promise<PhoneNumberCoexistenceStatusResult> {
  const endpoint = `https://graph.facebook.com/${params.graphApiVersion}/${encodeURIComponent(
    params.phoneNumberId
  )}?fields=id,display_phone_number,verified_name,code_verification_status,status,is_on_biz_app,platform_type`;

  try {
    const res = await metaGraphJsonRequest(endpoint, {
      method: 'GET',
      bearerToken: params.accessToken,
      timeoutMs: params.timeoutMs,
      fetchImpl: params.fetchImpl,
    });

    if (!res.ok || !res.body) {
      const metaErr =
        res.body && isRecord(res.body.error) && typeof res.body.error.message === 'string'
          ? redactString(res.body.error.message)
          : undefined;
      return {
        phoneNumberId: params.phoneNumberId,
        verifiedByMeta: false,
        timedOut: res.status === 408 || res.status === 504,
        httpStatus: res.status,
        errorMessage: metaErr
          ? `Meta phone number status query failed (${res.status}): ${metaErr}`
          : `Meta phone number status query returned HTTP ${res.status}`,
      };
    }

    return {
      phoneNumberId:
        typeof res.body.id === 'string' && res.body.id ? res.body.id : params.phoneNumberId,
      displayPhoneNumber:
        typeof res.body.display_phone_number === 'string'
          ? res.body.display_phone_number
          : undefined,
      verifiedName:
        typeof res.body.verified_name === 'string' ? res.body.verified_name : undefined,
      codeVerificationStatus:
        typeof res.body.code_verification_status === 'string'
          ? res.body.code_verification_status
          : undefined,
      accountStatus: typeof res.body.status === 'string' ? res.body.status : undefined,
      isOnBizApp:
        typeof res.body.is_on_biz_app === 'boolean' ? res.body.is_on_biz_app : undefined,
      platformType:
        typeof res.body.platform_type === 'string' ? res.body.platform_type : undefined,
      verifiedByMeta: true,
    };
  } catch (err) {
    const msg = err instanceof Error ? redactString(err.message) : 'Network failure';
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' ||
        err.name === 'AbortError' ||
        /timeout|timed out|aborted/i.test(err.message));
    return {
      phoneNumberId: params.phoneNumberId,
      verifiedByMeta: false,
      timedOut: isTimeout,
      errorMessage: isTimeout ? `Meta status verification timed out (${msg})` : msg,
    };
  }
}

export type SmbSyncType = 'smb_app_state_sync' | 'history';

export interface SmbAppDataSyncResult {
  accepted: boolean;
  syncType: SmbSyncType;
  requestId?: string;
  errorCode?: number;
  errorMessage?: string;
}

/**
 * Initiates one-time SMB App Data synchronization (contacts or 180-day 1:1 chat history)
 * within Meta's 24-hour Coexistence onboarding window.
 */
export async function triggerSmbAppDataSync(params: {
  phoneNumberId: string;
  syncType: SmbSyncType;
  accessToken: string;
  graphApiVersion: string;
  fetchImpl?: FetchLike;
}): Promise<SmbAppDataSyncResult> {
  const endpoint = `https://graph.facebook.com/${params.graphApiVersion}/${encodeURIComponent(
    params.phoneNumberId
  )}/smb_app_data`;

  try {
    const res = await metaGraphJsonRequest(endpoint, {
      method: 'POST',
      bearerToken: params.accessToken,
      body: {
        messaging_product: 'whatsapp',
        sync_type: params.syncType,
      },
      fetchImpl: params.fetchImpl,
      timeoutMs: 10_000,
    });

    if (res.ok && res.body) {
      const requestId =
        typeof res.body.request_id === 'string' && res.body.request_id.trim()
          ? res.body.request_id.trim()
          : undefined;
      return {
        accepted: Boolean(requestId),
        syncType: params.syncType,
        requestId,
        ...(requestId ? {} : { errorMessage: 'Meta smb_app_data response missing request_id' }),
      };
    }

    const metaErr =
      res.body && isRecord(res.body.error) ? (res.body.error as Record<string, unknown>) : undefined;
    const rawCode = metaErr?.code;
    const errorCode =
      typeof rawCode === 'number' && Number.isFinite(rawCode) ? rawCode : undefined;
    const rawMsg = typeof metaErr?.message === 'string' ? redactString(metaErr.message) : undefined;

    return {
      accepted: false,
      syncType: params.syncType,
      errorCode,
      errorMessage: rawMsg ?? `Meta smb_app_data rejected request with HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      accepted: false,
      syncType: params.syncType,
      errorMessage: err instanceof Error ? redactString(err.message) : 'Network failure',
    };
  }
}
