import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { handleHealth } from '../api/health.js';
import { handleOAuthCallback } from '../api/v1/whatsapp-ai/oauth/callback.js';
import { handleOAuthStart } from '../api/v1/whatsapp-ai/oauth/start.js';
import { handleWebhook } from '../api/v1/whatsapp-ai/webhook.js';
import type { EnvSource } from '../lib/config.js';
import { createSignedOAuthState } from '../lib/security.js';
import {
  InMemoryIdempotencyStore,
  type OAuthTokenRecord,
  type TokenPersistenceAdapter,
} from '../lib/storage.js';

const TEST_ENV: EnvSource = {
  NODE_ENV: 'test',
  FRONTEND_URL: 'https://www.aivarsh.in',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  META_APP_ID: '123456789012345',
  META_APP_SECRET: 'test_app_secret_placeholder_value_only',
  META_REDIRECT_URI: 'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback',
  META_WEBHOOK_VERIFY_TOKEN: 'test_webhook_verify_token_placeholder',
  META_GRAPH_API_VERSION: 'v21.0',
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

test('GET /api/health returns healthy status, security headers, and strict CORS allowlist', async () => {
  const allowedReq = new Request('https://api.aivarsh.in/api/health', {
    method: 'GET',
    headers: { Origin: 'https://www.aivarsh.in' },
  });

  const { result: res } = await captureConsoleOutput(async () => handleHealth(allowedReq, TEST_ENV));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://www.aivarsh.in');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const body = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(body, {
    success: true,
    service: 'AI VARSH API',
    status: 'healthy',
  });

  const unapprovedReq = new Request('https://api.aivarsh.in/api/health', {
    method: 'GET',
    headers: { Origin: 'https://untrusted.example.com' },
  });
  const unapprovedRes = await captureConsoleOutput(async () => handleHealth(unapprovedReq, TEST_ENV));
  assert.equal(unapprovedRes.result.status, 200);
  assert.equal(unapprovedRes.result.headers.get('access-control-allow-origin'), null);
});

test('GET /api/v1/whatsapp-ai/oauth/start generates signed state, sets CSRF cookie, and redirects to Meta', async () => {
  const startReq = new Request(
    'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start?tenantId=clinic_raipur_01',
    { method: 'GET' }
  );

  const { result: startRes, logs } = await captureConsoleOutput(async () =>
    handleOAuthStart(startReq, { env: TEST_ENV })
  );

  assert.equal(startRes.status, 302);
  const location = startRes.headers.get('location');
  assert.ok(location, 'Expected Location redirect header');

  const parsedLoc = new URL(location);
  assert.equal(parsedLoc.origin, 'https://www.facebook.com');
  assert.equal(parsedLoc.pathname, '/v21.0/dialog/oauth');
  assert.equal(parsedLoc.searchParams.get('client_id'), TEST_ENV.META_APP_ID);
  assert.equal(parsedLoc.searchParams.get('redirect_uri'), TEST_ENV.META_REDIRECT_URI);
  assert.equal(parsedLoc.searchParams.get('response_type'), 'code');
  assert.equal(
    parsedLoc.searchParams.get('scope'),
    'whatsapp_business_management,whatsapp_business_messaging'
  );

  const stateParam = parsedLoc.searchParams.get('state');
  assert.ok(stateParam && stateParam.startsWith('v1.'), 'Expected signed v1 state token');

  const setCookie = startRes.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /aivarsh_oauth_state=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Secure/);
  assert.equal(logs.join('\n').includes(TEST_ENV.META_APP_SECRET!), false);

  // Invalid tenantId should return 400
  const invalidTenantReq = new Request(
    'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start?tenantId=invalid!tenant$id',
    { method: 'GET' }
  );
  const badTenantRes = await captureConsoleOutput(async () =>
    handleOAuthStart(invalidTenantReq, { env: TEST_ENV })
  );
  assert.equal(badTenantRes.result.status, 400);
});

