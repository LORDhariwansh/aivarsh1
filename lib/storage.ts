import { createHash } from 'node:crypto';
import {
  decryptSecret,
  encryptSecret,
  hashPiiIdentifier,
  parseEncryptionKey,
} from './crypto.js';
import { getPostgresPool, pingPostgresPool, type PgQueryable } from './db/pool.js';

export type TenantStatus = 'active' | 'suspended' | 'pending';
export type IntegrationStatus = 'pending_waba_binding' | 'active' | 'revoked' | 'error';
export type WebhookEventKind = 'message' | 'status' | 'unsupported';
export type WebhookProcessingStatus =
  | 'received'
  | 'queued'
  | 'processing'
  | 'processed'
  | 'skipped'
  | 'failed';

export type MessageReplyStatus =
  | 'claimed'
  | 'ai_generated'
  | 'sent'
  | 'failed_ai'
  | 'failed_whatsapp'
  | 'skipped_unsupported'
  | 'duplicate_suppressed';

export class PersistenceUnavailableError extends Error {
  public readonly code: string;

  constructor(
    message = 'Persistent PostgreSQL storage is required in production but is not configured.',
    code = 'PERSISTENCE_UNAVAILABLE'
  ) {
    super(message);
    this.name = 'PersistenceUnavailableError';
    this.code = code;
  }
}

export class IntegrationOwnershipConflictError extends Error {
  public readonly code = 'INTEGRATION_OWNED_BY_OTHER_TENANT';

  constructor(message = 'This WhatsApp Business number is already connected to another workspace.') {
    super(message);
    this.name = 'IntegrationOwnershipConflictError';
  }
}

export type OnboardingMethod = 'oauth' | 'embedded_signup';

export interface OAuthTokenRecord {
  provider: 'meta_whatsapp';
  tenantId: string;
  tokenType: string;
  expiresInSeconds?: number;
  scopes?: string[];
  businessPortfolioId?: string;
  businessName?: string;
  wabaId?: string;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
  webhookSubscribed?: boolean;
  onboardingMethod?: OnboardingMethod;
  receivedAt: string;
  // Sensitive credential passed strictly to encrypted DB persistence
  accessToken: string;
}

export interface TokenPersistenceResult {
  persisted: boolean;
  storageMode: 'database';
  integrationId: string;
  status: IntegrationStatus;
  tenantId: string;
  businessPortfolioId?: string;
  businessName?: string;
  wabaId?: string;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
  webhookSubscribed?: boolean;
  expiresAt?: string;
  message: string;
}

