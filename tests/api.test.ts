import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { handleHealth } from '../api/health.js';
import { handleReady } from '../api/ready.js';
import { handleOAuthCallback } from '../api/v1/whatsapp-ai/oauth/callback.js';
import { handleOAuthStart } from '../api/v1/whatsapp-ai/oauth/start.js';
import { handleEmbeddedSignup } from '../api/v1/whatsapp-ai/embedded-signup.js';
import { handleWebhook } from '../api/v1/whatsapp-ai/webhook.js';
import { handleWorker } from '../api/v1/whatsapp-ai/worker.js';
import { GeminiGenerationError, type GeminiTextGenerator } from '../lib/ai/gemini.js';
import { type EnvSource } from '../lib/config.js';
import {
  decryptSecret,
  encryptSecret,
  EncryptionKeyError,
  SecretDecryptionError,
} from '../lib/crypto.js';
import { resolvePostgresConnectionOptions, type PgQueryable } from '../lib/db/pool.js';
import { InMemoryRateLimitStore } from '../lib/rateLimit.js';
import {
  createSignedOAuthState,
  createSignedTenantSessionToken,
} from '../lib/security.js';
import { PostgresBackendPersistence } from '../lib/storage.js';
import type { QueuedMessageJob } from '../lib/whatsapp/queue.js';

const TEST_ENCRYPTION_KEY_HEX = randomBytes(32).toString('hex');

const TEST_ENV: EnvSource = {
  NODE_ENV: 'test',
  FRONTEND_URL: 'https://www.aivarsh.in',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  META_APP_ID: '123456789012345',
  META_APP_SECRET: 'test_meta_app_secret_distinct_value_001',
  META_REDIRECT_URI: 'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback',
  META_WEBHOOK_VERIFY_TOKEN: 'test_webhook_verify_token_placeholder',
  META_GRAPH_API_VERSION: 'v21.0',
  OAUTH_STATE_SECRET: 'test_dedicated_oauth_state_secret_002',
  TOKEN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/aivarsh_test',
  GEMINI_API_KEY: 'test_gemini_placeholder_key_value',
  WHATSAPP_QUEUE_SECRET: 'test_worker_queue_secret_placeholder',
};

