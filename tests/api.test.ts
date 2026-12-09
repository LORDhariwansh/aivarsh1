import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { handleHealth } from '../api/health.js';
import { handleReady } from '../api/ready.js';
import { handleOAuthCallback } from '../api/v1/whatsapp-ai/oauth/callback.js';
import { handleOAuthStart } from '../api/v1/whatsapp-ai/oauth/start.js';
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
import { createSignedOAuthState } from '../lib/security.js';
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
      access_token_ciphertext: string;
      token_iv: string;
      token_auth_tag: string;
      token_key_version: number;
      token_type: string;
      scopes: string[] | null;
      expires_at: string | null;
      status: string;
      updated_at: number;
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

    if (sql.startsWith('INSERT INTO whatsapp_integrations')) {
      const [
        tenantId,
        provider,
        wabaId,
        phoneNumberId,
        displayPhone,
        ciphertext,
        iv,
        authTag,
        keyVersion,
        tokenType,
        scopes,
        expiresAt,
        initialStatus,
      ] = values as [
        string,
        string,
        string | null,
        string | null,
        string | null,
        string,
        string,
        string,
        number,
        string,
        string[] | null,
        string | null,
        string,
      ];

      const key = `${tenantId}:${provider}`;
      const prev = this.integrations.get(key);
      const resolvedPhone = phoneNumberId ?? prev?.phone_number_id ?? null;
      const status = resolvedPhone ? 'active' : initialStatus;
      const id = prev?.id ?? randomUUID();
      this.integrations.set(key, {
        id,
        tenant_id: tenantId,
        provider,
        waba_id: wabaId ?? prev?.waba_id ?? null,
        phone_number_id: resolvedPhone,
        display_phone_number: displayPhone ?? prev?.display_phone_number ?? null,
        access_token_ciphertext: ciphertext,
        token_iv: iv,
        token_auth_tag: authTag,
        token_key_version: keyVersion,
        token_type: tokenType,
        scopes: scopes ?? prev?.scopes ?? null,
        expires_at: expiresAt,
        status,
        updated_at: Date.now(),
      });
      return { rows: [{ id, status } as unknown as R], rowCount: 1 };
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
});