export interface WhatsAppIntegrationSummary {
  integrationId: string;
  tenantId: string;
  tenantName: string;
  status: IntegrationStatus;
  onboardingMethod: OnboardingMethod;
  businessName?: string;
  businessPortfolioId?: string;
  wabaId?: string;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
  webhookSubscribed: boolean;
  tokenType: string;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RevocableIntegrationContext {
  integrationId: string;
  tenantId: string;
  status: IntegrationStatus;
  wabaId?: string;
  phoneNumberId?: string;
  accessToken?: string;
}

export interface ResolvedTenantIntegration {
  integrationId: string;
  tenantId: string;
  tenantStatus: TenantStatus;
  aiEnabled: boolean;
  aiSystemInstruction?: string;
  aiModel?: string;
  wabaId?: string;
  phoneNumberId: string;
  status: IntegrationStatus;
  tokenType: string;
  expiresAt?: string;
  // Decrypted strictly in-memory for outbound Meta Graph API calls; NEVER log or return to clients
  accessToken: string;
}

export interface WebhookEventRecordInput {
  provider: 'meta_whatsapp';
  eventKey: string;
  tenantId?: string;
  wabaId?: string;
  phoneNumberId?: string;
  eventKind: WebhookEventKind;
  messageId?: string;
  messageType?: string;
  statusValue?: string;
  payloadSha256: string;
  payloadSummary: Record<string, unknown>;
  processingStatus?: WebhookProcessingStatus;
}

export interface ClaimInboundReplyInput {
  tenantId: string;
  webhookEventId?: number;
  phoneNumberId: string;
  inboundMessageId: string;
  inboundMessageType: string;
  senderWaId: string;
  allowRetryFailedAi?: boolean;
}

export interface MarkReplyResultInput {
  replyStatus: MessageReplyStatus;
  outboundMessageId?: string;
  geminiModel?: string;
  aiLatencyMs?: number;
  whatsappLatencyMs?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface OAuthStateStore {
  recordIssuedState?: (nonce: string, tenantId: string, expiresAtMs: number) => Promise<void>;
  consumeNonce: (nonce: string, expiresAtMs: number, tenantId?: string) => Promise<boolean>;
}

export interface TokenPersistenceAdapter {
  saveIntegrationToken: (record: OAuthTokenRecord) => Promise<TokenPersistenceResult>;
  findActiveIntegrationByRouting?: (params: {
    phoneNumberId?: string;
    wabaId?: string;
  }) => Promise<ResolvedTenantIntegration | null>;
  getIntegrationSummary?: (tenantId: string) => Promise<WhatsAppIntegrationSummary | null>;
  getRevocableIntegrationContext?: (tenantId: string) => Promise<RevocableIntegrationContext | null>;
  markIntegrationRevoked?: (tenantId: string) => Promise<WhatsAppIntegrationSummary | null>;
}

export interface WebhookEventStore {
  claimWebhookEvent: (
    event: WebhookEventRecordInput
  ) => Promise<{ inserted: boolean; eventDbId?: number }>;
  updateWebhookEventStatus: (
    eventDbId: number,
    status: WebhookProcessingStatus,
    options?: { lastError?: string; incrementAttempt?: boolean; tenantId?: string }
  ) => Promise<void>;
}

export interface MessageLogStore {
  claimInboundReply: (
    input: ClaimInboundReplyInput
  ) => Promise<{ claimed: boolean; logId?: number }>;
  markReplyResult: (logId: number, update: MarkReplyResultInput) => Promise<void>;
  updateOutboundDeliveryStatus?: (outboundMessageId: string, status: string) => Promise<void>;
}

export interface BackendPersistence
  extends OAuthStateStore,
    TokenPersistenceAdapter,
    WebhookEventStore,
    MessageLogStore {
  ping: () => Promise<boolean>;
}

interface TenantRow {
  id: string;
  status: TenantStatus;
  ai_enabled: boolean;
  ai_system_instruction: string | null;
  ai_model: string | null;
}

interface IntegrationLookupRow {
  integration_id: string;
  tenant_id: string;
  tenant_status: TenantStatus;
  ai_enabled: boolean;
  ai_system_instruction: string | null;
  ai_model: string | null;
  waba_id: string | null;
  phone_number_id: string | null;
  access_token_ciphertext: string;
  token_iv: string;
  token_auth_tag: string;
  token_type: string;
  expires_at: string | Date | null;
  status: IntegrationStatus;
}

function buildTokenAad(provider: string, tenantId: string): string {
  return `${provider}:${tenantId}`;
}

export class PostgresBackendPersistence implements BackendPersistence {
  private readonly db: PgQueryable;
  private readonly encryptionKeyBytes?: Buffer;

  constructor(db: PgQueryable, tokenEncryptionKey?: string | Buffer) {
    this.db = db;
    if (tokenEncryptionKey) {
      this.encryptionKeyBytes =
        typeof tokenEncryptionKey === 'string'
          ? parseEncryptionKey(tokenEncryptionKey)
          : tokenEncryptionKey;
    }
  }

  private requireEncryptionKey(): Buffer {
    if (!this.encryptionKeyBytes) {
      throw new PersistenceUnavailableError(
        'TOKEN_ENCRYPTION_KEY is required to encrypt or decrypt Meta access tokens.',
        'ENCRYPTION_KEY_MISSING'
      );
    }
    return this.encryptionKeyBytes;
  }

  private async ensureTenantExists(tenantId: string): Promise<void> {
    await this.db.query(
      `INSERT INTO tenants (id, name, status)
       VALUES ($1, $2, 'active')
       ON CONFLICT (id) DO NOTHING`,
      [tenantId, tenantId === 'default' ? 'AI VARSH Default Tenant' : `Tenant ${tenantId}`]
    );
  }

  public async ping(): Promise<boolean> {
    return pingPostgresPool(this.db);
  }

  public async recordIssuedState(
    nonce: string,
    tenantId: string,
    expiresAtMs: number
  ): Promise<void> {
    await this.ensureTenantExists(tenantId);
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    await this.db.query(
      `INSERT INTO oauth_states (nonce, tenant_id, expires_at, consumed_at)
       VALUES ($1, $2, $3::timestamptz, NULL)
       ON CONFLICT (nonce) DO NOTHING`,
      [nonce, tenantId, expiresAtIso]
    );
  }