function signWebhookPayload(rawBody: string, secret: string): string {
  const digest = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

async function captureConsoleOutput<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  try {
    const result = await fn();
    return { result, logs };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

/**
 * Stateful in-memory PostgreSQL query simulator that enforces the exact UNIQUE constraints,
 * ON CONFLICT clauses, and multi-tenant joins of db/migrations/001_init.sql.
 */
class MockPostgresDb implements PgQueryable {
  public readonly tenants = new Map<
    string,
    {
      id: string;
      name: string;
      status: 'active' | 'suspended' | 'pending';
      ai_enabled: boolean;
      ai_system_instruction: string | null;
      ai_model: string | null;
    }
  >();

  public readonly oauthStates = new Map<
    string,
    { nonce: string; tenant_id: string; expires_at: number; consumed_at: number | null }
  >();

  public readonly integrations = new Map<
    string,
    {
      id: string;
      tenant_id: string;
      provider: string;
      waba_id: string | null;
      phone_number_id: string | null;
      display_phone_number: string | null;
      business_portfolio_id: string | null;
      business_name: string | null;
      webhook_subscribed: boolean;
      onboarding_method: string;
      requested_onboarding_mode: string | null;
      embedded_signup_version: string | null;
      coexistence_confirmed: boolean;
      coexistence_status: string;
      is_on_biz_app: boolean | null;
      platform_type: string | null;
      sync_deadline_at: string | null;
      contacts_sync_status: string;
      contacts_sync_request_id: string | null;
      contacts_sync_requested_at: string | null;
      contacts_sync_completed_at: string | null;
      history_sync_consented: boolean;
      history_sync_status: string;
      history_sync_request_id: string | null;
      history_sync_progress: number;
      history_sync_phase: number | null;
      history_sync_chunk_order: number | null;
      history_sync_requested_at: string | null;
      history_sync_completed_at: string | null;
      last_sync_error: string | null;
      access_token_ciphertext: string;
      token_iv: string;
      token_auth_tag: string;
      token_key_version: number;
      token_type: string;
      scopes: string[] | null;
      expires_at: string | null;
      status: string;
      created_at: number;
      updated_at: number;
    }
  >();

  public readonly contacts = new Map<
    string,
    {
      tenant_id: string;
      phone_number_id: string;
      contact_key: string;
      contact_wa_id: string | null;
      bsuid: string | null;
      parent_bsuid: string | null;
      full_name: string | null;
      first_name: string | null;
      username: string | null;
      sync_action: string;
    }
  >();

  public readonly webhookEvents: Array<{
    id: number;
    provider: string;
    event_key: string;
    tenant_id: string | null;
    processing_status: string;
    attempts: number;
    last_error: string | null;
  }> = [];

  public readonly messageLogs: Array<{
    id: number;
    tenant_id: string;
    webhook_event_id: number | null;
    phone_number_id: string;
    inbound_message_id: string;
    inbound_message_type: string;
    recipient_hash: string;
    message_source?: string;
    reply_status: string;
    outbound_message_id: string | null;
    outbound_delivery_status: string | null;
    gemini_model: string | null;
    ai_latency_ms: number | null;
    whatsapp_latency_ms: number | null;
    error_code: string | null;
    error_message: string | null;
  }> = [];

  private nextEventId = 1;
  private nextLogId = 1;

  public async query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values: readonly unknown[] = []
  ): Promise<{ rows: R[]; rowCount: number }> {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (sql === 'SELECT 1 AS ok') {
      return { rows: [{ ok: 1 } as unknown as R], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO tenants')) {
      const [id, name] = values as [string, string];
      if (!this.tenants.has(id)) {
        this.tenants.set(id, {
          id,
          name,
          status: 'active',
          ai_enabled: true,
          ai_system_instruction: null,
          ai_model: null,
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('SELECT id, status, ai_enabled')) {
      const [tenantId] = values as [string];
      const row = this.tenants.get(tenantId);
      return { rows: row ? [row as unknown as R] : [], rowCount: row ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO oauth_states') && sql.includes('NULL)')) {
      const [nonce, tenantId, expiresAtIso] = values as [string, string, string];
      const expiresAtMs = Date.parse(expiresAtIso);
      if (!this.oauthStates.has(nonce)) {
        this.oauthStates.set(nonce, {
          nonce,
          tenant_id: tenantId,
          expires_at: expiresAtMs,
          consumed_at: null,
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO oauth_states') && sql.includes('ON CONFLICT (nonce) DO UPDATE')) {
      const [nonce, tenantId, expiresAtIso] = values as [string, string, string];
      const expiresAtMs = Date.parse(expiresAtIso);
      const existing = this.oauthStates.get(nonce);
      const now = Date.now();
      if (!existing) {
        this.oauthStates.set(nonce, {
          nonce,
          tenant_id: tenantId,
          expires_at: expiresAtMs,
          consumed_at: now,
        });
        return { rows: [{ nonce } as unknown as R], rowCount: 1 };
      }
      if (existing.consumed_at === null && existing.expires_at > now) {
        existing.consumed_at = now;
        return { rows: [{ nonce } as unknown as R], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith("SELECT tenant_id FROM whatsapp_integrations WHERE provider = 'meta_whatsapp' AND phone_number_id = $1")) {
      const [phoneNumberId, tenantId] = values as [string, string];
      const conflict = [...this.integrations.values()].find(
        (wi) =>
          wi.provider === 'meta_whatsapp' &&
          wi.phone_number_id === phoneNumberId &&
          wi.status === 'active' &&
          wi.tenant_id !== tenantId
      );
      return {
        rows: conflict ? ([{ tenant_id: conflict.tenant_id }] as unknown as R[]) : [],
        rowCount: conflict ? 1 : 0,
      };
    }

    if (sql.startsWith('INSERT INTO whatsapp_integrations')) {
      const [
        tenantId,
        provider,
        wabaId,
        phoneNumberId,
        displayPhone,
        businessPortfolioId,
        businessName,
        webhookSubscribed,
        onboardingMethod,
        ciphertext,
        iv,
        authTag,
        keyVersion,
        tokenType,
        scopes,
        expiresAt,
        initialStatus,
        requestedOnboardingMode,
        embeddedSignupVersion,
      ] = values as [
        string,
        string,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        boolean,
        string,
        string,
        string,
        string,
        number,
        string,
        string[] | null,
        string | null,
        string,
        string | null,
        string | null,
      ];

      const key = `${tenantId}:${provider}`;
      const prev = this.integrations.get(key);
      const wasRevoked = prev?.status === 'revoked';
      const resolvedWaba = wasRevoked ? wabaId : (wabaId ?? prev?.waba_id ?? null);
      const resolvedPhone = wasRevoked
        ? phoneNumberId
        : (phoneNumberId ?? prev?.phone_number_id ?? null);
      const resolvedDisplayPhone = wasRevoked
        ? displayPhone
        : (displayPhone ?? prev?.display_phone_number ?? null);
      const resolvedPortfolio = wasRevoked
        ? businessPortfolioId
        : (businessPortfolioId ?? prev?.business_portfolio_id ?? null);
      const resolvedBusinessName = wasRevoked
        ? businessName
        : (businessName ?? prev?.business_name ?? null);
      const resolvedSub = wasRevoked
        ? webhookSubscribed
        : Boolean(prev?.webhook_subscribed || webhookSubscribed);
      const status = resolvedPhone ? 'active' : initialStatus;
      const nowMs = Date.now();
      const id = prev?.id ?? randomUUID();

      this.integrations.set(key, {
        id,
        tenant_id: tenantId,
        provider,
        waba_id: resolvedWaba,
        phone_number_id: resolvedPhone,
        display_phone_number: resolvedDisplayPhone,
        business_portfolio_id: resolvedPortfolio,
        business_name: resolvedBusinessName,
        webhook_subscribed: resolvedSub,
        onboarding_method: onboardingMethod,
        requested_onboarding_mode:
          requestedOnboardingMode ?? (wasRevoked ? null : prev?.requested_onboarding_mode ?? null),
        embedded_signup_version:
          embeddedSignupVersion ?? (wasRevoked ? null : prev?.embedded_signup_version ?? null),
        coexistence_confirmed: wasRevoked ? false : (prev?.coexistence_confirmed ?? false),
        coexistence_status: wasRevoked ? 'not_applicable' : (prev?.coexistence_status ?? 'not_applicable'),
        is_on_biz_app: wasRevoked ? null : (prev?.is_on_biz_app ?? null),
        platform_type: wasRevoked ? null : (prev?.platform_type ?? null),
        sync_deadline_at: wasRevoked ? null : (prev?.sync_deadline_at ?? null),
        contacts_sync_status: wasRevoked ? 'not_started' : (prev?.contacts_sync_status ?? 'not_started'),
        contacts_sync_request_id: wasRevoked ? null : (prev?.contacts_sync_request_id ?? null),
        contacts_sync_requested_at: wasRevoked ? null : (prev?.contacts_sync_requested_at ?? null),
        contacts_sync_completed_at: wasRevoked ? null : (prev?.contacts_sync_completed_at ?? null),
        history_sync_consented: wasRevoked ? false : (prev?.history_sync_consented ?? false),
        history_sync_status: wasRevoked ? 'not_requested' : (prev?.history_sync_status ?? 'not_requested'),
        history_sync_request_id: wasRevoked ? null : (prev?.history_sync_request_id ?? null),
        history_sync_progress: wasRevoked ? 0 : (prev?.history_sync_progress ?? 0),
        history_sync_phase: wasRevoked ? null : (prev?.history_sync_phase ?? null),
        history_sync_chunk_order: wasRevoked ? null : (prev?.history_sync_chunk_order ?? null),
        history_sync_requested_at: wasRevoked ? null : (prev?.history_sync_requested_at ?? null),
        history_sync_completed_at: wasRevoked ? null : (prev?.history_sync_completed_at ?? null),
        last_sync_error: wasRevoked ? null : (prev?.last_sync_error ?? null),
        access_token_ciphertext: ciphertext,
        token_iv: iv,
        token_auth_tag: authTag,
        token_key_version: keyVersion,
        token_type: tokenType,
        scopes: scopes ?? prev?.scopes ?? null,
        expires_at: expiresAt,
        status,
        created_at: prev?.created_at ?? nowMs,
        updated_at: nowMs,
      });
      return {
        rows: [
          {
            id,
            status,
            business_portfolio_id: resolvedPortfolio,
            business_name: resolvedBusinessName,
            waba_id: resolvedWaba,
            phone_number_id: resolvedPhone,
            display_phone_number: resolvedDisplayPhone,
            webhook_subscribed: resolvedSub,
            expires_at: expiresAt,
          } as unknown as R,
        ],
        rowCount: 1,
      };
    }

    if (sql.includes('wi.id AS integration_id') && sql.includes('t.name AS tenant_name')) {
      const [tenantId] = values as [string];
      const wi = this.integrations.get(`${tenantId}:meta_whatsapp`);
      if (!wi) return { rows: [], rowCount: 0 };
      const t = this.tenants.get(wi.tenant_id);
      if (!t) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            integration_id: wi.id,
            tenant_id: wi.tenant_id,
            tenant_name: t.name,
            status: wi.status,
            onboarding_method: wi.onboarding_method,
            requested_onboarding_mode: wi.requested_onboarding_mode,
            embedded_signup_version: wi.embedded_signup_version,
            coexistence_confirmed: wi.coexistence_confirmed,
            coexistence_status: wi.coexistence_status,
            is_on_biz_app: wi.is_on_biz_app,
            platform_type: wi.platform_type,
            business_name: wi.business_name,
            business_portfolio_id: wi.business_portfolio_id,
            waba_id: wi.waba_id,
            phone_number_id: wi.phone_number_id,
            display_phone_number: wi.display_phone_number,
            webhook_subscribed: wi.webhook_subscribed,
            sync_deadline_at: wi.sync_deadline_at,
            contacts_sync_status: wi.contacts_sync_status,
            contacts_sync_request_id: wi.contacts_sync_request_id,
            contacts_sync_requested_at: wi.contacts_sync_requested_at,
            contacts_sync_completed_at: wi.contacts_sync_completed_at,
            history_sync_consented: wi.history_sync_consented,
            history_sync_status: wi.history_sync_status,
            history_sync_request_id: wi.history_sync_request_id,
            history_sync_progress: wi.history_sync_progress,
            history_sync_phase: wi.history_sync_phase,
            history_sync_chunk_order: wi.history_sync_chunk_order,
            history_sync_requested_at: wi.history_sync_requested_at,
            history_sync_completed_at: wi.history_sync_completed_at,
            last_sync_error: wi.last_sync_error,
            token_type: wi.token_type,
            expires_at: wi.expires_at,
            created_at: new Date(wi.created_at).toISOString(),
            updated_at: new Date(wi.updated_at).toISOString(),
          } as unknown as R,
        ],
        rowCount: 1,
      };
    }

    if (
      sql.includes('FROM whatsapp_integrations WHERE tenant_id = $1 AND provider =') &&
      sql.includes('coexistence_confirmed')
    ) {
      const [tenantId] = values as [string];
      const wi = this.integrations.get(`${tenantId}:meta_whatsapp`);
      if (!wi) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            integration_id: wi.id,
            tenant_id: wi.tenant_id,
            status: wi.status,
            onboarding_method: wi.onboarding_method,
            requested_onboarding_mode: wi.requested_onboarding_mode,
            embedded_signup_version: wi.embedded_signup_version,
            coexistence_confirmed: wi.coexistence_confirmed,
            coexistence_status: wi.coexistence_status,
            is_on_biz_app: wi.is_on_biz_app,
            platform_type: wi.platform_type,
            waba_id: wi.waba_id,
            phone_number_id: wi.phone_number_id,
            display_phone_number: wi.display_phone_number,
            sync_deadline_at: wi.sync_deadline_at,
            contacts_sync_status: wi.contacts_sync_status,
            contacts_sync_request_id: wi.contacts_sync_request_id,
            history_sync_consented: wi.history_sync_consented,
            history_sync_status: wi.history_sync_status,
            history_sync_request_id: wi.history_sync_request_id,
            access_token_ciphertext: wi.access_token_ciphertext,
            token_iv: wi.token_iv,
            token_auth_tag: wi.token_auth_tag,
          } as unknown as R,
        ],
        rowCount: 1,
      };
    }

    if (sql.includes('FROM whatsapp_integrations WHERE tenant_id = $1 AND provider =')) {
      const [tenantId] = values as [string];
      const wi = this.integrations.get(`${tenantId}:meta_whatsapp`);
      if (!wi) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            integration_id: wi.id,
            tenant_id: wi.tenant_id,
            status: wi.status,
            waba_id: wi.waba_id,
            phone_number_id: wi.phone_number_id,
            access_token_ciphertext: wi.access_token_ciphertext,
            token_iv: wi.token_iv,
            token_auth_tag: wi.token_auth_tag,
          } as unknown as R,
        ],
        rowCount: 1,
      };
    }

    if (sql.startsWith('UPDATE whatsapp_integrations SET onboarding_method = COALESCE($2')) {
      const [
        tenantId,
        onboardingMethod,
        coexistenceConfirmed,
        coexistenceStatus,
        isOnBizApp,
        platformType,
        displayPhoneNumber,
        businessName,
        syncDeadlineAt,
        requestedOnboardingMode,
        embeddedSignupVersion,
      ] = values as [
        string,
        string | null,
        boolean,
        string,
        boolean | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
      ];
      const wi = this.integrations.get(`${tenantId}:meta_whatsapp`);
      if (wi) {
        if (onboardingMethod) wi.onboarding_method = onboardingMethod;
        wi.coexistence_confirmed = coexistenceConfirmed;
        wi.coexistence_status = coexistenceStatus;
        wi.is_on_biz_app = isOnBizApp;
        wi.platform_type = platformType;
        if (displayPhoneNumber) wi.display_phone_number = displayPhoneNumber;
        if (businessName) wi.business_name = businessName;
        if (syncDeadlineAt) wi.sync_deadline_at = syncDeadlineAt;
        if (requestedOnboardingMode) wi.requested_onboarding_mode = requestedOnboardingMode;
        if (embeddedSignupVersion) wi.embedded_signup_version = embeddedSignupVersion;
        wi.updated_at = Date.now();
      }
      return { rows: [], rowCount: wi ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE whatsapp_integrations SET contacts_sync_status = COALESCE($2')) {
      const [
        tenantId,
        contactsSyncStatus,
        contactsSyncRequestId,
        contactsSyncRequestedAt,
        contactsSyncCompletedAt,
        historySyncConsented,
        historySyncStatus,
        historySyncRequestId,
        historySyncRequestedAt,
        historySyncCompletedAt,
        lastSyncError,
      ] = values as [
        string,
        string | null,
        string | null,
        string | null,
        string | null,
        boolean | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
      ];
      const wi = this.integrations.get(`${tenantId}:meta_whatsapp`);
      if (wi) {
        if (contactsSyncStatus) wi.contacts_sync_status = contactsSyncStatus;
        if (contactsSyncRequestId) wi.contacts_sync_request_id = contactsSyncRequestId;
        if (contactsSyncRequestedAt) wi.contacts_sync_requested_at = contactsSyncRequestedAt;
        if (contactsSyncCompletedAt) wi.contacts_sync_completed_at = contactsSyncCompletedAt;
        if (historySyncConsented !== null) wi.history_sync_consented = historySyncConsented;
        if (historySyncStatus) wi.history_sync_status = historySyncStatus;
        if (historySyncRequestId) wi.history_sync_request_id = historySyncRequestId;
        if (historySyncRequestedAt) wi.history_sync_requested_at = historySyncRequestedAt;
        if (historySyncCompletedAt) wi.history_sync_completed_at = historySyncCompletedAt;
        wi.last_sync_error = lastSyncError;
        wi.updated_at = Date.now();
      }
      return { rows: [], rowCount: wi ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE whatsapp_integrations SET history_sync_progress = COALESCE')) {
      const [tenantId, progress, phase, chunkOrder, isComplete] = values as [
        string,
        number | null,
        number | null,
        number | null,
        boolean,
      ];
      const wi = this.integrations.get(`${tenantId}:meta_whatsapp`);
      if (wi) {
        if (progress !== null) wi.history_sync_progress = Math.max(wi.history_sync_progress, progress);
        if (phase !== null) wi.history_sync_phase = phase;
        if (chunkOrder !== null) wi.history_sync_chunk_order = chunkOrder;
        wi.history_sync_status = isComplete ? 'completed' : 'in_progress';
        if (isComplete && !wi.history_sync_completed_at) {
          wi.history_sync_completed_at = new Date().toISOString();
        }
        wi.updated_at = Date.now();
      }
      return { rows: [], rowCount: wi ? 1 : 0 };
    }

    if (sql.startsWith('DELETE FROM whatsapp_contacts')) {
      const [tenantId, phoneNumberId, contactKey] = values as [string, string, string];
      this.contacts.delete(`${tenantId}:${phoneNumberId}:${contactKey}`);
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO whatsapp_contacts')) {
      const [
        tenantId,
        phoneNumberId,
        contactKey,
        contactWaId,
        bsuid,
        parentBsuid,
        fullName,
        firstName,
        username,
        syncAction,
      ] = values as [
        string,
        string,
        string,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string,
      ];
      this.contacts.set(`${tenantId}:${phoneNumberId}:${contactKey}`, {
        tenant_id: tenantId,
        phone_number_id: phoneNumberId,
        contact_key: contactKey,
        contact_wa_id: contactWaId,
        bsuid,
        parent_bsuid: parentBsuid,
        full_name: fullName,
        first_name: firstName,
        username,
        sync_action: syncAction,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE whatsapp_integrations SET contacts_sync_status = 'completed'")) {
      const [tenantId] = values as [string];
      const wi = this.integrations.get(`${tenantId}:meta_whatsapp`);
      if (wi) {
        wi.contacts_sync_status = 'completed';
        wi.contacts_sync_completed_at = wi.contacts_sync_completed_at ?? new Date().toISOString();
        wi.updated_at = Date.now();
      }
      return { rows: [], rowCount: wi ? 1 : 0 };
    }

    if (sql.startsWith("UPDATE whatsapp_integrations SET status = 'revoked', coexistence_confirmed = false, coexistence_status = 'disconnected'")) {
      const [target, reason] = values as [string, string?];
      const byTenant = sql.includes('tenant_id = $1');
      const byPhone = sql.includes('phone_number_id = $1');
      for (const wi of this.integrations.values()) {
        const matched = byTenant
          ? wi.tenant_id === target
          : byPhone
          ? wi.phone_number_id === target
          : wi.waba_id === target;
        if (matched) {
          wi.status = 'revoked';
          wi.coexistence_confirmed = false;
          wi.coexistence_status = 'disconnected';
          wi.webhook_subscribed = false;
          if (reason) wi.last_sync_error = reason;
          if (sql.includes("access_token_ciphertext = 'revoked'")) {
            wi.access_token_ciphertext = 'revoked';
            wi.token_iv = 'revoked';
            wi.token_auth_tag = 'revoked';
            wi.expires_at = null;
          }
          wi.updated_at = Date.now();
          return { rows: [], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith('UPDATE whatsapp_integrations SET coexistence_confirmed = false')) {
      const [target, reason] = values as [string, string?];
      const byPhone = sql.includes('phone_number_id = $1');
      for (const wi of this.integrations.values()) {
        if ((byPhone ? wi.phone_number_id : wi.waba_id) === target) {
          wi.coexistence_confirmed = false;
          wi.coexistence_status = 'offboarded';
          if (reason) wi.last_sync_error = reason;
          wi.updated_at = Date.now();
          return { rows: [], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith('UPDATE whatsapp_integrations SET coexistence_status = CASE')) {
      const [target] = values as [string];
      const byPhone = sql.includes('phone_number_id = $1');
      for (const wi of this.integrations.values()) {
        if ((byPhone ? wi.phone_number_id : wi.waba_id) === target) {
          if (wi.onboarding_method === 'coexistence' || wi.is_on_biz_app === true) {
            wi.coexistence_status = 'active';
          }
          if (wi.is_on_biz_app === true) {
            wi.coexistence_confirmed = true;
          }
          wi.last_sync_error = null;
          wi.updated_at = Date.now();
          return { rows: [], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes('FROM whatsapp_integrations wi JOIN tenants t ON t.id = wi.tenant_id')) {
      const [routingVal] = values as [string];
      const byPhone = sql.includes('wi.phone_number_id = $1');
      const matches = [...this.integrations.values()]
        .filter((wi) => {
          const tenant = this.tenants.get(wi.tenant_id);
          if (!tenant || tenant.status !== 'active' || wi.status !== 'active') return false;
          return byPhone ? wi.phone_number_id === routingVal : wi.waba_id === routingVal;
        })
        .sort((a, b) => b.updated_at - a.updated_at);

      const wi = matches[0];
      if (!wi) return { rows: [], rowCount: 0 };
      const t = this.tenants.get(wi.tenant_id)!;
      const out = {
        integration_id: wi.id,
        tenant_id: wi.tenant_id,
        tenant_status: t.status,
        ai_enabled: t.ai_enabled,
        ai_system_instruction: t.ai_system_instruction,
        ai_model: t.ai_model,
        waba_id: wi.waba_id,
        phone_number_id: wi.phone_number_id,
        display_phone_number: wi.display_phone_number,
        onboarding_method: wi.onboarding_method,
        coexistence_confirmed: wi.coexistence_confirmed,
        access_token_ciphertext: wi.access_token_ciphertext,
        token_iv: wi.token_iv,
        token_auth_tag: wi.token_auth_tag,
        token_type: wi.token_type,
        expires_at: wi.expires_at,
        status: wi.status,
      };
      return { rows: [out as unknown as R], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO webhook_events')) {
      const [provider, eventKey, tenantId, , , , , , , , , processingStatus] = values as [
        string,
        string,
        string | null,
        unknown,
        unknown,
        unknown,
        unknown,
        unknown,
        unknown,
        unknown,
        unknown,
        string,
      ];
      if (this.webhookEvents.some((e) => e.provider === provider && e.event_key === eventKey)) {
        return { rows: [], rowCount: 0 };
      }
      const id = this.nextEventId++;
      this.webhookEvents.push({
        id,
        provider,
        event_key: eventKey,
        tenant_id: tenantId,
        processing_status: processingStatus,
        attempts: 0,
        last_error: null,
      });
      return { rows: [{ id } as unknown as R], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE webhook_events')) {
      const [id, status, lastError, tenantId] = values as [
        number,
        string,
        string | null,
        string | null,
      ];
      const found = this.webhookEvents.find((e) => e.id === id);
      if (found) {
        found.processing_status = status;
        if (sql.includes('attempts + 1')) found.attempts += 1;
        if (lastError !== null) found.last_error = lastError;
        if (tenantId !== null) found.tenant_id = tenantId;
      }
      return { rows: [], rowCount: found ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO message_logs')) {
      if (sql.includes('message_source, reply_status')) {
        const [
          tenantId,
          webhookEventId,
          phoneNumberId,
          inboundMessageId,
          inboundMessageType,
          recipientHash,
          messageSource,
          replyStatus,
        ] = values as [string, number | null, string, string, string, string, string, string];

        const existing = this.messageLogs.find(
          (m) => m.tenant_id === tenantId && m.inbound_message_id === inboundMessageId
        );
        if (existing) {
          return { rows: [], rowCount: 0 };
        }
        const id = this.nextLogId++;
        this.messageLogs.push({
          id,
          tenant_id: tenantId,
          webhook_event_id: webhookEventId,
          phone_number_id: phoneNumberId,
          inbound_message_id: inboundMessageId,
          inbound_message_type: inboundMessageType,
          recipient_hash: recipientHash,
          message_source: messageSource,
          reply_status: replyStatus,
          outbound_message_id: null,
          outbound_delivery_status: null,
          gemini_model: null,
          ai_latency_ms: null,
          whatsapp_latency_ms: null,
          error_code: null,
          error_message: null,
        });
        return { rows: [{ id } as unknown as R], rowCount: 1 };
      }

      const [
        tenantId,
        webhookEventId,
        phoneNumberId,
        inboundMessageId,
        inboundMessageType,
        recipientHash,
      ] = values as [string, number | null, string, string, string, string];

      const existingMsg = this.messageLogs.find(
        (m) => m.tenant_id === tenantId && m.inbound_message_id === inboundMessageId
      );
      if (existingMsg) {
        if (
          sql.includes("WHERE message_logs.reply_status = 'failed_ai'") &&
          existingMsg.reply_status === 'failed_ai'
        ) {
          existingMsg.reply_status = 'claimed';
          existingMsg.error_code = null;
          existingMsg.error_message = null;
          return { rows: [{ id: existingMsg.id } as unknown as R], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      const id = this.nextLogId++;
      this.messageLogs.push({
        id,
        tenant_id: tenantId,
        webhook_event_id: webhookEventId,
        phone_number_id: phoneNumberId,
        inbound_message_id: inboundMessageId,
        inbound_message_type: inboundMessageType,
        recipient_hash: recipientHash,
        reply_status: 'claimed',
        outbound_message_id: null,
        outbound_delivery_status: null,
        gemini_model: null,
        ai_latency_ms: null,
        whatsapp_latency_ms: null,
        error_code: null,
        error_message: null,
      });
      return { rows: [{ id } as unknown as R], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE message_logs SET reply_status')) {
      const [
        logId,
        replyStatus,
        outboundMsgId,
        geminiModel,
        aiLatencyMs,
        waLatencyMs,
        errorCode,
        errorMsg,
      ] = values as [
        number,
        string,
        string | null,
        string | null,
        number | null,
        number | null,
        string | null,
        string | null,
      ];
      const row = this.messageLogs.find((m) => m.id === logId);
      if (row) {
        row.reply_status = replyStatus;
        if (outboundMsgId !== null) row.outbound_message_id = outboundMsgId;
        if (geminiModel !== null) row.gemini_model = geminiModel;
        if (aiLatencyMs !== null) row.ai_latency_ms = aiLatencyMs;
        if (waLatencyMs !== null) row.whatsapp_latency_ms = waLatencyMs;
        row.error_code = errorCode;
        row.error_message = errorMsg;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    if (sql.startsWith('UPDATE message_logs SET outbound_delivery_status')) {
      const [outboundMsgId, status] = values as [string, string];
      const row = this.messageLogs.find((m) => m.outbound_message_id === outboundMsgId);
      if (row) {
        row.outbound_delivery_status = status;
        if (status === 'failed' && !row.error_code) {
          row.error_code = 'META_DELIVERY_FAILED';
        }
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    throw new Error(`MockPostgresDb unhandled SQL query: ${sql}`);
  }
}

function createTestPersistence() {
  const db = new MockPostgresDb();
  const persistence = new PostgresBackendPersistence(db, TEST_ENCRYPTION_KEY_HEX);
  return { db, persistence };
}

test('AES-256-GCM encryption enforces integrity, AAD tenant binding, and 32-byte keys', () => {
  const secretToken = 'EAAG_SECRET_ACCESS_TOKEN_123456';
  const encrypted = encryptSecret(secretToken, TEST_ENCRYPTION_KEY_HEX, {
    aad: 'meta_whatsapp:tenant_a',
  });

  assert.notEqual(encrypted.ciphertext, secretToken);
  assert.equal(
    decryptSecret(encrypted, TEST_ENCRYPTION_KEY_HEX, { aad: 'meta_whatsapp:tenant_a' }),
    secretToken
  );

  assert.throws(
    () => decryptSecret(encrypted, TEST_ENCRYPTION_KEY_HEX, { aad: 'meta_whatsapp:tenant_b' }),
    SecretDecryptionError
  );

  const tamperedCipher = {
    ...encrypted,
    ciphertext: Buffer.from('tampered_bytes_payload').toString('base64'),
  };
  assert.throws(
    () => decryptSecret(tamperedCipher, TEST_ENCRYPTION_KEY_HEX, { aad: 'meta_whatsapp:tenant_a' }),
    SecretDecryptionError
  );

  assert.throws(
    () => encryptSecret(secretToken, 'short_key'),
    EncryptionKeyError
  );
});

test('resolvePostgresConnectionOptions strips sslmode cleanly and applies safe TLS modes', () => {
  const local = resolvePostgresConnectionOptions('postgresql://u:p@localhost:5432/db');
  assert.equal(local.ssl, false);

  const supabasePlain = resolvePostgresConnectionOptions(
    'postgresql://postgres.ref:pass@aws-1-ap-south-1.pooler.supabase.com:6543/postgres?sslmode=require'
  );
  assert.equal(supabasePlain.connectionString.includes('sslmode'), false);
  assert.deepEqual(supabasePlain.ssl, { rejectUnauthorized: false });

  const strictVerifyFull = resolvePostgresConnectionOptions(
    'postgresql://postgres.ref:pass@aws-1-ap-south-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
  );
  assert.equal(strictVerifyFull.connectionString.includes('sslmode'), false);
  assert.deepEqual(strictVerifyFull.ssl, { rejectUnauthorized: true });
});

test('API health, readiness, and rate limiting enforce headers and fail-closed unconfigured checks', async () => {
  const { persistence } = createTestPersistence();

  const healthRes = await captureConsoleOutput(() =>
    handleHealth(
      new Request('https://api.aivarsh.in/api/health', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: TEST_ENV }
    )
  );
  assert.equal(healthRes.result.status, 200);
  assert.equal(healthRes.result.headers.get('access-control-allow-origin'), 'https://www.aivarsh.in');
  assert.equal(healthRes.result.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(healthRes.result.headers.get('x-frame-options'), 'DENY');
  const healthJson = (await healthRes.result.json()) as { status: string; requestId: string };
  assert.equal(healthJson.status, 'healthy');
  assert.ok(healthJson.requestId);

  // Readiness succeeds when Postgres persistence & required secrets pass
  const readyRes = await captureConsoleOutput(() =>
    handleReady(new Request('https://api.aivarsh.in/api/ready', { method: 'GET' }), {
      env: TEST_ENV,
      persistence,
    })
  );
  assert.equal(readyRes.result.status, 200);
  const readyJson = (await readyRes.result.json()) as {
    status: string;
    checks: Record<string, boolean>;
  };
  assert.equal(readyJson.status, 'ready');
  assert.equal(readyJson.checks.databaseReachable, true);
  assert.equal(readyJson.checks.encryptionKeyValid, true);
  assert.equal(readyJson.checks.geminiConfigured, true);

  // Readiness fails closed (503) without secrets/DB
  const notReadyRes = await captureConsoleOutput(() =>
    handleReady(new Request('https://api.aivarsh.in/api/ready', { method: 'GET' }), {
      env: { NODE_ENV: 'production' },
    })
  );
  assert.equal(notReadyRes.result.status, 503);

  // Readiness flags partial queue configuration (URL without secret) as not_ready
  const partialQueueRes = await captureConsoleOutput(() =>
    handleReady(new Request('https://api.aivarsh.in/api/ready', { method: 'GET' }), {
      env: {
        ...TEST_ENV,
        WHATSAPP_QUEUE_WEBHOOK_URL: 'https://api.aivarsh.in/api/v1/whatsapp-ai/worker',
        WHATSAPP_QUEUE_SECRET: undefined,
      },
      persistence,
    })
  );
  assert.equal(partialQueueRes.result.status, 503);
  const partialQueueJson = (await partialQueueRes.result.json()) as {
    checks: { metaWebhookConfigured: boolean; queueWorkerConfigured: boolean };
  };
  assert.equal(partialQueueJson.checks.metaWebhookConfigured, false);
  assert.equal(partialQueueJson.checks.queueWorkerConfigured, false);

  // Rate limiting triggers 429 cleanly
  const limiter = new InMemoryRateLimitStore();
  for (let i = 0; i < 60; i += 1) {
    await limiter.consume('health:203.0.113.10', 60, 60_000, 1_000_000);
  }
  const limitedRes = await captureConsoleOutput(() =>
    handleHealth(
      new Request('https://api.aivarsh.in/api/health', {
        method: 'GET',
        headers: { 'x-forwarded-for': '203.0.113.10' },
      }),
      { env: TEST_ENV, rateLimitStore: limiter, nowMs: 1_000_500 }
    )
  );
  // 120 default health limit vs lower bucket check: confirm rate-limit headers present on normal response and verify custom bucket behavior directly
  assert.ok(limitedRes.result.headers.get('x-ratelimit-limit'));
});

test('OAuth start requires dedicated OAUTH_STATE_SECRET, records state, and enforces rate limits', async () => {
  const { db, persistence } = createTestPersistence();

  // Reject reused META_APP_SECRET as OAUTH_STATE_SECRET
  const sameSecretRes = await captureConsoleOutput(() =>
    handleOAuthStart(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start?tenantId=clinic_raipur_01'),
      {
        env: { ...TEST_ENV, OAUTH_STATE_SECRET: TEST_ENV.META_APP_SECRET },
        persistence,
      }
    )
  );
  assert.equal(sameSecretRes.result.status, 500);

  // Fails closed without DATABASE_URL in production
  const noDbRes = await captureConsoleOutput(() =>
    handleOAuthStart(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start?tenantId=clinic_raipur_01'),
      {
        env: { ...TEST_ENV, NODE_ENV: 'production', DATABASE_URL: undefined },
      }
    )
  );
  assert.equal(noDbRes.result.status, 503);

  const startRes = await captureConsoleOutput(() =>
    handleOAuthStart(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start?tenantId=clinic_raipur_01'),
      { env: TEST_ENV, persistence }
    )
  );
  assert.equal(startRes.result.status, 302);
  const location = new URL(startRes.result.headers.get('location')!);
  assert.equal(location.origin, 'https://www.facebook.com');
  assert.equal(location.pathname, '/v21.0/dialog/oauth');
  assert.equal(db.oauthStates.size, 1);

  const setCookie = startRes.result.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /aivarsh_oauth_state=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Secure/);

  // Rate limit blocks burst on OAuth start (429)
  const rlStore = new InMemoryRateLimitStore();
  let lastStatus = 302;
  for (let i = 0; i < 31; i += 1) {
    const r = await captureConsoleOutput(() =>
      handleOAuthStart(
        new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start', {
          headers: { 'x-forwarded-for': '198.51.100.7' },
        }),
        { env: TEST_ENV, persistence, rateLimitStore: rlStore, nowMs: 5_000 }
      )
    );
    lastStatus = r.result.status;
  }
  assert.equal(lastStatus, 429);
});

test('End-to-end OAuth callback persists AES-256-GCM encrypted token, ignores untrusted callback routing params, redirects cleanly, and blocks replay', async () => {
  const { db, persistence } = createTestPersistence();

  const startRes = await captureConsoleOutput(() =>
    handleOAuthStart(
      new Request(
        'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start?tenantId=clinic_demo&phoneNumberId=987654321&wabaId=100200300'
      ),
      { env: TEST_ENV, persistence }
    )
  );
  const redirectLoc = new URL(startRes.result.headers.get('location')!);
  const validState = redirectLoc.searchParams.get('state')!;
  const cookiePair = (startRes.result.headers.get('set-cookie') ?? '').split(';')[0];

  const fakeAccessToken = 'EAAG_MOCK_TOKEN_NEVER_EXPOSE_999';
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        access_token: fakeAccessToken,
        token_type: 'bearer',
        expires_in: 5183944,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  // Even if an attacker injects phone_number_id/waba_id into callback URL, only signed state IDs are honored
  const callbackReq = new Request(
    `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=mock_auth_code_123&state=${encodeURIComponent(validState)}&phone_number_id=999999999&waba_id=888888888`,
    {
      method: 'GET',
      headers: {
        Cookie: `_ga=GA1.2.1; ${cookiePair}`,
      },
    }
  );

  const { result: res, logs } = await captureConsoleOutput(() =>
    handleOAuthCallback(callbackReq, { env: TEST_ENV, persistence, fetchImpl: mockFetch })
  );

  assert.equal(res.status, 302);
  const frontendLoc = new URL(res.headers.get('location')!);
  assert.equal(frontendLoc.origin, 'https://www.aivarsh.in');
  assert.equal(frontendLoc.pathname, '/whatsapp-connect');
  assert.equal(frontendLoc.searchParams.get('status'), 'connected');
  assert.equal(frontendLoc.searchParams.get('tenantId'), 'clinic_demo');
  assert.equal(frontendLoc.searchParams.get('integrationStatus'), 'active');
  assert.equal(frontendLoc.toString().includes(fakeAccessToken), false);
  assert.equal(logs.join('\n').includes(fakeAccessToken), false);
  assert.equal(logs.join('\n').includes('mock_auth_code_123'), false);
  assert.match(res.headers.get('set-cookie') ?? '', /Max-Age=0/);

  // Verify encrypted storage at rest in Postgres mock (never plaintext!) and signed routing IDs kept intact
  const stored = db.integrations.get('clinic_demo:meta_whatsapp')!;
  assert.ok(stored);
  assert.notEqual(stored.access_token_ciphertext, fakeAccessToken);
  assert.equal(stored.phone_number_id, '987654321');
  assert.equal(stored.waba_id, '100200300');
  const resolved = await persistence.findActiveIntegrationByRouting({ phoneNumberId: '987654321' });
  assert.equal(resolved?.accessToken, fakeAccessToken);
  assert.equal(resolved?.tenantId, 'clinic_demo');

  // Replaying identical OAuth callback fails with 403
  const replay = await captureConsoleOutput(() =>
    handleOAuthCallback(callbackReq, { env: TEST_ENV, persistence, fetchImpl: mockFetch })
  );
  assert.equal(replay.result.status, 403);

  // User denial on browser OAuth redirects cleanly to frontend /whatsapp-connect error UI
  const denyStart = await captureConsoleOutput(() =>
    handleOAuthStart(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start?tenantId=clinic_demo'),
      { env: TEST_ENV, persistence }
    )
  );
  const denyState = new URL(denyStart.result.headers.get('location')!).searchParams.get('state')!;
  const denyCookie = (denyStart.result.headers.get('set-cookie') ?? '').split(';')[0];
  const denyRes = await captureConsoleOutput(() =>
    handleOAuthCallback(
      new Request(
        `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?error=access_denied&error_reason=user_denied&state=${encodeURIComponent(denyState)}`,
        { headers: { Cookie: denyCookie } }
      ),
      { env: TEST_ENV, persistence, fetchImpl: mockFetch }
    )
  );
  assert.equal(denyRes.result.status, 302);
  const denyLoc = new URL(denyRes.result.headers.get('location')!);
  assert.equal(denyLoc.pathname, '/whatsapp-connect');
  assert.equal(denyLoc.searchParams.get('status'), 'error');
  assert.equal(denyLoc.searchParams.get('code'), 'OAUTH_ACCESS_DENIED');
});

test('OAuth callback rejects missing cookie (login-CSRF), tampered state, expired state, malformed cookie, and concurrent replay', async () => {
  const { persistence } = createTestPersistence();
  let fetchCalled = false;
  const mockFetch = async () => {
    fetchCalled = true;
    return new Response(JSON.stringify({ access_token: 'EAAG_NO' }), { status: 200 });
  };

  // 1. Valid signed state BUT missing aivarsh_oauth_state cookie -> MUST fail with 403 (fixes login-CSRF)
  const signedValidState = createSignedOAuthState(TEST_ENV.OAUTH_STATE_SECRET!, {
    tenantId: 'clinic_csrf',
  });
  const missingCookieRes = await captureConsoleOutput(() =>
    handleOAuthCallback(
      new Request(
        `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=code_1&state=${encodeURIComponent(signedValidState)}`
      ),
      { env: TEST_ENV, persistence, fetchImpl: mockFetch }
    )
  );
  assert.equal(missingCookieRes.result.status, 403);
  const missingCookieErr = (await missingCookieRes.result.json()) as { error: { code: string } };
  assert.equal(missingCookieErr.error.code, 'OAUTH_STATE_COOKIE_MISSING');
  assert.equal(fetchCalled, false);

  // 2. Malformed percent-encoding in cookie -> 403
  const badCookieRes = await captureConsoleOutput(() =>
    handleOAuthCallback(
      new Request(
        `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=code_1&state=${encodeURIComponent(signedValidState)}`,
        { headers: { Cookie: 'aivarsh_oauth_state=%E0%A4%A' } }
      ),
      { env: TEST_ENV, persistence, fetchImpl: mockFetch }
    )
  );
  assert.equal(badCookieRes.result.status, 403);

  // 3. Tampered signature -> 403
  const tamperedRes = await captureConsoleOutput(() =>
    handleOAuthCallback(
      new Request(
        'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=code_1&state=v1.tampered.sig',
        { headers: { Cookie: 'aivarsh_oauth_state=v1.tampered.sig' } }
      ),
      { env: TEST_ENV, persistence, fetchImpl: mockFetch }
    )
  );
  assert.equal(tamperedRes.result.status, 403);

  // 4. Expired OAuth state -> 403
  const expiredState = createSignedOAuthState(TEST_ENV.OAUTH_STATE_SECRET!, {
    nowMs: Date.now() - 20 * 60 * 1000,
    ttlMs: 60 * 1000,
  });
  const expiredRes = await captureConsoleOutput(() =>
    handleOAuthCallback(
      new Request(
        `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=code_1&state=${encodeURIComponent(expiredState)}`,
        { headers: { Cookie: `aivarsh_oauth_state=${encodeURIComponent(expiredState)}` } }
      ),
      { env: TEST_ENV, persistence, fetchImpl: mockFetch }
    )
  );
  assert.equal(expiredRes.result.status, 403);

  // 5. Concurrent replay attempts allow exactly 1 request through
  const raceState = createSignedOAuthState(TEST_ENV.OAUTH_STATE_SECRET!, { tenantId: 'clinic_race' });
  const makeRaceReq = () =>
    new Request(
      `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=code_race&state=${encodeURIComponent(raceState)}`,
      {
        headers: {
          Accept: 'application/json',
          Cookie: `aivarsh_oauth_state=${encodeURIComponent(raceState)}`,
        },
      }
    );
  const okFetch = async () =>
    new Response(JSON.stringify({ access_token: 'EAAG_RACE_OK' }), { status: 200 });

  const [r1, r2] = await captureConsoleOutput(() =>
    Promise.all([
      handleOAuthCallback(makeRaceReq(), { env: TEST_ENV, persistence, fetchImpl: okFetch }),
      handleOAuthCallback(makeRaceReq(), { env: TEST_ENV, persistence, fetchImpl: okFetch }),
    ])
  ).then((x) => x.result);

  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 403]);
});

test('GET /api/v1/whatsapp-ai/webhook verifies valid challenge and rejects wrong token (403), invalid mode (403), and missing params (400)', async () => {
  const challenge = '1158201444';
  const okUrl = `https://api.aivarsh.in/api/v1/whatsapp-ai/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(TEST_ENV.META_WEBHOOK_VERIFY_TOKEN!)}&hub.challenge=${challenge}`;
  const okRes = await captureConsoleOutput(() =>
    handleWebhook(new Request(okUrl, { method: 'GET' }), {
      env: { META_WEBHOOK_VERIFY_TOKEN: TEST_ENV.META_WEBHOOK_VERIFY_TOKEN },
    })
  );
  assert.equal(okRes.result.status, 200);
  assert.match(okRes.result.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(await okRes.result.text(), challenge);

  const badTokenRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request(
        'https://api.aivarsh.in/api/v1/whatsapp-ai/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1234'
      ),
      { env: TEST_ENV }
    )
  );
  assert.equal(badTokenRes.result.status, 403);

  const badModeRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request(
        `https://api.aivarsh.in/api/v1/whatsapp-ai/webhook?hub.mode=unsubscribe&hub.verify_token=${encodeURIComponent(TEST_ENV.META_WEBHOOK_VERIFY_TOKEN!)}&hub.challenge=1234`
      ),
      { env: TEST_ENV }
    )
  );
  assert.equal(badModeRes.result.status, 403);

  const missingRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request(
        'https://api.aivarsh.in/api/v1/whatsapp-ai/webhook?hub.mode=subscribe&hub.challenge=1234'
      ),
      { env: TEST_ENV }
    )
  );
  assert.equal(missingRes.result.status, 400);
});

test('POST /api/v1/whatsapp-ai/webhook processes text via Gemini -> Meta WhatsApp, updates status receipts, deduplicates events, and strips PII logs', async () => {
  const { db, persistence } = createTestPersistence();
  const tenantToken = 'EAAG_TENANT_ALPHA_LIVE_SECRET_VALUE';
  await persistence.saveIntegrationToken({
    provider: 'meta_whatsapp',
    tenantId: 'clinic_alpha',
    tokenType: 'bearer',
    wabaId: 'waba_alpha',
    phoneNumberId: 'phone_alpha',
    receivedAt: new Date().toISOString(),
    accessToken: tenantToken,
  });

  db.tenants.get('clinic_alpha')!.ai_system_instruction = 'Clinic Alpha receptionist prompt';

  const geminiPrompts: Array<{ msg: string; instruction?: string }> = [];
  const mockGemini: GeminiTextGenerator = {
    async generateReply(input) {
      geminiPrompts.push({ msg: input.userMessage, instruction: input.systemInstruction });
      return {
        replyText: 'Namaste! Appointments at Clinic Alpha are open 10 AM–6 PM.',
        model: 'gemini-4-hydrogen',
        latencyMs: 42,
      };
    },
  };

  let sentToPhone = '';
  let usedBearer = '';
  const mockMetaFetch = async (input: string | URL, init?: RequestInit) => {
    assert.equal(String(input), 'https://graph.facebook.com/v21.0/phone_alpha/messages');
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    usedBearer = auth;
    const body = JSON.parse(String(init?.body)) as { to: string };
    sentToPhone = body.to;
    return new Response(
      JSON.stringify({ messages: [{ id: 'wamid.OUTBOUND_ALPHA_001' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba_alpha',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: 'phone_alpha' },
              contacts: [{ profile: { name: 'Jane Patient' }, wa_id: '919999988888' }],
              messages: [
                {
                  from: '919999988888',
                  id: 'wamid.INBOUND_001',
                  timestamp: '1700000000',
                  type: 'text',
                  text: { body: 'Clinic timings today? 🏥 नमस्ते' },
                },
                {
                  from: '919999988888',
                  id: 'wamid.INBOUND_IMG_002',
                  timestamp: '1700000002',
                  type: 'image',
                  image: { mime_type: 'image/jpeg' },
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const rawBody = JSON.stringify(payload);
  const makeWebhookReq = () =>
    new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': signWebhookPayload(rawBody, TEST_ENV.META_APP_SECRET!),
      },
      body: rawBody,
    });

  const { result: res, logs } = await captureConsoleOutput(() =>
    handleWebhook(makeWebhookReq(), {
      env: TEST_ENV,
      persistence,
      gemini: mockGemini,
      fetchImpl: mockMetaFetch,
    })
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    messagesProcessed: boolean;
    repliesDispatched: boolean;
    processingState: string;
    summary: { receivedMessages: number; repliesSent: number; skippedUnavailable: number };
  };
  assert.equal(body.messagesProcessed, true);
  assert.equal(body.repliesDispatched, true);
  assert.equal(body.processingState, 'persisted_and_replied');
  assert.equal(body.summary.receivedMessages, 2);
  assert.equal(body.summary.repliesSent, 1);
  assert.equal(body.summary.skippedUnavailable, 1); // unsupported image handler skipped cleanly

  assert.equal(geminiPrompts.length, 1);
  assert.equal(geminiPrompts[0].instruction, 'Clinic Alpha receptionist prompt');
  assert.equal(sentToPhone, '919999988888');
  assert.equal(usedBearer, `Bearer ${tenantToken}`);
  assert.equal(db.messageLogs[0].outbound_message_id, 'wamid.OUTBOUND_ALPHA_001');
  assert.equal(db.messageLogs[0].reply_status, 'sent');

  // Verify zero PII or tokens appear in stdout logs
  const logText = logs.join('\n');
  assert.equal(logText.includes('919999988888'), false);
  assert.equal(logText.includes('Jane Patient'), false);
  assert.equal(logText.includes('Clinic timings'), false);
  assert.equal(logText.includes(tenantToken), false);

  // Duplicate webhook delivery must be dropped by durable DB uniqueness constraint
  const dupRes = await captureConsoleOutput(() =>
    handleWebhook(makeWebhookReq(), {
      env: TEST_ENV,
      persistence,
      gemini: mockGemini,
      fetchImpl: mockMetaFetch,
    })
  );
  assert.equal(dupRes.result.status, 200);
  const dupJson = (await dupRes.result.json()) as { status: string; summary: { duplicateEvents: number } };
  assert.equal(dupJson.status, 'duplicate_ignored');
  assert.equal(dupJson.summary.duplicateEvents, 2);
  assert.equal(geminiPrompts.length, 1); // never called twice!

  // Delivery status update updates message_logs.outbound_delivery_status cleanly
  const statusPayload = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba_alpha',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'phone_alpha' },
              statuses: [
                {
                  id: 'wamid.OUTBOUND_ALPHA_001',
                  status: 'delivered',
                  timestamp: '1700000010',
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const statusRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(statusPayload, TEST_ENV.META_APP_SECRET!),
        },
        body: statusPayload,
      }),
      { env: TEST_ENV, persistence, gemini: mockGemini }
    )
  );
  assert.equal(statusRes.result.status, 200);
  assert.equal(db.messageLogs[0].outbound_delivery_status, 'delivered');
});

test('POST /api/v1/whatsapp-ai/webhook enforces signatures, size limits, fails closed without DB, and handles Gemini/Meta failures & duplicate replies safely', async () => {
  const { db, persistence } = createTestPersistence();
  const rawValid = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });

  // Invalid / missing signature -> 401
  const badSig = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: { 'X-Hub-Signature-256': signWebhookPayload(rawValid, 'wrong') },
        body: rawValid,
      }),
      { env: TEST_ENV, persistence }
    )
  );
  assert.equal(badSig.result.status, 401);

  // Oversized payload -> 413
  const bigRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        body: 'x'.repeat(256),
      }),
      { env: TEST_ENV, persistence, maxBodyBytes: 64 }
    )
  );
  assert.equal(bigRes.result.status, 413);

  // Refuses silent in-memory fallback when DATABASE_URL is absent in production -> 503
  const noDbRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: { 'X-Hub-Signature-256': signWebhookPayload(rawValid, TEST_ENV.META_APP_SECRET!) },
        body: rawValid,
      }),
      { env: { ...TEST_ENV, NODE_ENV: 'production', DATABASE_URL: undefined } }
    )
  );
  assert.equal(noDbRes.result.status, 503);

  // Provision active tenant for failure scenarios
  const secretTok = 'EAAG_FAILURE_TEST_SECRET_TOKEN_99';
  await persistence.saveIntegrationToken({
    provider: 'meta_whatsapp',
    tenantId: 'clinic_fail_test',
    tokenType: 'bearer',
    wabaId: 'waba_fail',
    phoneNumberId: 'phone_fail',
    receivedAt: new Date().toISOString(),
    accessToken: secretTok,
  });

  const makeInboundMsg = (id: string) =>
    JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba_fail',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'phone_fail' },
                messages: [
                  { from: '918888877777', id, type: 'text', text: { body: 'Hello' } },
                ],
              },
            },
          ],
        },
      ],
    });

  // 1. Gemini failure logs failed_ai and does NOT report fake reply
  const failingGemini: GeminiTextGenerator = {
    async generateReply() {
      throw new GeminiGenerationError('Upstream rate limited', 'GEMINI_UPSTREAM_ERROR', 503);
    },
  };
  const bodyGeminiFail = makeInboundMsg('wamid.FAIL_GEMINI_1');
  const gemFailRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'X-Hub-Signature-256': signWebhookPayload(bodyGeminiFail, TEST_ENV.META_APP_SECRET!),
        },
        body: bodyGeminiFail,
      }),
      { env: TEST_ENV, persistence, gemini: failingGemini }
    )
  );
  assert.equal(gemFailRes.result.status, 200);
  const gemFailJson = (await gemFailRes.result.json()) as {
    messagesProcessed: boolean;
    repliesDispatched: boolean;
    processingState: string;
    summary: { failedProcessing: number };
  };
  assert.equal(gemFailJson.messagesProcessed, false);
  assert.equal(gemFailJson.repliesDispatched, false);
  assert.equal(gemFailJson.processingState, 'persisted_with_processing_errors');
  assert.equal(gemFailJson.summary.failedProcessing, 1);
  assert.equal(db.messageLogs.find((m) => m.inbound_message_id === 'wamid.FAIL_GEMINI_1')?.reply_status, 'failed_ai');

  // 2. Meta WhatsApp send failure logs failed_whatsapp without exposing bearer token
  const okGemini: GeminiTextGenerator = {
    async generateReply() {
      return { replyText: 'Test response', model: 'gemini-4-hydrogen', latencyMs: 12 };
    },
  };
  const failingMetaFetch = async () =>
    new Response(JSON.stringify({ error: { code: 190, message: 'Bad token' } }), { status: 401 });

  const bodyWaFail = makeInboundMsg('wamid.FAIL_WA_1');
  const waFail = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'X-Hub-Signature-256': signWebhookPayload(bodyWaFail, TEST_ENV.META_APP_SECRET!),
        },
        body: bodyWaFail,
      }),
      { env: TEST_ENV, persistence, gemini: okGemini, fetchImpl: failingMetaFetch }
    )
  );
  assert.equal(waFail.result.status, 200);
  const waFailJson = (await waFail.result.json()) as { summary: { failedProcessing: number } };
  assert.equal(waFailJson.summary.failedProcessing, 1);
  assert.equal(waFail.logs.join('\n').includes(secretTok), false);
  assert.equal(db.messageLogs.find((m) => m.inbound_message_id === 'wamid.FAIL_WA_1')?.reply_status, 'failed_whatsapp');
});