test('End-to-end OAuth flow (/oauth/start -> /oauth/callback) validates state, blocks replay, and never leaks token', async () => {
  const startRes = await captureConsoleOutput(async () =>
    handleOAuthStart(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start?tenantId=clinic_demo', {
        method: 'GET',
      }),
      { env: TEST_ENV }
    )
  );
  const redirectLoc = new URL(startRes.result.headers.get('location')!);
  const validState = redirectLoc.searchParams.get('state')!;
  const cookiePair = (startRes.result.headers.get('set-cookie') ?? '').split(';')[0];

  const fakeAccessToken = 'EAAG_MOCK_TOKEN_NEVER_EXPOSE_IN_LOGS_OR_BODY_999';
  const stateStore = new InMemoryIdempotencyStore();
  const capturedPersistence: OAuthTokenRecord[] = [];
  let fetchCalled = false;

  const mockTokenStore: TokenPersistenceAdapter = {
    async saveIntegrationToken(record) {
      capturedPersistence.push(record);
      return {
        persisted: true,
        storageMode: 'database',
        integrationId: 'int_mock_01',
        message: 'Stored in mocked DB',
      };
    },
  };

  const mockFetch = async (input: string | URL, init?: RequestInit) => {
    fetchCalled = true;
    assert.equal(String(input), 'https://graph.facebook.com/v21.0/oauth/access_token');
    assert.equal(init?.method, 'POST');
    return new Response(
      JSON.stringify({
        access_token: fakeAccessToken,
        token_type: 'bearer',
        expires_in: 5183944,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const req = new Request(
    `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=mock_auth_code_123&state=${encodeURIComponent(validState)}`,
    {
      method: 'GET',
      headers: {
        Cookie: `_ga=GA1.2.12345; ${cookiePair}`,
      },
    }
  );

  const { result: res, logs } = await captureConsoleOutput(() =>
    handleOAuthCallback(req, {
      env: TEST_ENV,
      fetchImpl: mockFetch,
      tokenStore: mockTokenStore,
      stateStore,
    })
  );

  assert.equal(fetchCalled, true);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie') ?? '', /Max-Age=0/);

  const textBody = await res.text();
  assert.equal(textBody.includes(fakeAccessToken), false);
  assert.equal(logs.join('\n').includes(fakeAccessToken), false);
  assert.equal(logs.join('\n').includes('mock_auth_code_123'), false);

  const jsonBody = JSON.parse(textBody) as Record<string, unknown>;
  assert.equal(jsonBody.success, true);
  assert.equal(jsonBody.integrationComplete, false);
  assert.equal(capturedPersistence.length, 1);
  assert.equal(capturedPersistence[0].accessToken, fakeAccessToken);
  assert.equal(capturedPersistence[0].tenantId, 'clinic_demo');

  // Replaying the exact same single-use state nonce must fail with 403
  const replayRes = await captureConsoleOutput(() =>
    handleOAuthCallback(req, { env: TEST_ENV, fetchImpl: mockFetch, stateStore })
  );
  assert.equal(replayRes.result.status, 403);
});

test('OAuth callback rejects tampered, expired, or cookie-mismatched state while tolerating unrelated cookies', async () => {
  let fetchCalled = false;
  const mockFetch = async () => {
    fetchCalled = true;
    return new Response(
      JSON.stringify({ access_token: 'EAAG_TEMP_TEST', token_type: 'bearer' }),
      { status: 200 }
    );
  };

  const badStateReq = new Request(
    'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=mock_code&state=v1.tampered.sig',
    { method: 'GET' }
  );
  const { result: badRes } = await captureConsoleOutput(() =>
    handleOAuthCallback(badStateReq, { env: TEST_ENV, fetchImpl: mockFetch })
  );
  assert.equal(badRes.status, 403);
  assert.equal(fetchCalled, false);

  const expiredState = createSignedOAuthState(TEST_ENV.META_APP_SECRET!, {
    nowMs: Date.now() - 20 * 60 * 1000,
    ttlMs: 60 * 1000,
  });
  const expiredReq = new Request(
    `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=mock_code&state=${encodeURIComponent(expiredState)}`,
    { method: 'GET' }
  );
  const { result: expRes } = await captureConsoleOutput(() =>
    handleOAuthCallback(expiredReq, { env: TEST_ENV, fetchImpl: mockFetch })
  );
  assert.equal(expRes.status, 403);
  assert.equal(fetchCalled, false);

  // Mismatched CSRF cookie must fail with 403
  const stateA = createSignedOAuthState(TEST_ENV.META_APP_SECRET!);
  const stateB = createSignedOAuthState(TEST_ENV.META_APP_SECRET!);
  const mismatchReq = new Request(
    `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=mock_code&state=${encodeURIComponent(stateA)}`,
    {
      method: 'GET',
      headers: { Cookie: `aivarsh_oauth_state=${encodeURIComponent(stateB)}` },
    }
  );
  const { result: mismatchRes } = await captureConsoleOutput(() =>
    handleOAuthCallback(mismatchReq, { env: TEST_ENV, fetchImpl: mockFetch })
  );
  assert.equal(mismatchRes.status, 403);
  assert.equal(fetchCalled, false);

  // Unrelated domain cookies + malformed % cookie value without aivarsh_oauth_state must not break valid signed state
  const stateC = createSignedOAuthState(TEST_ENV.META_APP_SECRET!);
  const unrelatedCookieReq = new Request(
    `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=mock_code&state=${encodeURIComponent(stateC)}`,
    {
      method: 'GET',
      headers: { Cookie: '_ga=GA1.2.999; malformed=%E0%A4%A' },
    }
  );
  const { result: okRes } = await captureConsoleOutput(() =>
    handleOAuthCallback(unrelatedCookieReq, {
      env: TEST_ENV,
      fetchImpl: mockFetch,
      stateStore: new InMemoryIdempotencyStore(),
    })
  );
  assert.equal(okRes.status, 200);
  assert.equal(fetchCalled, true);
});

test('OAuth callback handles user access denial and upstream exchange failures safely', async () => {
  let fetchCalled = false;
  const mockFetch = async () => {
    fetchCalled = true;
    return new Response(
      JSON.stringify({ error: { message: 'Invalid code', type: 'OAuthException', code: 100 } }),
      { status: 400 }
    );
  };

  const deniedReq = new Request(
    'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?error=access_denied&error_reason=user_denied&error_description=Permissions+error',
    { method: 'GET' }
  );
  const { result: deniedRes } = await captureConsoleOutput(() =>
    handleOAuthCallback(deniedReq, { env: TEST_ENV, fetchImpl: mockFetch })
  );
  assert.equal(deniedRes.status, 403);
  const deniedBody = (await deniedRes.json()) as { error: { code: string } };
  assert.equal(deniedBody.error.code, 'OAUTH_ACCESS_DENIED');
  assert.equal(fetchCalled, false);

  const validState = createSignedOAuthState(TEST_ENV.META_APP_SECRET!);
  const failedExchangeReq = new Request(
    `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback?code=bad_code&state=${encodeURIComponent(validState)}`,
    { method: 'GET' }
  );
  const { result: failRes, logs } = await captureConsoleOutput(() =>
    handleOAuthCallback(failedExchangeReq, {
      env: TEST_ENV,
      fetchImpl: mockFetch,
      stateStore: new InMemoryIdempotencyStore(),
    })
  );
  assert.equal(failRes.status, 502);
  assert.equal(logs.join('\n').includes(TEST_ENV.META_APP_SECRET!), false);
});

test('GET /api/v1/whatsapp-ai/webhook verifies valid Meta hub.challenge as plain text', async () => {
  const challenge = '1158201444';
  const url = `https://api.aivarsh.in/api/v1/whatsapp-ai/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(TEST_ENV.META_WEBHOOK_VERIFY_TOKEN!)}&hub.challenge=${challenge}`;
  const req = new Request(url, { method: 'GET' });

  const { result: res } = await captureConsoleOutput(() => handleWebhook(req, { env: TEST_ENV }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(await res.text(), challenge);
});

test('GET /api/v1/whatsapp-ai/webhook returns 403 on wrong verify token and 400 on missing params', async () => {
  const badTokenUrl =
    'https://api.aivarsh.in/api/v1/whatsapp-ai/webhook?hub.mode=subscribe&hub.verify_token=wrong_token&hub.challenge=1234';
  const badRes = await captureConsoleOutput(() =>
    handleWebhook(new Request(badTokenUrl, { method: 'GET' }), { env: TEST_ENV })
  );
  assert.equal(badRes.result.status, 403);

  const missingUrl = 'https://api.aivarsh.in/api/v1/whatsapp-ai/webhook?hub.mode=subscribe';
  const missingRes = await captureConsoleOutput(() =>
    handleWebhook(new Request(missingUrl, { method: 'GET' }), { env: TEST_ENV })
  );
  assert.equal(missingRes.result.status, 400);
});

test('POST /api/v1/whatsapp-ai/webhook verifies raw UTF-8 HMAC bytes, rejects false processing claims, and avoids PII logs', async () => {
  const store = new InMemoryIdempotencyStore();
  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '100200300',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550001234', phone_number_id: '987654321' },
              contacts: [{ profile: { name: 'Jane Patient' }, wa_id: '919999988888' }],
              messages: [
                {
                  from: '919999988888',
                  id: 'wamid.HBgMOTE5OTk5OTg4ODg4FQIAERgSNjM5',
                  timestamp: '1700000000',
                  text: { body: 'Book appointment 🏥 Raipur clinic — नमस्ते' },
                  type: 'text',
                },
              ],
              statuses: [
                {
                  id: 'wamid.STATUS_001',
                  status: 'delivered',
                  timestamp: '1700000010',
                  recipient_id: '919999988888',
                },
              ],
            },
          },
          {
            field: 'message_template_status_update',
            value: { event: 'APPROVED', message_template_name: 'clinic_reminder' },
          },
        ],
      },
    ],
  };

  const rawBody = JSON.stringify(payload);
  const sig = signWebhookPayload(rawBody, TEST_ENV.META_APP_SECRET!);

  const req = new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': sig,
    },
    body: rawBody,
  });

  const { result: res, logs } = await captureConsoleOutput(() =>
    handleWebhook(req, { env: TEST_ENV, idempotencyStore: store })
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    success: boolean;
    status: string;
    messagesProcessed: boolean;
    repliesDispatched: boolean;
    processingState: string;
    summary: Record<string, number | string>;
  };

  assert.equal(body.success, true);
  assert.equal(body.status, 'received');
  assert.equal(body.messagesProcessed, false);
  assert.equal(body.repliesDispatched, false);
  assert.equal(body.processingState, 'verified_and_acknowledged_only');
  assert.equal(body.summary.receivedMessages, 1);
  assert.equal(body.summary.receivedStatuses, 1);
  assert.equal(body.summary.receivedUnsupported, 1);
  assert.equal(body.summary.duplicateEvents, 0);

  // Verify personal patient details never appear in logs
  const logText = logs.join('\n');
  assert.equal(logText.includes('919999988888'), false);
  assert.equal(logText.includes('Jane Patient'), false);
  assert.equal(logText.includes('Raipur clinic'), false);
});