  public async consumeNonce(
    nonce: string,
    expiresAtMs: number,
    tenantId = 'default'
  ): Promise<boolean> {
    await this.ensureTenantExists(tenantId);
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const res = await this.db.query<{ nonce: string }>(
      `INSERT INTO oauth_states (nonce, tenant_id, expires_at, consumed_at)
       VALUES ($1, $2, $3::timestamptz, now())
       ON CONFLICT (nonce) DO UPDATE
         SET consumed_at = now()
       WHERE oauth_states.consumed_at IS NULL
         AND oauth_states.expires_at > now()
       RETURNING nonce`,
      [nonce, tenantId, expiresAtIso]
    );
    return (res.rowCount ?? res.rows.length) > 0;
  }

  public async saveIntegrationToken(record: OAuthTokenRecord): Promise<TokenPersistenceResult> {
    if (!record.accessToken) {
      throw new Error('Cannot persist empty access token');
    }

    const key = this.requireEncryptionKey();
    await this.ensureTenantExists(record.tenantId);

    // Enforce tenant isolation: prevent another tenant from hijacking an actively bound phone number
    if (record.phoneNumberId) {
      const conflictRes = await this.db.query<{ tenant_id: string }>(
        `SELECT tenant_id
         FROM whatsapp_integrations
         WHERE provider = 'meta_whatsapp'
           AND phone_number_id = $1
           AND status = 'active'
           AND tenant_id <> $2
         LIMIT 1`,
        [record.phoneNumberId, record.tenantId]
      );
      if ((conflictRes.rowCount ?? conflictRes.rows.length) > 0) {
        throw new IntegrationOwnershipConflictError(
          'This WhatsApp Phone Number ID is already connected to a different AI VARSH customer workspace.'
        );
      }
    }

    const encrypted = encryptSecret(record.accessToken, key, {
      aad: buildTokenAad(record.provider, record.tenantId),
      keyVersion: 1,
    });

    const expiresAtIso =
      typeof record.expiresInSeconds === 'number' && Number.isFinite(record.expiresInSeconds)
        ? new Date(Date.parse(record.receivedAt) + record.expiresInSeconds * 1000).toISOString()
        : null;

    const status: IntegrationStatus = record.phoneNumberId ? 'active' : 'pending_waba_binding';
    const onboardingMethod: OnboardingMethod = record.onboardingMethod ?? 'oauth';
    const webhookSubscribed = record.webhookSubscribed === true;

    const res = await this.db.query<{
      id: string;
      status: IntegrationStatus;
      business_portfolio_id: string | null;
      business_name: string | null;
      waba_id: string | null;
      phone_number_id: string | null;
      display_phone_number: string | null;
      webhook_subscribed: boolean;
      expires_at: string | Date | null;
    }>(
      `INSERT INTO whatsapp_integrations (
         tenant_id, provider, waba_id, phone_number_id, display_phone_number,
         business_portfolio_id, business_name, webhook_subscribed, onboarding_method,
         access_token_ciphertext, token_iv, token_auth_tag, token_key_version,
         token_type, scopes, expires_at, status, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17, now())
       ON CONFLICT (tenant_id, provider) DO UPDATE SET
         waba_id = CASE
           WHEN whatsapp_integrations.status = 'revoked' THEN EXCLUDED.waba_id
           ELSE COALESCE(EXCLUDED.waba_id, whatsapp_integrations.waba_id)
         END,
         phone_number_id = CASE
           WHEN whatsapp_integrations.status = 'revoked' THEN EXCLUDED.phone_number_id
           ELSE COALESCE(EXCLUDED.phone_number_id, whatsapp_integrations.phone_number_id)
         END,
         display_phone_number = CASE
           WHEN whatsapp_integrations.status = 'revoked' THEN EXCLUDED.display_phone_number
           ELSE COALESCE(EXCLUDED.display_phone_number, whatsapp_integrations.display_phone_number)
         END,
         business_portfolio_id = CASE
           WHEN whatsapp_integrations.status = 'revoked' THEN EXCLUDED.business_portfolio_id
           ELSE COALESCE(EXCLUDED.business_portfolio_id, whatsapp_integrations.business_portfolio_id)
         END,
         business_name = CASE
           WHEN whatsapp_integrations.status = 'revoked' THEN EXCLUDED.business_name
           ELSE COALESCE(EXCLUDED.business_name, whatsapp_integrations.business_name)
         END,
         webhook_subscribed = CASE
           WHEN whatsapp_integrations.status = 'revoked' THEN EXCLUDED.webhook_subscribed
           ELSE (whatsapp_integrations.webhook_subscribed OR EXCLUDED.webhook_subscribed)
         END,
         onboarding_method = EXCLUDED.onboarding_method,
         access_token_ciphertext = EXCLUDED.access_token_ciphertext,
         token_iv = EXCLUDED.token_iv,
         token_auth_tag = EXCLUDED.token_auth_tag,
         token_key_version = EXCLUDED.token_key_version,
         token_type = EXCLUDED.token_type,
         scopes = COALESCE(EXCLUDED.scopes, whatsapp_integrations.scopes),
         expires_at = EXCLUDED.expires_at,
         status = CASE
           WHEN (
             CASE
               WHEN whatsapp_integrations.status = 'revoked' THEN EXCLUDED.phone_number_id
               ELSE COALESCE(EXCLUDED.phone_number_id, whatsapp_integrations.phone_number_id)
             END
           ) IS NOT NULL THEN 'active'
           ELSE 'pending_waba_binding'
         END,
         updated_at = now()
       RETURNING id, status, business_portfolio_id, business_name, waba_id, phone_number_id, display_phone_number, webhook_subscribed, expires_at`,
      [
        record.tenantId,
        record.provider,
        record.wabaId ?? null,
        record.phoneNumberId ?? null,
        record.displayPhoneNumber ?? null,
        record.businessPortfolioId ?? null,
        record.businessName ?? null,
        webhookSubscribed,
        onboardingMethod,
        encrypted.ciphertext,
        encrypted.iv,
        encrypted.authTag,
        encrypted.keyVersion,
        record.tokenType,
        record.scopes ?? null,
        expiresAtIso,
        status,
      ]
    );

    const row = res.rows[0];
    const resolvedExpiresAt =
      row?.expires_at instanceof Date
        ? row.expires_at.toISOString()
        : (row?.expires_at ?? expiresAtIso ?? undefined);

    return {
      persisted: true,
      storageMode: 'database',
      integrationId: row?.id ?? 'unknown',
      status: row?.status ?? status,
      tenantId: record.tenantId,
      businessPortfolioId: row?.business_portfolio_id ?? record.businessPortfolioId,
      businessName: row?.business_name ?? record.businessName,
      wabaId: row?.waba_id ?? record.wabaId,
      phoneNumberId: row?.phone_number_id ?? record.phoneNumberId,
      displayPhoneNumber: row?.display_phone_number ?? record.displayPhoneNumber,
      webhookSubscribed: row?.webhook_subscribed ?? webhookSubscribed,
      expiresAt: resolvedExpiresAt ?? undefined,
      message:
        (row?.status ?? status) === 'active'
          ? 'Encrypted WhatsApp Business integration persisted and bound to phone number.'
          : 'Encrypted WhatsApp integration token persisted; bind a WABA phone_number_id to activate automated replies.',
    };
  }