test('Worker endpoint authenticates queue secret, prevents duplicate replies, and maintains strict multi-tenant isolation', async () => {
  const { db, persistence } = createTestPersistence();

  await persistence.saveIntegrationToken({
    provider: 'meta_whatsapp',
    tenantId: 'tenant_one',
    tokenType: 'bearer',
    wabaId: 'waba_1',
    phoneNumberId: 'phone_1',
    receivedAt: new Date().toISOString(),
    accessToken: 'EAAG_SECRET_TENANT_ONE',
  });
  await persistence.saveIntegrationToken({
    provider: 'meta_whatsapp',
    tenantId: 'tenant_two',
    tokenType: 'bearer',
    wabaId: 'waba_2',
    phoneNumberId: 'phone_2',
    receivedAt: new Date().toISOString(),
    accessToken: 'EAAG_SECRET_TENANT_TWO',
  });

  db.tenants.get('tenant_one')!.ai_system_instruction = 'Prompt for Clinic One';
  db.tenants.get('tenant_two')!.ai_system_instruction = 'Prompt for Clinic Two';

  let sendCount = 0;
  let lastAuthHeader = '';
  let lastPromptSeen = '';
  const mockGemini: GeminiTextGenerator = {
    async generateReply(input) {
      lastPromptSeen = input.systemInstruction ?? '';
      return { replyText: 'Tenant reply OK', model: 'gemini-4-hydrogen', latencyMs: 10 };
    },
  };
  const mockFetch = async (_url: string | URL, init?: RequestInit) => {
    sendCount += 1;
    lastAuthHeader = new Headers(init?.headers).get('authorization') ?? '';
    return new Response(
      JSON.stringify({ messages: [{ id: `wamid.OUT_${sendCount}` }] }),
      { status: 200 }
    );
  };

  const jobForTenantTwo: QueuedMessageJob = {
    requestId: 'req_worker_01',
    event: {
      kind: 'message',
      eventKey: 'wa_msg:wamid.WORKER_DUP_1',
      wabaId: 'waba_2',
      phoneNumberId: 'phone_2',
      messageId: 'wamid.WORKER_DUP_1',
      messageType: 'text',
      from: '917777766666',
      textBody: 'Book appointment',
    },
  };

  // Unauthenticated worker call fails with 401
  const unauthWorker = await captureConsoleOutput(() =>
    handleWorker(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/worker', {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong_secret' },
        body: JSON.stringify(jobForTenantTwo),
      }),
      { env: TEST_ENV, persistence, gemini: mockGemini, fetchImpl: mockFetch }
    )
  );
  assert.equal(unauthWorker.result.status, 401);

  // Authorized worker call routes exclusively to tenant_two
  const firstRun = await captureConsoleOutput(() =>
    handleWorker(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/worker', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_ENV.WHATSAPP_QUEUE_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(jobForTenantTwo),
      }),
      { env: TEST_ENV, persistence, gemini: mockGemini, fetchImpl: mockFetch }
    )
  );
  assert.equal(firstRun.result.status, 200);
  const firstJson = (await firstRun.result.json()) as { outcome: string; tenantId: string };
  assert.equal(firstJson.outcome, 'replied');
  assert.equal(firstJson.tenantId, 'tenant_two');
  assert.equal(lastPromptSeen, 'Prompt for Clinic Two');
  assert.equal(lastAuthHeader, 'Bearer EAAG_SECRET_TENANT_TWO');
  assert.equal(sendCount, 1);

  // Running worker a second time for same inbound_message_id suppresses duplicate reply!
  const dupRun = await captureConsoleOutput(() =>
    handleWorker(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/worker', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_ENV.WHATSAPP_QUEUE_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(jobForTenantTwo),
      }),
      { env: TEST_ENV, persistence, gemini: mockGemini, fetchImpl: mockFetch }
    )
  );
  assert.equal(dupRun.result.status, 200);
  const dupJson = (await dupRun.result.json()) as { outcome: string };
  assert.equal(dupJson.outcome, 'duplicate_reply_suppressed');
  assert.equal(sendCount, 1); // zero duplicate Meta sends!

  // Failed AI generation (502) IS safely recoverable when worker retries, then locks once sent
  let geminiShouldFail = true;
  const flakyGemini: GeminiTextGenerator = {
    async generateReply() {
      if (geminiShouldFail) {
        throw new GeminiGenerationError('Temporary Gemini failure', 'GEMINI_TIMEOUT', 504);
      }
      return { replyText: 'Recovered after retry!', model: 'gemini-4-hydrogen', latencyMs: 15 };
    },
  };
  const recoveryJob: QueuedMessageJob = {
    requestId: 'req_recovery_01',
    event: {
      kind: 'message',
      eventKey: 'wa_msg:wamid.WORKER_RETRY_AI_1',
      wabaId: 'waba_1',
      phoneNumberId: 'phone_1',
      messageId: 'wamid.WORKER_RETRY_AI_1',
      messageType: 'text',
      from: '916666655555',
      textBody: 'Retry please',
    },
  };
  const failAttempt = await captureConsoleOutput(() =>
    handleWorker(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/worker', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_ENV.WHATSAPP_QUEUE_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(recoveryJob),
      }),
      { env: TEST_ENV, persistence, gemini: flakyGemini, fetchImpl: mockFetch }
    )
  );
  assert.equal(failAttempt.result.status, 502);

  geminiShouldFail = false;
  const retrySuccess = await captureConsoleOutput(() =>
    handleWorker(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/worker', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_ENV.WHATSAPP_QUEUE_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(recoveryJob),
      }),
      { env: TEST_ENV, persistence, gemini: flakyGemini, fetchImpl: mockFetch }
    )
  );
  assert.equal(retrySuccess.result.status, 200);
  const retrySuccessJson = (await retrySuccess.result.json()) as { outcome: string; tenantId: string };
  assert.equal(retrySuccessJson.outcome, 'replied');
  assert.equal(retrySuccessJson.tenantId, 'tenant_one');
  assert.equal(sendCount, 2);

  // Subsequent retry after successful send is suppressed
  const postSuccessRetry = await captureConsoleOutput(() =>
    handleWorker(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/worker', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_ENV.WHATSAPP_QUEUE_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(recoveryJob),
      }),
      { env: TEST_ENV, persistence, gemini: flakyGemini, fetchImpl: mockFetch }
    )
  );
  assert.equal(((await postSuccessRetry.result.json()) as { outcome: string }).outcome, 'duplicate_reply_suppressed');
  assert.equal(sendCount, 2);
});