test('POST /api/v1/whatsapp-ai/webhook rejects missing/invalid HMAC signatures with 401', async () => {
  const rawBody = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
  const badSig = signWebhookPayload(rawBody, 'wrong_secret');

  const invalidRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': badSig,
        },
        body: rawBody,
      }),
      { env: TEST_ENV }
    )
  );
  assert.equal(invalidRes.result.status, 401);

  const missingRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      }),
      { env: TEST_ENV }
    )
  );
  assert.equal(missingRes.result.status, 401);
});

test('POST /api/v1/whatsapp-ai/webhook rejects invalid JSON (400) and oversized payloads (413)', async () => {
  const badJson = '{not valid json';
  const sig = signWebhookPayload(badJson, TEST_ENV.META_APP_SECRET!);

  const badJsonRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': sig,
        },
        body: badJson,
      }),
      { env: TEST_ENV }
    )
  );
  assert.equal(badJsonRes.result.status, 400);
  const parsedErr = (await badJsonRes.result.json()) as { error: { code: string } };
  assert.equal(parsedErr.error.code, 'INVALID_JSON_PAYLOAD');

  const bigBody = 'x'.repeat(512);
  const bigRes = await captureConsoleOutput(() =>
    handleWebhook(
      new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bigBody,
      }),
      { env: TEST_ENV, maxBodyBytes: 128 }
    )
  );
  assert.equal(bigRes.result.status, 413);
});