  public async findActiveIntegrationByRouting(params: {
    phoneNumberId?: string;
    wabaId?: string;
  }): Promise<ResolvedTenantIntegration | null> {
    if (!params.phoneNumberId && !params.wabaId) {
      return null;
    }

    const key = this.requireEncryptionKey();
    let res: Pick<{ rows: IntegrationLookupRow[] }, 'rows'>;

    if (params.phoneNumberId) {
      res = await this.db.query<IntegrationLookupRow>(
        `SELECT
           wi.id AS integration_id,
           wi.tenant_id,
           t.status AS tenant_status,
           t.ai_enabled,
           t.ai_system_instruction,
           t.ai_model,
           wi.waba_id,
           wi.phone_number_id,
           wi.access_token_ciphertext,
           wi.token_iv,
           wi.token_auth_tag,
           wi.token_type,
           wi.expires_at,
           wi.status
         FROM whatsapp_integrations wi
         JOIN tenants t ON t.id = wi.tenant_id
         WHERE wi.provider = 'meta_whatsapp'
           AND wi.status = 'active'
           AND t.status = 'active'
           AND wi.phone_number_id = $1
         LIMIT 1`,
        [params.phoneNumberId]
      );
    } else {
      res = await this.db.query<IntegrationLookupRow>(
        `SELECT
           wi.id AS integration_id,
           wi.tenant_id,
           t.status AS tenant_status,
           t.ai_enabled,
           t.ai_system_instruction,
           t.ai_model,
           wi.waba_id,
           wi.phone_number_id,
           wi.access_token_ciphertext,
           wi.token_iv,
           wi.token_auth_tag,
           wi.token_type,
           wi.expires_at,
           wi.status
         FROM whatsapp_integrations wi
         JOIN tenants t ON t.id = wi.tenant_id
         WHERE wi.provider = 'meta_whatsapp'
           AND wi.status = 'active'
           AND t.status = 'active'
           AND wi.waba_id = $1
         ORDER BY wi.updated_at DESC
         LIMIT 1`,
        [params.wabaId]
      );
    }

    const row = res.rows[0];
    if (!row || !row.phone_number_id) {
      return null;
    }

    if (row.expires_at) {
      const expMs =
        row.expires_at instanceof Date ? row.expires_at.getTime() : Date.parse(row.expires_at);
      if (Number.isFinite(expMs) && expMs <= Date.now()) {
        return null;
      }
    }

    const decryptedAccessToken = decryptSecret(
      {
        ciphertext: row.access_token_ciphertext,
        iv: row.token_iv,
        authTag: row.token_auth_tag,
      },
      key,
      { aad: buildTokenAad('meta_whatsapp', row.tenant_id) }
    );

    return {
      integrationId: row.integration_id,
      tenantId: row.tenant_id,
      tenantStatus: row.tenant_status,
      aiEnabled: row.ai_enabled,
      aiSystemInstruction: row.ai_system_instruction ?? undefined,
      aiModel: row.ai_model ?? undefined,
      wabaId: row.waba_id ?? undefined,
      phoneNumberId: row.phone_number_id,
      status: row.status,
      tokenType: row.token_type,
      expiresAt:
        row.expires_at instanceof Date
          ? row.expires_at.toISOString()
          : (row.expires_at ?? undefined),
      accessToken: decryptedAccessToken,
    };
  }