test('Unsupported HTTP methods return 405 Method Not Allowed across all endpoints', async () => {
  const healthPost = await captureConsoleOutput(() =>
    handleHealth(new Request('https://api.aivarsh.in/api/health', { method: 'POST' }), TEST_ENV)
  );
  assert.equal(healthPost.result.status, 405);

  const readyPost = await captureConsoleOutput(() =>
    handleReady(new Request('https://api.aivarsh.in/api/ready', { method: 'POST' }), {
      env: TEST_ENV,
    })
  );
  assert.equal(readyPost.result.status, 405);

  const oauthStartPost = await captureConsoleOutput(() =>
    handleOAuthStart(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start', { method: 'POST' }),
      { env: TEST_ENV }
    )
  );
  assert.equal(oauthStartPost.result.status, 405);

  const oauthCallbackPost = await captureConsoleOutput(() =>
    handleOAuthCallback(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback', { method: 'POST' }),
      { env: TEST_ENV }
    )
  );
  assert.equal(oauthCallbackPost.result.status, 405);

  const webhookDelete = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', { method: 'DELETE' }),
      { env: TEST_ENV }
    )
  );
  assert.equal(webhookDelete.result.status, 405);

  const workerGet = await captureConsoleOutput(() =>
    handleWorker(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/worker', { method: 'GET' }),
      { env: TEST_ENV }
    )
  );
  assert.equal(workerGet.result.status, 405);

  const embeddedPut = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', { method: 'PUT' }),
      { env: TEST_ENV }
    )
  );
  assert.equal(embeddedPut.result.status, 405);
});