test('Unsupported HTTP methods return 405 Method Not Allowed across endpoints', async () => {
  const healthPost = await captureConsoleOutput(async () =>
    handleHealth(new Request('https://api.aivarsh.in/api/health', { method: 'POST' }), TEST_ENV)
  );
  assert.equal(healthPost.result.status, 405);
  assert.match(healthPost.result.headers.get('allow') ?? '', /GET/);

  const oauthStartPost = await captureConsoleOutput(async () =>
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
});

test('POST /api/v1/whatsapp-ai/webhook deduplicates duplicate events cleanly via IdempotencyStore', async () => {
  const store = new InMemoryIdempotencyStore();
  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '100200300',
        changes: [
          {
            field: 'messages',
            value: {
              messages: [
                {
                  id: 'wamid.DUPLICATE_CHECK_001',
                  timestamp: '1700000100',
                  type: 'text',
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const rawBody = JSON.stringify(payload);
  const sig = signWebhookPayload(rawBody, TEST_ENV.META_APP_SECRET!);

  const makeReq = () =>
    new Request('https://api.aivarsh.in/api/v1/whatsapp-ai/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': sig,
      },
      body: rawBody,
    });

  const first = await captureConsoleOutput(() =>
    handleWebhook(makeReq(), { env: TEST_ENV, idempotencyStore: store })
  );
  assert.equal(first.result.status, 200);
  const firstJson = (await first.result.json()) as {
    status: string;
    messagesProcessed: boolean;
    summary: { receivedMessages: number; duplicateEvents: number };
  };
  assert.equal(firstJson.status, 'received');
  assert.equal(firstJson.messagesProcessed, false);
  assert.equal(firstJson.summary.receivedMessages, 1);
  assert.equal(firstJson.summary.duplicateEvents, 0);

  const second = await captureConsoleOutput(() =>
    handleWebhook(makeReq(), { env: TEST_ENV, idempotencyStore: store })
  );
  assert.equal(second.result.status, 200);
  const secondJson = (await second.result.json()) as {
    status: string;
    messagesProcessed: boolean;
    summary: { receivedMessages: number; duplicateEvents: number };
  };
  assert.equal(secondJson.status, 'duplicate_ignored');
  assert.equal(secondJson.messagesProcessed, false);
  assert.equal(secondJson.summary.receivedMessages, 0);
  assert.equal(secondJson.summary.duplicateEvents, 1);
});