  public async getTenantConfig(tenantId: string): Promise<TenantRow | null> {
    const res = await this.db.query<TenantRow>(
      `SELECT id, status, ai_enabled, ai_system_instruction, ai_model
       FROM tenants WHERE id = $1 LIMIT 1`,
      [tenantId]
    );
    return res.rows[0] ?? null;
  }

  public async getIntegrationSummary(tenantId: string): Promise<WhatsAppIntegrationSummary | null> {
    const res = await this.db.query<{
      integration_id: string;
      tenant_id: string;
      tenant_name: string;
      status: IntegrationStatus;
      onboarding_method: OnboardingMethod;
      business_name: string | null;
      business_portfolio_id: string | null;
      waba_id: string | null;
      phone_number_id: string | null;
      display_phone_number: string | null;
      webhook_subscribed: boolean;
      token_type: string;
      expires_at: string | Date | null;
      created_at: string | Date;
      updated_at: string | Date;
    }>(
      `SELECT
         wi.id AS integration_id,
         wi.tenant_id,
         t.name AS tenant_name,
         wi.status,
         wi.onboarding_method,
         wi.business_name,
         wi.business_portfolio_id,
         wi.waba_id,
         wi.phone_number_id,
         wi.display_phone_number,
         wi.webhook_subscribed,
         wi.token_type,
         wi.expires_at,
         wi.created_at,
         wi.updated_at
       FROM whatsapp_integrations wi
       JOIN tenants t ON t.id = wi.tenant_id
       WHERE wi.tenant_id = $1 AND wi.provider = 'meta_whatsapp'
       LIMIT 1`,
      [tenantId]
    );

    const row = res.rows[0];
    if (!row) {
      return null;
    }

    const toIso = (v: string | Date | null): string | undefined => {
      if (!v) return undefined;
      return v instanceof Date ? v.toISOString() : v;
    };

    return {
      integrationId: row.integration_id,
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      status: row.status,
      onboardingMethod: row.onboarding_method ?? 'oauth',
      businessName: row.business_name ?? undefined,
      businessPortfolioId: row.business_portfolio_id ?? undefined,
      wabaId: row.waba_id ?? undefined,
      phoneNumberId: row.phone_number_id ?? undefined,
      displayPhoneNumber: row.display_phone_number ?? undefined,
      webhookSubscribed: Boolean(row.webhook_subscribed),
      tokenType: row.token_type,
      expiresAt: toIso(row.expires_at),
      createdAt: toIso(row.created_at) ?? new Date().toISOString(),
      updatedAt: toIso(row.updated_at) ?? new Date().toISOString(),
    };
  }