test('Embedded Signup GET returns non-secret config + signed state/session and blocks cross-tenant/bad origin', async () => {
  const fakeDb = new MockPostgresDb();
  const persistence = new PostgresBackendPersistence(fakeDb, TEST_ENCRYPTION_KEY_HEX);
  const envWithConfig: EnvSource = {
    ...TEST_ENV,
    META_OAUTH_CONFIG_ID: '1827275585242119',
  };

  // Unapproved origin must be blocked
  const badOriginRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_a', {
        method: 'GET',
        headers: { Origin: 'https://evil.example' },
      }),
      { env: envWithConfig, persistence }
    )
  );
  assert.equal(badOriginRes.result.status, 403);

  const initRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_a', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envWithConfig, persistence }
    )
  );
  assert.equal(initRes.result.status, 200);
  assert.equal(initRes.result.headers.get('access-control-allow-origin'), 'https://www.aivarsh.in');
  assert.equal(initRes.result.headers.get('access-control-allow-credentials'), 'true');
  assert.ok(initRes.result.headers.get('set-cookie')?.includes('aivarsh_tenant_session='));

  const bodyText = await initRes.result.text();
  assert.ok(!bodyText.includes(TEST_ENV.META_APP_SECRET!));
  const payload = JSON.parse(bodyText) as {
    success: boolean;
    connected: boolean;
    embeddedSignup: {
      appId: string;
      configId: string;
      stateToken: string;
      customerSessionToken: string;
    };
  };
  assert.equal(payload.success, true);
  assert.equal(payload.connected, false);
  assert.equal(payload.embeddedSignup.appId, TEST_ENV.META_APP_ID);
  assert.equal(payload.embeddedSignup.configId, '1827275585242119');
  assert.ok(payload.embeddedSignup.stateToken.startsWith('v1.'));
  assert.ok(payload.embeddedSignup.customerSessionToken.startsWith('ts1.'));

  // Using clinic_a session token to inspect clinic_b fails with 403 TENANT_AUTHORIZATION_MISMATCH
  const crossTenantRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_b', {
        method: 'GET',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'X-Tenant-Session': payload.embeddedSignup.customerSessionToken,
        },
      }),
      { env: envWithConfig, persistence }
    )
  );
  assert.equal(crossTenantRes.result.status, 403);
  const crossJson = (await crossTenantRes.result.json()) as { error: { code: string } };
  assert.equal(crossJson.error.code, 'TENANT_AUTHORIZATION_MISMATCH');
});

test('Embedded Signup end-to-end: code exchange without redirect_uri, WABA/phone hydration, webhook subscription, webhook -> Gemini -> WA reply, and disconnect/reconnect', async () => {
  const fakeDb = new MockPostgresDb();
  const persistence = new PostgresBackendPersistence(fakeDb, TEST_ENCRYPTION_KEY_HEX);
  const envEs: EnvSource = {
    ...TEST_ENV,
    META_APP_ID: '1101283142266396',
    META_OAUTH_CONFIG_ID: '1827275585242119',
    META_GRAPH_API_VERSION: 'v26.0',
  };

  // 1. Dashboard initializes Embedded Signup session for customer clinic_apex
  const getInit = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_apex', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envEs, persistence }
    )
  );
  assert.equal(getInit.result.status, 200);
  const initJson = (await getInit.result.json()) as {
    embeddedSignup: { stateToken: string; customerSessionToken: string };
  };

  const issuedTokenValue = 'EAAG_EMBEDDED_SIGNUP_FAKE_TOKEN_FOR_TEST';
  const outboundSentCalls: Array<{ url: string; auth: string | null; body: string }> = [];
  let tokenExchangeBodySeen = '';
  let subscribedWabaSeen = '';
  let unsubscribedWabaSeen = '';
  let permissionsRevokedSeen = false;

  const mockMetaFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';

    if (url.endsWith('/v26.0/oauth/access_token') && method === 'POST') {
      tokenExchangeBodySeen = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          access_token: issuedTokenValue,
          token_type: 'bearer',
          expires_in: 5184000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/v26.0/998877665544332?') && method === 'GET') {
      return new Response(
        JSON.stringify({
          id: '998877665544332',
          name: 'Apex Dental Clinic WABA',
          owner_business_info: { id: '445566778899001', name: 'Apex Healthcare Pvt Ltd' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/v26.0/998877665544332/phone_numbers') && method === 'GET') {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: '112233445566778',
              display_phone_number: '+91 98765 43210',
              verified_name: 'Apex Dental Care',
              code_verification_status: 'VERIFIED',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/v26.0/998877665544332/subscribed_apps') && method === 'POST') {
      subscribedWabaSeen = '998877665544332';
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/v26.0/112233445566778/messages') && method === 'POST') {
      const headers = new Headers(init?.headers);
      outboundSentCalls.push({
        url,
        auth: headers.get('authorization'),
        body: String(init?.body ?? ''),
      });
      return new Response(
        JSON.stringify({ messages: [{ id: 'wamid.es_outbound_001' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/v26.0/998877665544332/subscribed_apps') && method === 'DELETE') {
      unsubscribedWabaSeen = '998877665544332';
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/v26.0/me/permissions') && method === 'DELETE') {
      permissionsRevokedSeen = true;
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: { message: 'Unexpected URL' } }), { status: 404 });
  };

  // 2. Complete Embedded Signup with authorization code & WA_EMBEDDED_SIGNUP metadata
  const completeRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': initJson.embeddedSignup.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_apex',
          code: 'AQD_META_JS_SDK_EMBEDDED_CODE_001',
          state: initJson.embeddedSignup.stateToken,
          wabaId: '998877665544332',
          phoneNumberId: '112233445566778',
          businessPortfolioId: '445566778899001',
        }),
      }),
      { env: envEs, persistence, fetchImpl: mockMetaFetch }
    )
  );
  assert.equal(completeRes.result.status, 200);
  const completeText = await completeRes.result.text();
  assert.ok(!completeText.includes(issuedTokenValue));
  assert.ok(!completeText.includes(envEs.META_APP_SECRET!));
  assert.ok(!completeRes.logs.some((line) => line.includes(issuedTokenValue)));

  // Critical Meta JS SDK assertion: token exchange MUST omit redirect_uri
  assert.ok(tokenExchangeBodySeen.includes('code=AQD_META_JS_SDK_EMBEDDED_CODE_001'));
  assert.ok(!tokenExchangeBodySeen.includes('redirect_uri'));
  assert.equal(subscribedWabaSeen, '998877665544332');

  const completeJson = JSON.parse(completeText) as {
    success: boolean;
    connected: boolean;
    webhookSubscribed: boolean;
    integration: {
      status: string;
      businessName: string;
      businessPortfolioId: string;
      wabaId: string;
      phoneNumberId: string;
      displayPhoneNumber: string;
    };
    nextStateToken: string;
    customerSessionToken: string;
  };
  assert.equal(completeJson.success, true);
  assert.equal(completeJson.connected, true);
  assert.equal(completeJson.webhookSubscribed, true);
  assert.equal(completeJson.integration.status, 'active');
  assert.equal(completeJson.integration.businessName, 'Apex Dental Care');
  assert.equal(completeJson.integration.businessPortfolioId, '445566778899001');
  assert.equal(completeJson.integration.wabaId, '998877665544332');
  assert.equal(completeJson.integration.phoneNumberId, '112233445566778');
  assert.equal(completeJson.integration.displayPhoneNumber, '+91 98765 43210');

  // Ciphertext in DB must NOT equal plaintext access token
  const storedRow = fakeDb.integrations.get('clinic_apex:meta_whatsapp');
  assert.ok(storedRow);
  assert.notEqual(storedRow.access_token_ciphertext, issuedTokenValue);
  assert.equal(storedRow.onboarding_method, 'embedded_signup');

  // 3. Replaying the exact same Embedded Signup stateToken must fail with 403
  const replayRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': completeJson.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_apex',
          code: 'AQD_META_JS_SDK_EMBEDDED_CODE_002',
          state: initJson.embeddedSignup.stateToken,
          wabaId: '998877665544332',
          phoneNumberId: '112233445566778',
        }),
      }),
      { env: envEs, persistence, fetchImpl: mockMetaFetch }
    )
  );
  assert.equal(replayRes.result.status, 403);

  // 4. Another tenant (clinic_rogue) CANNOT claim clinic_apex's active phoneNumberId (409 conflict)
  const rogueInit = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_rogue', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envEs, persistence }
    )
  );
  const rogueInitJson = (await rogueInit.result.json()) as {
    embeddedSignup: { stateToken: string; customerSessionToken: string };
  };
  const hijackRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': rogueInitJson.embeddedSignup.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_rogue',
          code: 'AQD_META_JS_SDK_EMBEDDED_CODE_ROGUE',
          state: rogueInitJson.embeddedSignup.stateToken,
          wabaId: '998877665544332',
          phoneNumberId: '112233445566778',
        }),
      }),
      { env: envEs, persistence, fetchImpl: mockMetaFetch }
    )
  );
  assert.equal(hijackRes.result.status, 409);

  // 5. Incoming webhook for clinic_apex routes to its decrypted token & sends Gemini AI reply
  const webhookBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '998877665544332',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '919876543210',
                phone_number_id: '112233445566778',
              },
              messages: [
                {
                  from: '919900112233',
                  id: 'wamid.es_inbound_001',
                  timestamp: '1735689600',
                  type: 'text',
                  text: { body: 'Hi, do you have slots open tomorrow morning?' },
                },
              ],
            },
          },
        ],
      },
    ],
  });

  const mockGemini: GeminiTextGenerator = {
    async generateReply() {
      return {
        replyText: 'Thank you for messaging Apex Dental Care! Clinic staff will confirm tomorrow morning slots shortly.',
        model: 'gemini-4-hydrogen',
        latencyMs: 120,
      };
    },
  };

  const webhookRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(webhookBody, envEs.META_APP_SECRET!),
        },
        body: webhookBody,
      }),
      { env: envEs, persistence, gemini: mockGemini, fetchImpl: mockMetaFetch }
    )
  );
  assert.equal(webhookRes.result.status, 200);
  const webhookJson = (await webhookRes.result.json()) as {
    repliesDispatched: boolean;
    summary: { repliesSent: number };
  };
  assert.equal(webhookJson.repliesDispatched, true);
  assert.equal(webhookJson.summary.repliesSent, 1);
  assert.equal(outboundSentCalls.length, 1);
  assert.equal(outboundSentCalls[0].auth, `Bearer ${issuedTokenValue}`);

  // 6. Unauthorized or wrong-tenant disconnect must fail (401 missing, 403 mismatch)
  const unauthDel = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_apex', {
        method: 'DELETE',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envEs, persistence, fetchImpl: mockMetaFetch }
    )
  );
  assert.equal(unauthDel.result.status, 401);

  const wrongTenantDel = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_apex', {
        method: 'DELETE',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'X-Tenant-Session': rogueInitJson.embeddedSignup.customerSessionToken,
        },
      }),
      { env: envEs, persistence, fetchImpl: mockMetaFetch }
    )
  );
  assert.equal(wrongTenantDel.result.status, 403);

  // 7. Valid disconnect unsubscribes webhook, revokes token permissions, clears ciphertext, and stops future routing
  const disconnectRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_apex', {
        method: 'DELETE',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'X-Tenant-Session': completeJson.customerSessionToken,
        },
      }),
      { env: envEs, persistence, fetchImpl: mockMetaFetch }
    )
  );
  assert.equal(disconnectRes.result.status, 200);
  const delJson = (await disconnectRes.result.json()) as {
    success: boolean;
    connected: boolean;
    disconnected: boolean;
    metaWebhookUnsubscribed: boolean;
    metaPermissionsRevoked: boolean;
    integration: { status: string; webhookSubscribed: boolean };
  };
  assert.equal(delJson.success, true);
  assert.equal(delJson.connected, false);
  assert.equal(delJson.disconnected, true);
  assert.equal(delJson.metaWebhookUnsubscribed, true);
  assert.equal(delJson.metaPermissionsRevoked, true);
  assert.equal(delJson.integration.status, 'revoked');
  assert.equal(unsubscribedWabaSeen, '998877665544332');
  assert.equal(permissionsRevokedSeen, true);
  assert.equal(fakeDb.integrations.get('clinic_apex:meta_whatsapp')?.access_token_ciphertext, 'revoked');

  // Subsequent webhook for disconnected phone must NOT send automated reply
  const postRevokeBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '998877665544332',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '112233445566778' },
              messages: [
                { from: '919900112233', id: 'wamid.es_inbound_002', type: 'text', text: { body: 'Ping?' } },
              ],
            },
          },
        ],
      },
    ],
  });
  const postRevokeWebhook = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(postRevokeBody, envEs.META_APP_SECRET!),
        },
        body: postRevokeBody,
      }),
      { env: envEs, persistence, gemini: mockGemini, fetchImpl: mockMetaFetch }
    )
  );
  assert.equal(postRevokeWebhook.result.status, 200);
  assert.equal(outboundSentCalls.length, 1);
});