  public async getRevocableIntegrationContext(
    tenantId: string
  ): Promise<RevocableIntegrationContext | null> {
    const res = await this.db.query<{
      integration_id: string;
      tenant_id: string;
      status: IntegrationStatus;
      waba_id: string | null;
      phone_number_id: string | null;
      access_token_ciphertext: string;
      token_iv: string;
      token_auth_tag: string;
    }>(
      `SELECT
         id AS integration_id,
         tenant_id,
         status,
         waba_id,
         phone_number_id,
         access_token_ciphertext,
         token_iv,
         token_auth_tag
       FROM whatsapp_integrations
       WHERE tenant_id = $1 AND provider = 'meta_whatsapp'
       LIMIT 1`,
      [tenantId]
    );

    const row = res.rows[0];
    if (!row) {
      return null;
    }

    let accessToken: string | undefined;
    if (
      row.status !== 'revoked' &&
      this.encryptionKeyBytes &&
      row.access_token_ciphertext &&
      row.access_token_ciphertext !== 'revoked' &&
      row.token_iv &&
      row.token_auth_tag
    ) {
      try {
        accessToken = decryptSecret(
          {
            ciphertext: row.access_token_ciphertext,
            iv: row.token_iv,
            authTag: row.token_auth_tag,
          },
          this.encryptionKeyBytes,
          { aad: buildTokenAad('meta_whatsapp', row.tenant_id) }
        );
      } catch {
        accessToken = undefined;
      }
    }

    return {
      integrationId: row.integration_id,
      tenantId: row.tenant_id,
      status: row.status,
      wabaId: row.waba_id ?? undefined,
      phoneNumberId: row.phone_number_id ?? undefined,
      accessToken,
    };
  }

  public async markIntegrationRevoked(tenantId: string): Promise<WhatsAppIntegrationSummary | null> {
    await this.db.query(
      `UPDATE whatsapp_integrations
       SET status = 'revoked',
           webhook_subscribed = false,
           access_token_ciphertext = 'revoked',
           token_iv = 'revoked',
           token_auth_tag = 'revoked',
           expires_at = NULL,
           updated_at = now()
       WHERE tenant_id = $1 AND provider = 'meta_whatsapp'`,
      [tenantId]
    );
    return this.getIntegrationSummary(tenantId);
  }

  public async claimWebhookEvent(
    event: WebhookEventRecordInput
  ): Promise<{ inserted: boolean; eventDbId?: number }> {
    const res = await this.db.query<{ id: number | string }>(
      `INSERT INTO webhook_events (
         provider, event_key, tenant_id, waba_id, phone_number_id,
         event_kind, message_id, message_type, status_value,
         payload_sha256, payload_summary, processing_status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
       ON CONFLICT (provider, event_key) DO NOTHING
       RETURNING id`,
      [
        event.provider,
        event.eventKey,
        event.tenantId ?? null,
        event.wabaId ?? null,
        event.phoneNumberId ?? null,
        event.eventKind,
        event.messageId ?? null,
        event.messageType ?? null,
        event.statusValue ?? null,
        event.payloadSha256,
        JSON.stringify(event.payloadSummary),
        event.processingStatus ?? 'received',
      ]
    );

    if ((res.rowCount ?? res.rows.length) === 0) {
      return { inserted: false };
    }

    const rawId = res.rows[0]?.id;
    return {
      inserted: true,
      eventDbId: rawId !== undefined ? Number(rawId) : undefined,
    };
  }

  public async updateWebhookEventStatus(
    eventDbId: number,
    status: WebhookProcessingStatus,
    options: { lastError?: string; incrementAttempt?: boolean; tenantId?: string } = {}
  ): Promise<void> {
    const processedAtClause =
      status === 'processed' || status === 'skipped' ? 'now()' : 'processed_at';
    const attemptExpr = options.incrementAttempt ? 'attempts + 1' : 'attempts';

    await this.db.query(
      `UPDATE webhook_events
       SET processing_status = $2,
           attempts = ${attemptExpr},
           last_error = COALESCE($3, last_error),
           tenant_id = COALESCE($4, tenant_id),
           processed_at = ${processedAtClause}
       WHERE id = $1`,
      [eventDbId, status, options.lastError ?? null, options.tenantId ?? null]
    );
  }