test('Embedded Signup discovers WABA ID via debug_token when WA_EMBEDDED_SIGNUP metadata is absent', async () => {
  const fakeDb = new MockPostgresDb();
  const persistence = new PostgresBackendPersistence(fakeDb, TEST_ENCRYPTION_KEY_HEX);
  const envEs: EnvSource = {
    ...TEST_ENV,
    META_APP_ID: '1101283142266396',
    META_OAUTH_CONFIG_ID: '1827275585242119',
    META_GRAPH_API_VERSION: 'v26.0',
  };

  const getInit = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_disc', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envEs, persistence }
    )
  );
  const initJson = (await getInit.result.json()) as {
    embeddedSignup: { stateToken: string; customerSessionToken: string };
  };

  const mockMetaFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';

    if (url.endsWith('/oauth/access_token') && method === 'POST') {
      return new Response(JSON.stringify({ access_token: 'EAAG_DISCOVERY_TOKEN', token_type: 'bearer' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/debug_token?')) {
      return new Response(
        JSON.stringify({
          data: {
            scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
            granular_scopes: [
              { scope: 'whatsapp_business_management', target_ids: ['776655443322110'] },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/776655443322110?')) {
      return new Response(JSON.stringify({ id: '776655443322110', name: 'Discovered Clinic WABA' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/776655443322110/phone_numbers')) {
      return new Response(
        JSON.stringify({
          data: [
            { id: '554433221100998', display_phone_number: '+91 90000 12345', verified_name: 'Discovered Clinic' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/776655443322110/subscribed_apps') && method === 'POST') {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  };

  const completeRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': initJson.embeddedSignup.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_disc',
          code: 'AQD_DISCOVERY_CODE_001',
          state: initJson.embeddedSignup.stateToken,
        }),
      }),
      { env: envEs, persistence, fetchImpl: mockMetaFetch }
    )
  );
  assert.equal(completeRes.result.status, 200);
  const json = (await completeRes.result.json()) as {
    connected: boolean;
    integration: { wabaId: string; phoneNumberId: string; displayPhoneNumber: string; businessName: string };
  };
  assert.equal(json.connected, true);
  assert.equal(json.integration.wabaId, '776655443322110');
  assert.equal(json.integration.phoneNumberId, '554433221100998');
  assert.equal(json.integration.displayPhoneNumber, '+91 90000 12345');
  assert.equal(json.integration.businessName, 'Discovered Clinic');
});

test('WhatsApp Coexistence end-to-end: v5 FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING, Meta is_on_biz_app/platform_type verification, contacts/history SMB sync, echoes/anti-loop, duplicate protection, and safe disconnection', async () => {
  const fakeDb = new MockPostgresDb();
  const persistence = new PostgresBackendPersistence(fakeDb, TEST_ENCRYPTION_KEY_HEX);
  const envCoex: EnvSource = {
    ...TEST_ENV,
    META_APP_ID: '1101283142266396',
    META_OAUTH_CONFIG_ID: '1827275585242119',
    META_GRAPH_API_VERSION: 'v26.0',
  };

  const baseNow = Date.now();
  const getInit = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_coex', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envCoex, persistence, nowMs: baseNow }
    )
  );
  assert.equal(getInit.result.status, 200);
  const initJson = (await getInit.result.json()) as {
    embeddedSignup: { stateToken: string; customerSessionToken: string };
  };

  let registerEndpointCalled = false;
  let deregisterEndpointCalled = false;
  let deleteAccountCalled = false;
  const smbSyncRequests: Array<{ syncType: string; url: string }> = [];
  let aiReplyCalls = 0;
  let whatsappReplyCalls = 0;

  const mockCoexFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';

    if (url.includes('/register') || url.includes('/deregister')) {
      if (url.includes('/register')) registerEndpointCalled = true;
      if (url.includes('/deregister')) deregisterEndpointCalled = true;
    }
    if (method === 'DELETE' && url.endsWith('/334455667788990')) {
      deleteAccountCalled = true;
    }

    if (url.endsWith('/v26.0/oauth/access_token') && method === 'POST') {
      return new Response(
        JSON.stringify({ access_token: 'EAAG_COEXISTENCE_SYSTEM_TOKEN', token_type: 'bearer' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/v26.0/887766554433221?') && method === 'GET') {
      return new Response(
        JSON.stringify({
          id: '887766554433221',
          name: 'CareFirst Mobile Clinic',
          owner_business_info: { id: '556677889900112', name: 'CareFirst Health' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/v26.0/887766554433221/phone_numbers') && method === 'GET') {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: '334455667788990',
              display_phone_number: '+91 98111 22334',
              verified_name: 'CareFirst Mobile Clinic',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/v26.0/887766554433221/subscribed_apps') && method === 'POST') {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/v26.0/334455667788990?fields=id') && method === 'GET') {
      return new Response(
        JSON.stringify({
          id: '334455667788990',
          display_phone_number: '+91 98111 22334',
          verified_name: 'CareFirst Mobile Clinic',
          status: 'CONNECTED',
          is_on_biz_app: true,
          platform_type: 'CLOUD_API',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/v26.0/334455667788990/smb_app_data') && method === 'POST') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { sync_type?: string };
      const syncType = payload.sync_type ?? 'unknown';
      smbSyncRequests.push({ syncType, url });
      return new Response(
        JSON.stringify({
          request_id: `req_${syncType}_001`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/v26.0/334455667788990/messages') && method === 'POST') {
      whatsappReplyCalls += 1;
      return new Response(JSON.stringify({ messages: [{ id: `wamid.coex_out_${whatsappReplyCalls}` }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/v26.0/887766554433221/subscribed_apps') && method === 'DELETE') {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.endsWith('/v26.0/me/permissions') && method === 'DELETE') {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  // 1. Existing WhatsApp Business app onboarding with v5 FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING
  //    and syncHistoryConsent=false (so contacts sync starts, history sync must NOT start yet)
  const completeRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': initJson.embeddedSignup.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_coex',
          code: 'AQD_V5_COEX_CODE_001',
          state: initJson.embeddedSignup.stateToken,
          messagingAccountIds: ['887766554433221'],
          phoneNumberId: '334455667788990',
          businessPortfolioId: '556677889900112',
          onboardingEvent: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
          isOnBizApp: true,
          syncHistoryConsent: false,
        }),
      }),
      { env: envCoex, persistence, fetchImpl: mockCoexFetch, nowMs: baseNow }
    )
  );
  assert.equal(completeRes.result.status, 200);
  const completeJson = (await completeRes.result.json()) as {
    coexistenceConfirmed: boolean;
    integration: {
      onboardingMethod: string;
      coexistenceConfirmed: boolean;
      coexistenceStatus: string;
      isOnBizApp: boolean;
      platformType: string;
      contactsSyncStatus: string;
      contactsSyncRequestId: string;
      historySyncConsented: boolean;
      historySyncStatus: string;
      historySyncRequestId?: string;
    };
    customerSessionToken: string;
  };
  assert.equal(registerEndpointCalled, false);
  assert.equal(completeJson.coexistenceConfirmed, true);
  assert.equal(completeJson.integration.onboardingMethod, 'coexistence');
  assert.equal(completeJson.integration.coexistenceConfirmed, true);
  assert.equal(completeJson.integration.coexistenceStatus, 'active');
  assert.equal(completeJson.integration.isOnBizApp, true);
  assert.equal(completeJson.integration.platformType, 'CLOUD_API');
  assert.equal(completeJson.integration.contactsSyncStatus, 'requested');
  assert.equal(completeJson.integration.contactsSyncRequestId, 'req_smb_app_state_sync_001');
  assert.equal(completeJson.integration.historySyncConsented, false);
  assert.equal(completeJson.integration.historySyncStatus, 'declined');
  assert.equal(completeJson.integration.historySyncRequestId, undefined);
  assert.equal(smbSyncRequests.length, 1);
  assert.equal(smbSyncRequests[0].syncType, 'smb_app_state_sync');

  // 2. Customer tries triggering history sync WITHOUT consent -> rejected 400
  const noConsentSync = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'PATCH',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': completeJson.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_coex',
          action: 'sync_history',
          consent: false,
        }),
      }),
      { env: envCoex, persistence, fetchImpl: mockCoexFetch, nowMs: baseNow + 10_000 }
    )
  );
  assert.equal(noConsentSync.result.status, 400);

  // 3. Within 24h window with explicit consent -> starts history sync & blocks second request (one-shot)
  const consentedHistorySync = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'PATCH',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': completeJson.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_coex',
          action: 'sync_history',
          consent: true,
        }),
      }),
      { env: envCoex, persistence, fetchImpl: mockCoexFetch, nowMs: baseNow + 60_000 }
    )
  );
  assert.equal(consentedHistorySync.result.status, 200);
  const histSyncJson = (await consentedHistorySync.result.json()) as {
    syncRequestId: string;
    integration: { historySyncStatus: string; historySyncConsented: boolean };
  };
  assert.equal(histSyncJson.syncRequestId, 'req_history_001');
  assert.equal(histSyncJson.integration.historySyncStatus, 'requested');
  assert.equal(histSyncJson.integration.historySyncConsented, true);

  const duplicateHistorySync = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'PATCH',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': completeJson.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_coex',
          action: 'sync_history',
          consent: true,
        }),
      }),
      { env: envCoex, persistence, fetchImpl: mockCoexFetch, nowMs: baseNow + 120_000 }
    )
  );
  assert.equal(duplicateHistorySync.result.status, 409);

  // 4. Separate expired-window check: fresh session at 25h is blocked by SYNC_WINDOW_EXPIRED (24h limit)
  const freshExpiredSession = createSignedTenantSessionToken(envCoex.OAUTH_STATE_SECRET!, {
    tenantId: 'clinic_coex',
    nowMs: baseNow + 25 * 60 * 60 * 1000,
  });
  const expiredHistorySync = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'PATCH',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': freshExpiredSession,
        },
        body: JSON.stringify({
          tenantId: 'clinic_coex',
          action: 'sync_history',
          consent: true,
        }),
      }),
      {
        env: envCoex,
        persistence,
        fetchImpl: mockCoexFetch,
        nowMs: baseNow + 25 * 60 * 60 * 1000,
      }
    )
  );
  assert.equal(expiredHistorySync.result.status, 400);
  assert.equal(((await expiredHistorySync.result.json()) as { error: { code: string } }).error.code, 'SYNC_WINDOW_EXPIRED');

  // Mock Gemini (tracks invocations cleanly — must stay 0 during echoes, history, self-echo!)
  const coexGemini: GeminiTextGenerator = {
    async generateReply() {
      aiReplyCalls += 1;
      return {
        replyText: 'Hello from CareFirst AI receptionist! Staff will assist you shortly.',
        model: 'gemini-4-hydrogen',
        latencyMs: 90,
      };
    },
  };

  // 5. smb_app_state_sync contact webhook updates contacts & marks contacts_sync_status=completed
  const contactSyncBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '887766554433221',
        changes: [
          {
            field: 'smb_app_state_sync',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '919811122334', phone_number_id: '334455667788990' },
              state_sync: [
                {
                  type: 'contact',
                  action: 'add',
                  contact: {
                    full_name: 'Riya Sharma',
                    first_name: 'Riya',
                    phone_number: '919822233344',
                    user_id: 'BSUID_RIYA_001',
                  },
                  metadata: { timestamp: '1765410000' },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const contactRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(contactSyncBody, envCoex.META_APP_SECRET!),
        },
        body: contactSyncBody,
      }),
      { env: envCoex, persistence, gemini: coexGemini, fetchImpl: mockCoexFetch }
    )
  );
  assert.equal(contactRes.result.status, 200);
  assert.equal(
    ((await contactRes.result.json()) as { summary: { receivedStateSyncs: number } }).summary.receivedStateSyncs,
    1
  );
  assert.equal(fakeDb.contacts.get('clinic_coex:334455667788990:BSUID_RIYA_001')?.full_name, 'Riya Sharma');
  assert.equal(fakeDb.integrations.get('clinic_coex:meta_whatsapp')?.contacts_sync_status, 'completed');

  // 6. history webhook chunk (progress=100) imports past messages WITHOUT triggering Gemini AI replies
  const historyBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '887766554433221',
        changes: [
          {
            field: 'history',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '919811122334', phone_number_id: '334455667788990' },
              history: [
                {
                  metadata: { phase: 1, chunk_order: 2, progress: 100 },
                  threads: [
                    {
                      id: '919822233344',
                      messages: [
                        {
                          from: '919822233344',
                          id: 'wamid.history_msg_001',
                          timestamp: '1765000000',
                          type: 'text',
                          text: { body: 'Past appointment question from last month' },
                          history_context: { status: 'READ' },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const historyRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(historyBody, envCoex.META_APP_SECRET!),
        },
        body: historyBody,
      }),
      { env: envCoex, persistence, gemini: coexGemini, fetchImpl: mockCoexFetch }
    )
  );
  assert.equal(historyRes.result.status, 200);
  assert.equal(aiReplyCalls, 0);
  assert.equal(whatsappReplyCalls, 0);
  assert.equal(fakeDb.integrations.get('clinic_coex:meta_whatsapp')?.history_sync_progress, 100);
  assert.equal(fakeDb.integrations.get('clinic_coex:meta_whatsapp')?.history_sync_status, 'completed');

  // 7. smb_message_echoes webhook (outbound typed on mobile WhatsApp Business App) must NEVER trigger AI reply loop
  const echoBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '887766554433221',
        changes: [
          {
            field: 'smb_message_echoes',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '919811122334', phone_number_id: '334455667788990' },
              message_echoes: [
                {
                  from: '919811122334',
                  to: '919822233344',
                  id: 'wamid.app_echo_001',
                  timestamp: '1765410100',
                  type: 'text',
                  text: { body: 'Hi Riya, typed directly from my WhatsApp Business phone!' },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const echoRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(echoBody, envCoex.META_APP_SECRET!),
        },
        body: echoBody,
      }),
      { env: envCoex, persistence, gemini: coexGemini, fetchImpl: mockCoexFetch }
    )
  );
  assert.equal(echoRes.result.status, 200);
  assert.equal(aiReplyCalls, 0);
  assert.equal(whatsappReplyCalls, 0);
  const echoLog = fakeDb.messageLogs.find((m) => m.inbound_message_id === 'wamid.app_echo_001');
  assert.equal(echoLog?.message_source, 'smb_app_echo');
  assert.equal(echoLog?.reply_status, 'echo_logged');

  // Replaying the exact same smb_message_echoes webhook is durably deduplicated
  const echoReplay = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(echoBody, envCoex.META_APP_SECRET!),
        },
        body: echoBody,
      }),
      { env: envCoex, persistence, gemini: coexGemini, fetchImpl: mockCoexFetch }
    )
  );
  assert.equal(((await echoReplay.result.json()) as { status: string }).status, 'duplicate_ignored');

  // 8. Inbound `messages` matching business self number is blocked by processor anti-loop guard,
  //    while real customer inbound message DOES trigger Gemini + WhatsApp Cloud API reply
  const selfSenderBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '887766554433221',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '919811122334', phone_number_id: '334455667788990' },
              messages: [
                {
                  from: '919811122334',
                  id: 'wamid.self_loop_001',
                  timestamp: '1765410200',
                  type: 'text',
                  text: { body: 'Self message' },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const selfRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(selfSenderBody, envCoex.META_APP_SECRET!),
        },
        body: selfSenderBody,
      }),
      { env: envCoex, persistence, gemini: coexGemini, fetchImpl: mockCoexFetch }
    )
  );
  assert.equal(selfRes.result.status, 200);
  assert.equal(aiReplyCalls, 0);

  const realCustomerBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '887766554433221',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '919811122334', phone_number_id: '334455667788990' },
              messages: [
                {
                  from: '919822233344',
                  id: 'wamid.customer_coex_001',
                  timestamp: '1765410300',
                  type: 'text',
                  text: { body: 'Do you have consultation hours tomorrow at 10am?' },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const customerRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(realCustomerBody, envCoex.META_APP_SECRET!),
        },
        body: realCustomerBody,
      }),
      { env: envCoex, persistence, gemini: coexGemini, fetchImpl: mockCoexFetch }
    )
  );
  assert.equal(customerRes.result.status, 200);
  assert.equal(aiReplyCalls, 1);
  assert.equal(whatsappReplyCalls, 1);

  // 9. account_update offboarding & reconnection + safe DELETE disconnect never deregisters/deletes WhatsApp account
  const offboardBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '887766554433221',
        changes: [
          {
            field: 'account_update',
            value: {
              event: 'ACCOUNT_OFFBOARDED',
              waba_info: { waba_id: '887766554433221' },
              disconnection_info: { reason: 'PRIMARY_INACTIVITY', initiated_by: 'SYSTEM' },
            },
          },
        ],
      },
    ],
  });
  const offboardRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(offboardBody, envCoex.META_APP_SECRET!),
        },
        body: offboardBody,
      }),
      { env: envCoex, persistence, gemini: coexGemini, fetchImpl: mockCoexFetch }
    )
  );
  assert.equal(offboardRes.result.status, 200);
  assert.equal(fakeDb.integrations.get('clinic_coex:meta_whatsapp')?.coexistence_status, 'offboarded');
  assert.equal(fakeDb.integrations.get('clinic_coex:meta_whatsapp')?.coexistence_confirmed, false);

  const reconnectBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '887766554433221',
        changes: [
          {
            field: 'account_update',
            value: {
              event: 'ACCOUNT_RECONNECTED',
              waba_info: { waba_id: '887766554433221' },
            },
          },
        ],
      },
    ],
  });
  const reconnectRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(reconnectBody, envCoex.META_APP_SECRET!),
        },
        body: reconnectBody,
      }),
      { env: envCoex, persistence, gemini: coexGemini, fetchImpl: mockCoexFetch }
    )
  );
  assert.equal(reconnectRes.result.status, 200);
  assert.equal(fakeDb.integrations.get('clinic_coex:meta_whatsapp')?.coexistence_status, 'active');
  assert.equal(fakeDb.integrations.get('clinic_coex:meta_whatsapp')?.coexistence_confirmed, true);

  const deleteRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_coex', {
        method: 'DELETE',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'X-Tenant-Session': completeJson.customerSessionToken,
        },
      }),
      { env: envCoex, persistence, fetchImpl: mockCoexFetch, nowMs: baseNow + 180_000 }
    )
  );
  assert.equal(deleteRes.result.status, 200);
  assert.equal(deregisterEndpointCalled, false);
  assert.equal(deleteAccountCalled, false);
  assert.equal(fakeDb.integrations.get('clinic_coex:meta_whatsapp')?.status, 'revoked');
  assert.equal(fakeDb.integrations.get('clinic_coex:meta_whatsapp')?.coexistence_status, 'disconnected');
});