  public async claimInboundReply(
    input: ClaimInboundReplyInput
  ): Promise<{ claimed: boolean; logId?: number }> {
    const recipientHash = hashPiiIdentifier(input.senderWaId, this.encryptionKeyBytes);
    const conflictClause = input.allowRetryFailedAi
      ? `ON CONFLICT (tenant_id, inbound_message_id) DO UPDATE
         SET reply_status = 'claimed',
             error_code = NULL,
             error_message = NULL,
             updated_at = now()
         WHERE message_logs.reply_status = 'failed_ai'`
      : `ON CONFLICT (tenant_id, inbound_message_id) DO NOTHING`;

    const res = await this.db.query<{ id: number | string }>(
      `INSERT INTO message_logs (
         tenant_id, webhook_event_id, phone_number_id,
         inbound_message_id, inbound_message_type, recipient_hash, reply_status
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'claimed')
       ${conflictClause}
       RETURNING id`,
      [
        input.tenantId,
        input.webhookEventId ?? null,
        input.phoneNumberId,
        input.inboundMessageId,
        input.inboundMessageType,
        recipientHash,
      ]
    );

    if ((res.rowCount ?? res.rows.length) === 0) {
      return { claimed: false };
    }

    const rawId = res.rows[0]?.id;
    return {
      claimed: true,
      logId: rawId !== undefined ? Number(rawId) : undefined,
    };
  }

  public async markReplyResult(logId: number, update: MarkReplyResultInput): Promise<void> {
    await this.db.query(
      `UPDATE message_logs
       SET reply_status = $2,
           outbound_message_id = COALESCE($3, outbound_message_id),
           gemini_model = COALESCE($4, gemini_model),
           ai_latency_ms = COALESCE($5, ai_latency_ms),
           whatsapp_latency_ms = COALESCE($6, whatsapp_latency_ms),
           error_code = $7,
           error_message = $8,
           updated_at = now()
       WHERE id = $1`,
      [
        logId,
        update.replyStatus,
        update.outboundMessageId ?? null,
        update.geminiModel ?? null,
        update.aiLatencyMs ?? null,
        update.whatsappLatencyMs ?? null,
        update.errorCode ?? null,
        update.errorMessage ?? null,
      ]
    );
  }

  public async updateOutboundDeliveryStatus(
    outboundMessageId: string,
    status: string
  ): Promise<void> {
    await this.db.query(
      `UPDATE message_logs
       SET outbound_delivery_status = $2,
           outbound_status_updated_at = now(),
           error_code = CASE WHEN $2 = 'failed' THEN COALESCE(error_code, 'META_DELIVERY_FAILED') ELSE error_code END,
           updated_at = now()
       WHERE outbound_message_id = $1`,
      [outboundMessageId, status]
    );
  }
}

export function resolvePostgresPersistence(options: {
  databaseUrl?: string;
  tokenEncryptionKey?: string;
  requireDatabase: boolean;
  requireEncryptionKey?: boolean;
}): BackendPersistence {
  if (!options.databaseUrl) {
    if (options.requireDatabase) {
      throw new PersistenceUnavailableError(
        'DATABASE_URL is not configured. Refusing insecure in-memory persistence in production.',
        'DATABASE_NOT_CONFIGURED'
      );
    }
    throw new PersistenceUnavailableError(
      'DATABASE_URL is not configured.',
      'DATABASE_NOT_CONFIGURED'
    );
  }

  if (options.requireEncryptionKey && !options.tokenEncryptionKey) {
    throw new PersistenceUnavailableError(
      'TOKEN_ENCRYPTION_KEY is required when persisting or decrypting integration tokens.',
      'ENCRYPTION_KEY_MISSING'
    );
  }

  const pool = getPostgresPool(options.databaseUrl);
  return new PostgresBackendPersistence(pool, options.tokenEncryptionKey);
}

export function sha256PayloadDigest(rawBody: Buffer | string): string {
  return createHash('sha256').update(rawBody).digest('hex');
}