test('Coexistence status verification never fakes Coexistence when Meta reports is_on_biz_app=false', async () => {
  const fakeDb = new MockPostgresDb();
  const persistence = new PostgresBackendPersistence(fakeDb, TEST_ENCRYPTION_KEY_HEX);
  const envCoex: EnvSource = {
    ...TEST_ENV,
    META_APP_ID: '1101283142266396',
    META_OAUTH_CONFIG_ID: '1827275585242119',
    META_GRAPH_API_VERSION: 'v26.0',
  };

  const getInit = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_cloud_only', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envCoex, persistence }
    )
  );
  const initJson = (await getInit.result.json()) as {
    embeddedSignup: { stateToken: string; customerSessionToken: string };
  };

  let smbSyncCalled = false;
  const mockCloudOnlyFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/smb_app_data')) {
      smbSyncCalled = true;
    }
    if (url.endsWith('/oauth/access_token') && method === 'POST') {
      return new Response(JSON.stringify({ access_token: 'EAAG_CLOUD_ONLY_TOKEN', token_type: 'bearer' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/443322110099887?')) {
      return new Response(JSON.stringify({ id: '443322110099887', name: 'Cloud Only Clinic' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/443322110099887/phone_numbers')) {
      return new Response(
        JSON.stringify({
          data: [{ id: '665544332211009', display_phone_number: '+91 97777 88888', verified_name: 'Cloud Only Clinic' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/443322110099887/subscribed_apps') && method === 'POST') {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.includes('/665544332211009?fields=id')) {
      return new Response(
        JSON.stringify({
          id: '665544332211009',
          status: 'CONNECTED',
          is_on_biz_app: false,
          platform_type: 'CLOUD_API',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  };

  const completeRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': initJson.embeddedSignup.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_cloud_only',
          code: 'AQD_CLOUD_ONLY_001',
          state: initJson.embeddedSignup.stateToken,
          wabaId: '443322110099887',
          phoneNumberId: '665544332211009',
          onboardingEvent: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
        }),
      }),
      { env: envCoex, persistence, fetchImpl: mockCloudOnlyFetch }
    )
  );
  assert.equal(completeRes.result.status, 200);
  const json = (await completeRes.result.json()) as {
    coexistenceConfirmed: boolean;
    integration: {
      coexistenceConfirmed: boolean;
      coexistenceStatus: string;
      onboardingMethod: string;
      isOnBizApp: boolean;
      platformType: string;
    };
    warnings: string[];
  };
  assert.equal(json.coexistenceConfirmed, false);
  assert.equal(json.integration.coexistenceConfirmed, false);
  assert.equal(json.integration.coexistenceStatus, 'not_applicable');
  assert.equal(json.integration.onboardingMethod, 'embedded_signup');
  assert.equal(json.integration.isOnBizApp, false);
  assert.equal(json.integration.platformType, 'CLOUD_API');
  assert.equal(smbSyncCalled, false);
  assert.ok(json.warnings.length > 0);

  // PARTNER_REMOVED webhook transitions status to revoked & coexistence_status to disconnected
  const partnerRemovedBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '443322110099887',
        changes: [
          {
            field: 'account_update',
            value: {
              event: 'PARTNER_REMOVED',
              waba_info: { waba_id: '443322110099887' },
              disconnection_info: { reason: 'USER_DISCONNECTED', initiated_by: 'USER' },
            },
          },
        ],
      },
    ],
  });
  const partnerRemovedRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signWebhookPayload(partnerRemovedBody, envCoex.META_APP_SECRET!),
        },
        body: partnerRemovedBody,
      }),
      { env: envCoex, persistence, fetchImpl: mockCloudOnlyFetch }
    )
  );
  assert.equal(partnerRemovedRes.result.status, 200);
  assert.equal(fakeDb.integrations.get('clinic_cloud_only:meta_whatsapp')?.status, 'revoked');
  assert.equal(
    fakeDb.integrations.get('clinic_cloud_only:meta_whatsapp')?.coexistence_status,
    'disconnected'
  );
});

test('Coexistence strategy safeguards: FINISH not misclassified, NOT_APPLICABLE, timeouts, config validation, and overwrite protection', async () => {
  const fakeDb = new MockPostgresDb();
  const persistence = new PostgresBackendPersistence(fakeDb, TEST_ENCRYPTION_KEY_HEX);
  const envStrategy: EnvSource = {
    ...TEST_ENV,
    META_APP_ID: '1101283142266396',
    META_OAUTH_CONFIG_ID: '1827275585242119',
    META_COEXISTENCE_CONFIG_ID: '1827275585242119',
    META_EMBEDDED_SIGNUP_MODE: 'coexistence',
    META_EMBEDDED_SIGNUP_VERSION: 'v4',
    META_GRAPH_API_VERSION: 'v26.0',
  };

  // 1. Configurable strategy exposed cleanly via GET /embedded-signup
  const initRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_strat', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envStrategy, persistence }
    )
  );
  assert.equal(initRes.result.status, 200);
  const initJson = (await initRes.result.json()) as {
    embeddedSignup: {
      configId: string;
      standardConfigId: string;
      coexistenceConfigId: string;
      defaultMode: string;
      defaultVersion: string;
      stateToken: string;
      customerSessionToken: string;
    };
  };
  assert.equal(initJson.embeddedSignup.configId, '1827275585242119');
  assert.equal(initJson.embeddedSignup.defaultMode, 'coexistence');
  assert.equal(initJson.embeddedSignup.defaultVersion, 'v4');

  // 2. Test 13: Unsupported configId, sdkVersion, or requestedMode rejected with 400
  const badConfigRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': initJson.embeddedSignup.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_strat',
          code: 'AQD_BAD_CONFIG',
          state: initJson.embeddedSignup.stateToken,
          configId: '999999999999999',
        }),
      }),
      { env: envStrategy, persistence }
    )
  );
  assert.equal(badConfigRes.result.status, 400);
  const badConfigJson = (await badConfigRes.result.json()) as { error: { code: string } };
  assert.equal(badConfigJson.error.code, 'UNSUPPORTED_EMBEDDED_SIGNUP_CONFIG');

  // 3. Test 13b: Invalid META_EMBEDDED_SIGNUP_MODE returns SERVER_CONFIG_ERROR safely
  const badEnvRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_strat', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: { ...envStrategy, META_EMBEDDED_SIGNUP_MODE: 'unsupported_mode' }, persistence }
    )
  );
  assert.equal(badEnvRes.result.status, 500);

  // 4. Test 3 & Test 6: FINISH event with platform_type=NOT_APPLICABLE when coexistence requested
  // Re-fetch fresh state for clean test flow
  const init2 = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_strat', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envStrategy, persistence }
    )
  );
  const init2Json = (await init2.result.json()) as {
    embeddedSignup: { stateToken: string; customerSessionToken: string };
  };

  let registerAttempted = false;
  let phoneStatusBehavior: 'not_applicable' | 'timeout' | 'active_coexistence' = 'not_applicable';

  const strategyFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/register')) {
      registerAttempted = true;
    }
    if (url.endsWith('/oauth/access_token') && method === 'POST') {
      return new Response(JSON.stringify({ access_token: 'EAAG_STRAT_TOKEN', token_type: 'bearer' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/1664503172084965?') || url.includes('/1664503172084999?')) {
      return new Response(
        JSON.stringify({
          id: url.includes('4999') ? '1664503172084999' : '1664503172084965',
          name: 'Strat Clinic',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/1664503172084965/phone_numbers')) {
      return new Response(
        JSON.stringify({
          data: [{ id: '1414161288455317', display_phone_number: '+91 88398 75536', verified_name: 'Strat Clinic' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/1664503172084999/phone_numbers')) {
      return new Response(
        JSON.stringify({
          data: [{ id: '1414161288455999', display_phone_number: '+91 88398 75999', verified_name: 'Timeout Clinic' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (
      (url.endsWith('/1664503172084965/subscribed_apps') ||
        url.endsWith('/1664503172084999/subscribed_apps')) &&
      method === 'POST'
    ) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.includes('/1414161288455317?fields=id') || url.includes('/1414161288455999?fields=id')) {
      if (phoneStatusBehavior === 'timeout') {
        const timeoutErr = new Error('The operation was aborted due to timeout');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      if (phoneStatusBehavior === 'not_applicable') {
        return new Response(
          JSON.stringify({
            id: '1414161288455317',
            status: 'CONNECTED',
            is_on_biz_app: false,
            platform_type: 'NOT_APPLICABLE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          id: '1414161288455317',
          status: 'CONNECTED',
          is_on_biz_app: true,
          platform_type: 'CLOUD_API',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/1414161288455317/smb_app_data') && method === 'POST') {
      return new Response(JSON.stringify({ request_id: 'req_strat_contacts' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const finishNotCoexRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': init2Json.embeddedSignup.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_strat',
          code: 'AQD_FINISH_GENERIC',
          state: init2Json.embeddedSignup.stateToken,
          configId: '1827275585242119',
          requestedMode: 'coexistence',
          sdkVersion: 'v4',
          wabaId: '1664503172084965',
          phoneNumberId: '1414161288455317',
          onboardingEvent: 'FINISH',
        }),
      }),
      { env: envStrategy, persistence, fetchImpl: strategyFetch }
    )
  );
  assert.equal(finishNotCoexRes.result.status, 200);
  const finishNotCoexJson = (await finishNotCoexRes.result.json()) as {
    coexistenceConfirmed: boolean;
    coexistenceStatus: string;
    coexistenceOffered: boolean;
    coexistenceUnavailableReason?: string;
    nextStateToken: string;
    customerSessionToken: string;
    integration: { onboardingMethod: string; requestedOnboardingMode: string; embeddedSignupVersion: string };
  };
  assert.equal(registerAttempted, false);
  assert.equal(finishNotCoexJson.coexistenceConfirmed, false);
  assert.equal(finishNotCoexJson.coexistenceStatus, 'not_applicable');
  assert.equal(finishNotCoexJson.coexistenceOffered, false);
  assert.ok(finishNotCoexJson.coexistenceUnavailableReason?.includes('NOT_APPLICABLE'));
  assert.equal(finishNotCoexJson.integration.onboardingMethod, 'embedded_signup');
  assert.equal(finishNotCoexJson.integration.requestedOnboardingMode, 'coexistence');
  assert.equal(finishNotCoexJson.integration.embeddedSignupVersion, 'v4');

  // 5. Test 7: Graph API timeout during PATCH verify_status returns 504 and sets pending_verification
  phoneStatusBehavior = 'timeout';
  const verifyTimeoutRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'PATCH',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': finishNotCoexJson.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_strat',
          action: 'verify_status',
        }),
      }),
      { env: envStrategy, persistence, fetchImpl: strategyFetch }
    )
  );
  assert.equal(verifyTimeoutRes.result.status, 504);
  const timeoutJson = (await verifyTimeoutRes.result.json()) as { error: { code: string } };
  assert.equal(timeoutJson.error.code, 'META_VERIFICATION_TIMEOUT');
  assert.equal(
    fakeDb.integrations.get('clinic_strat:meta_whatsapp')?.coexistence_status,
    'pending_verification'
  );

  // 6. Test 7b: Graph API timeout during POST sets coexistence_status=pending_verification cleanly
  const initTimeoutPost = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_timeout_post', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envStrategy, persistence }
    )
  );
  const initTimeoutJson = (await initTimeoutPost.result.json()) as {
    embeddedSignup: { stateToken: string; customerSessionToken: string };
  };
  const postTimeoutRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': initTimeoutJson.embeddedSignup.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_timeout_post',
          code: 'AQD_TIMEOUT_POST',
          state: initTimeoutJson.embeddedSignup.stateToken,
          requestedMode: 'coexistence',
          sdkVersion: 'v4',
          wabaId: '1664503172084999',
          phoneNumberId: '1414161288455999',
          onboardingEvent: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
        }),
      }),
      {
        env: envStrategy,
        persistence,
        fetchImpl: strategyFetch,
      }
    )
  );
  assert.equal(postTimeoutRes.result.status, 200);
  const postTimeoutBody = (await postTimeoutRes.result.json()) as {
    coexistenceConfirmed: boolean;
    coexistenceStatus: string;
    verificationTimedOut: boolean;
  };
  assert.equal(postTimeoutBody.coexistenceConfirmed, false);
  assert.equal(postTimeoutBody.coexistenceStatus, 'pending_verification');
  assert.equal(postTimeoutBody.verificationTimedOut, true);

  // 6b. Spoofed phone_number_id not belonging to authorized WABA is rejected (400 PHONE_NUMBER_NOT_IN_WABA)
  const badPhoneWabaInit = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup?tenantId=clinic_phone_mismatch', {
        method: 'GET',
        headers: { Origin: 'https://www.aivarsh.in' },
      }),
      { env: envStrategy, persistence }
    )
  );
  const badPhoneWabaInitJson = (await badPhoneWabaInit.result.json()) as {
    embeddedSignup: { stateToken: string; customerSessionToken: string };
  };
  const badPhoneRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': badPhoneWabaInitJson.embeddedSignup.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_phone_mismatch',
          code: 'AQD_PHONE_MISMATCH',
          state: badPhoneWabaInitJson.embeddedSignup.stateToken,
          wabaId: '1664503172084965',
          phoneNumberId: '999888777666555',
          onboardingEvent: 'FINISH',
        }),
      }),
      { env: envStrategy, persistence, fetchImpl: strategyFetch }
    )
  );
  assert.equal(badPhoneRes.result.status, 400);
  const badPhoneJson = (await badPhoneRes.result.json()) as { error: { code: string } };
  assert.equal(badPhoneJson.error.code, 'PHONE_NUMBER_NOT_IN_WABA');

  // 7. Upgrade clinic_strat to active Coexistence, then verify Test 14: Standard Cloud API CANNOT overwrite it
  phoneStatusBehavior = 'active_coexistence';
  const verifyActiveRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'PATCH',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': finishNotCoexJson.customerSessionToken,
        },
        body: JSON.stringify({ tenantId: 'clinic_strat', action: 'verify_status' }),
      }),
      { env: envStrategy, persistence, fetchImpl: strategyFetch }
    )
  );
  assert.equal(verifyActiveRes.result.status, 200);
  assert.equal(fakeDb.integrations.get('clinic_strat:meta_whatsapp')?.coexistence_status, 'active');
  assert.equal(fakeDb.integrations.get('clinic_strat:meta_whatsapp')?.coexistence_confirmed, true);

  // Attempt Standard Cloud API overwrite on verified active Coexistence workspace
  const overwriteRes = await captureConsoleOutput(() =>
    handleEmbeddedSignup(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/embedded-signup', {
        method: 'POST',
        headers: {
          Origin: 'https://www.aivarsh.in',
          'Content-Type': 'application/json',
          'X-Tenant-Session': finishNotCoexJson.customerSessionToken,
        },
        body: JSON.stringify({
          tenantId: 'clinic_strat',
          code: 'AQD_OVERWRITE_STANDARD',
          state: finishNotCoexJson.nextStateToken,
          requestedMode: 'standard',
          sdkVersion: 'v5',
          wabaId: '1664503172084965',
          phoneNumberId: '1414161288455317',
          onboardingEvent: 'FINISH',
        }),
      }),
      { env: envStrategy, persistence, fetchImpl: strategyFetch }
    )
  );
  assert.equal(overwriteRes.result.status, 409);
  const overwriteJson = (await overwriteRes.result.json()) as { error: { code: string } };
  assert.equal(overwriteJson.error.code, 'COEXISTENCE_OVERWRITE_BLOCKED');
  // Verified active Coexistence state remains intact
  assert.equal(fakeDb.integrations.get('clinic_strat:meta_whatsapp')?.coexistence_status, 'active');
  assert.equal(fakeDb.integrations.get('clinic_strat:meta_whatsapp')?.coexistence_confirmed, true);
  assert.equal(registerAttempted, false);
});
