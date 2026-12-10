import {
  ConfigError,
  getMetaOAuthConfig,
  type EnvSource,
  type MetaOAuthConfig,
} from '../../../lib/config.js';
import {
  applyRateLimit,
  errorResponse,
  initRequestContext,
  jsonResponse,
  methodNotAllowedResponse,
  type ResponseContext,
} from '../../../lib/http.js';
import {
  discoverWabaIdFromToken,
  exchangeOAuthCodeForToken,
  fetchWabaDetails,
  fetchWabaPhoneNumbers,
  MetaOAuthExchangeError,
  revokeMetaTokenPermissions,
  subscribeAppToWaba,
  unsubscribeAppFromWaba,
  type FetchLike,
} from '../../../lib/meta/whatsapp.js';
import { type RateLimitStore } from '../../../lib/rateLimit.js';
import {
  buildTenantSessionCookieHeader,
  createSignedOAuthState,
  createSignedTenantSessionToken,
  isValidMetaNumericId,
  isValidTenantId,
  parseCookieValue,
  PayloadTooLargeError,
  readRawBodyWithLimit,
  TENANT_SESSION_COOKIE_NAME,
  verifyOAuthState,
  verifySignedTenantSessionToken,
} from '../../../lib/security.js';
import {
  IntegrationOwnershipConflictError,
  PersistenceUnavailableError,
  resolvePostgresPersistence,
  type BackendPersistence,
} from '../../../lib/storage.js';

export interface EmbeddedSignupHandlerDeps {
  env?: EnvSource;
  fetchImpl?: FetchLike;
  persistence?: BackendPersistence;
  rateLimitStore?: RateLimitStore;
  nowMs?: number;
}

interface EmbeddedSignupPostBody {
  tenantId?: unknown;
  code?: unknown;
  state?: unknown;
  wabaId?: unknown;
  phoneNumberId?: unknown;
  businessPortfolioId?: unknown;
}

const DEFAULT_EMBEDDED_SIGNUP_CONFIG_ID = '1827275585242119';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_CODE_LENGTH = 2048;

function extractPresentedSessionToken(request: Request): string | null {
  const headerToken = request.headers.get('x-tenant-session')?.trim();
  if (headerToken) return headerToken;

  const authHeader = request.headers.get('authorization')?.trim();
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (match?.[1]) return match[1].trim();
  }

  return parseCookieValue(request.headers.get('cookie'), TENANT_SESSION_COOKIE_NAME);
}

function validateApprovedBrowserOrigin(ctx: ResponseContext): Response | null {
  const origin = ctx.request.headers.get('origin');
  if (origin && !ctx.config.allowedOrigins.has(origin)) {
    return errorResponse(
      ctx,
      403,
      'ORIGIN_NOT_ALLOWED',
      'Request origin is not authorized for AI VARSH WhatsApp integration.'
    );
  }
  return null;
}

async function issueSessionAndState(
  persistence: BackendPersistence,
  oauthConfig: MetaOAuthConfig,
  tenantId: string,
  nowMs: number
): Promise<{ stateToken: string; customerSessionToken: string }> {
  const stateToken = createSignedOAuthState(oauthConfig.oauthStateSecret, {
    tenantId,
    ttlMs: 15 * 60 * 1000,
    nowMs,
  });

  // Record state nonce if storage supports pre-registration (verifyOAuthState also prevents replay on POST)
  const parts = stateToken.split('.');
  if (parts[1] && persistence.recordIssuedState) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
        nonce?: string;
        exp?: number;
      };
      if (payload.nonce && payload.exp) {
        await persistence.recordIssuedState(payload.nonce, tenantId, payload.exp);
      }
    } catch {
      // Non-fatal: verifyOAuthState still enforces HMAC signature + single-use consumption on POST
    }
  }

  const customerSessionToken = createSignedTenantSessionToken(oauthConfig.oauthStateSecret, {
    tenantId,
    nowMs,
  });

  return { stateToken, customerSessionToken };
}

function resolvePersistenceOrError(
  ctx: ResponseContext,
  oauthConfig: MetaOAuthConfig,
  deps: EmbeddedSignupHandlerDeps
): { ok: true; persistence: BackendPersistence } | { ok: false; response: Response } {
  try {
    const persistence =
      deps.persistence ??
      resolvePostgresPersistence({
        databaseUrl: oauthConfig.databaseUrl,
        tokenEncryptionKey: oauthConfig.tokenEncryptionKey,
        requireDatabase: true,
        requireEncryptionKey: true,
      });
    return { ok: true, persistence };
  } catch (err) {
    const code = err instanceof PersistenceUnavailableError ? err.code : 'PERSISTENCE_UNAVAILABLE';
    return {
      ok: false,
      response: errorResponse(
        ctx,
        503,
        code,
        'Database storage or token encryption key is not configured.'
      ),
    };
  }
}

async function handleGetStatusAndInit(
  ctx: ResponseContext,
  oauthConfig: MetaOAuthConfig,
  persistence: BackendPersistence,
  deps: EmbeddedSignupHandlerDeps
): Promise<Response> {
  const url = new URL(ctx.request.url);
  const tenantId = url.searchParams.get('tenantId')?.trim() || 'default';
  if (!isValidTenantId(tenantId)) {
    return errorResponse(ctx, 400, 'INVALID_TENANT_ID', 'Invalid customer workspace identifier.');
  }

  const originError = validateApprovedBrowserOrigin(ctx);
  if (originError) return originError;

  const presentedSession = extractPresentedSessionToken(ctx.request);
  if (presentedSession) {
    const sessionCheck = verifySignedTenantSessionToken(presentedSession, oauthConfig.oauthStateSecret, {
      expectedTenantId: tenantId,
      nowMs: deps.nowMs,
    });
    if (!sessionCheck.valid && sessionCheck.reason === 'tenant_authorization_mismatch') {
      return errorResponse(
        ctx,
        403,
        'TENANT_AUTHORIZATION_MISMATCH',
        'Your session authorization does not grant access to this customer workspace.'
      );
    }
  }

  const nowMs = deps.nowMs ?? Date.now();
  const integration = persistence.getIntegrationSummary
    ? await persistence.getIntegrationSummary(tenantId)
    : null;
  const { stateToken, customerSessionToken } = await issueSessionAndState(
    persistence,
    oauthConfig,
    tenantId,
    nowMs
  );

  const isHttps = url.protocol === 'https:' || oauthConfig.isProduction;
  const cookieHeader = buildTenantSessionCookieHeader(customerSessionToken, { isHttps });

  return jsonResponse(
    ctx,
    200,
    {
      success: true,
      service: 'AI VARSH WhatsApp Embedded Signup',
      tenantId,
      connected: integration?.status === 'active',
      integration,
      embeddedSignup: {
        appId: oauthConfig.metaAppId,
        configId: oauthConfig.metaOAuthConfigId ?? DEFAULT_EMBEDDED_SIGNUP_CONFIG_ID,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        stateToken,
        customerSessionToken,
      },
      requestId: ctx.requestId,
    },
    { 'Set-Cookie': cookieHeader }
  );
}

async function handleCompleteEmbeddedSignup(
  ctx: ResponseContext,
  oauthConfig: MetaOAuthConfig,
  persistence: BackendPersistence,
  logger: { info: (e: string, m?: Record<string, unknown>) => void; warn: (e: string, m?: Record<string, unknown>) => void; error: (e: string, m?: Record<string, unknown>) => void },
  deps: EmbeddedSignupHandlerDeps
): Promise<Response> {
  const originError = validateApprovedBrowserOrigin(ctx);
  if (originError) return originError;

  let rawBuffer: Buffer;
  try {
    rawBuffer = await readRawBodyWithLimit(ctx.request, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return errorResponse(ctx, 413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds size limit.');
    }
    return errorResponse(ctx, 400, 'INVALID_BODY', 'Unable to read request body.');
  }

  let body: EmbeddedSignupPostBody;
  try {
    const parsed = JSON.parse(rawBuffer.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return errorResponse(ctx, 400, 'INVALID_JSON', 'Request body must be a JSON object.');
    }
    body = parsed as EmbeddedSignupPostBody;
  } catch {
    return errorResponse(ctx, 400, 'INVALID_JSON', 'Malformed JSON request body.');
  }

  const tenantId = typeof body.tenantId === 'string' && body.tenantId.trim() ? body.tenantId.trim() : 'default';
  if (!isValidTenantId(tenantId)) {
    return errorResponse(ctx, 400, 'INVALID_TENANT_ID', 'Invalid customer workspace identifier.');
  }

  // Enforce customer-level session authorization matching tenantId
  const presentedSession = extractPresentedSessionToken(ctx.request);
  const sessionCheck = verifySignedTenantSessionToken(presentedSession, oauthConfig.oauthStateSecret, {
    expectedTenantId: tenantId,
    nowMs: deps.nowMs,
  });
  if (!sessionCheck.valid) {
    const isMismatch = sessionCheck.reason === 'tenant_authorization_mismatch';
    logger.warn('embedded_signup_session_rejected', { tenantId, reason: sessionCheck.reason });
    return errorResponse(
      ctx,
      isMismatch ? 403 : 401,
      isMismatch ? 'TENANT_AUTHORIZATION_MISMATCH' : 'MISSING_CUSTOMER_AUTHORIZATION',
      isMismatch
        ? 'Session token is not authorized for the requested workspace.'
        : 'Customer session authorization is missing or expired. Reload onboarding and try again.'
    );
  }

  const state = typeof body.state === 'string' ? body.state.trim() : '';
  if (!state) {
    return errorResponse(ctx, 400, 'MISSING_OAUTH_STATE', 'Missing Embedded Signup anti-CSRF state.');
  }

  const stateResult = await verifyOAuthState(state, oauthConfig.oauthStateSecret, {
    nowMs: deps.nowMs,
    requireCookieBinding: false,
    stateStore: persistence,
  });
  if (!stateResult.valid || !stateResult.payload) {
    logger.warn('embedded_signup_state_rejected', { tenantId, reason: stateResult.reason });
    return errorResponse(
      ctx,
      403,
      'INVALID_OAUTH_STATE',
      'Embedded Signup session state is invalid, expired, or has already been used.'
    );
  }

  if (stateResult.payload.tenantId !== tenantId) {
    logger.warn('embedded_signup_state_tenant_mismatch', {
      tenantId,
      stateTenantId: stateResult.payload.tenantId,
    });
    return errorResponse(
      ctx,
      403,
      'TENANT_AUTHORIZATION_MISMATCH',
      'OAuth state does not belong to the specified customer workspace.'
    );
  }

  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!code || code.length > MAX_CODE_LENGTH) {
    return errorResponse(
      ctx,
      400,
      'MISSING_AUTHORIZATION_CODE',
      'Missing or invalid Meta Embedded Signup authorization code.'
    );
  }

  const rawWabaId = typeof body.wabaId === 'string' ? body.wabaId.trim() : undefined;
  const rawPhoneNumberId = typeof body.phoneNumberId === 'string' ? body.phoneNumberId.trim() : undefined;
  const rawBusinessPortfolioId =
    typeof body.businessPortfolioId === 'string' ? body.businessPortfolioId.trim() : undefined;

  if (
    (rawWabaId && !isValidMetaNumericId(rawWabaId)) ||
    (rawPhoneNumberId && !isValidMetaNumericId(rawPhoneNumberId)) ||
    (rawBusinessPortfolioId && !isValidMetaNumericId(rawBusinessPortfolioId))
  ) {
    return errorResponse(
      ctx,
      400,
      'INVALID_META_IDENTIFIER',
      'Supplied Meta WhatsApp Business or Portfolio ID has an invalid format.'
    );
  }

  // Exchange authorization code server-side WITHOUT redirect_uri (per Meta Embedded Signup JS SDK spec)
  let tokenResult;
  try {
    tokenResult = await exchangeOAuthCodeForToken({
      code,
      appId: oauthConfig.metaAppId,
      appSecret: oauthConfig.metaAppSecret,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
  } catch (err) {
    if (err instanceof MetaOAuthExchangeError) {
      logger.error('embedded_signup_token_exchange_failed', {
        tenantId,
        statusCode: err.statusCode,
        metaErrorType: err.metaErrorType,
      });
      return errorResponse(
        ctx,
        502,
        'OAUTH_TOKEN_EXCHANGE_FAILED',
        'Meta rejected the authorization code exchange. Please restart WhatsApp Embedded Signup.'
      );
    }
    logger.error('embedded_signup_unexpected_exchange_error', { tenantId, error: err });
    return errorResponse(ctx, 500, 'INTERNAL_ERROR', 'Unexpected error during Meta token exchange.');
  }

  // Discover WABA ID from token granular_scopes if browser WA_EMBEDDED_SIGNUP event was absent
  let resolvedWabaId = rawWabaId;
  let grantedScopes: string[] | undefined;
  if (!resolvedWabaId) {
    const discovered = await discoverWabaIdFromToken({
      appId: oauthConfig.metaAppId,
      appSecret: oauthConfig.metaAppSecret,
      accessToken: tokenResult.accessToken,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
    if (discovered.wabaId) {
      resolvedWabaId = discovered.wabaId;
    }
    if (discovered.scopes.length > 0) {
      grantedScopes = discovered.scopes;
    }
  }

  const warnings: string[] = [];
  let businessName: string | undefined;
  let businessPortfolioId = rawBusinessPortfolioId;
  let resolvedPhoneNumberId = rawPhoneNumberId;
  let displayPhoneNumber: string | undefined;
  let webhookSubscribed = false;

  if (resolvedWabaId) {
    const [wabaDetails, phoneDetails, subResult] = await Promise.all([
      fetchWabaDetails({
        wabaId: resolvedWabaId,
        accessToken: tokenResult.accessToken,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        fetchImpl: deps.fetchImpl,
      }),
      fetchWabaPhoneNumbers({
        wabaId: resolvedWabaId,
        preferredPhoneNumberId: rawPhoneNumberId,
        accessToken: tokenResult.accessToken,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        fetchImpl: deps.fetchImpl,
      }),
      subscribeAppToWaba({
        wabaId: resolvedWabaId,
        accessToken: tokenResult.accessToken,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        fetchImpl: deps.fetchImpl,
      }),
    ]);

    businessPortfolioId = businessPortfolioId ?? wabaDetails.businessPortfolioId;
    resolvedPhoneNumberId = phoneDetails.phoneNumberId ?? resolvedPhoneNumberId;
    displayPhoneNumber = phoneDetails.displayPhoneNumber;
    businessName =
      phoneDetails.verifiedName ?? wabaDetails.name ?? wabaDetails.businessPortfolioName;
    webhookSubscribed = subResult.subscribed;

    if (!subResult.subscribed) {
      logger.warn('embedded_signup_webhook_subscribe_incomplete', {
        tenantId,
        wabaId: resolvedWabaId,
      });
      warnings.push(
        'WhatsApp account connected, but Meta webhook subscription did not confirm automatically. Verify webhook subscription in Meta App Dashboard.'
      );
    }

    if (!resolvedPhoneNumberId) {
      warnings.push(
        'WhatsApp Business Account authorized, but no active phone_number_id was returned yet.'
      );
    }
  } else {
    warnings.push(
      'Authorization token saved, but no WhatsApp Business Account ID was returned by Meta for this session.'
    );
  }

  const nowMs = deps.nowMs ?? Date.now();
  let persistenceResult;
  try {
    persistenceResult = await persistence.saveIntegrationToken({
      provider: 'meta_whatsapp',
      tenantId,
      tokenType: tokenResult.tokenType,
      expiresInSeconds: tokenResult.expiresInSeconds,
      scopes: grantedScopes,
      businessPortfolioId,
      businessName,
      wabaId: resolvedWabaId,
      phoneNumberId: resolvedPhoneNumberId,
      displayPhoneNumber,
      webhookSubscribed,
      onboardingMethod: 'embedded_signup',
      receivedAt: new Date(nowMs).toISOString(),
      accessToken: tokenResult.accessToken,
    });
  } catch (err) {
    if (err instanceof IntegrationOwnershipConflictError) {
      logger.warn('embedded_signup_ownership_conflict', {
        tenantId,
        wabaId: resolvedWabaId,
        phoneNumberId: resolvedPhoneNumberId,
      });
      return errorResponse(ctx, 409, err.code, err.message);
    }
    logger.error('embedded_signup_persistence_failed', { tenantId, error: err });
    return errorResponse(
      ctx,
      503,
      'TOKEN_PERSISTENCE_FAILED',
      'Authorization succeeded with Meta, but encrypted database storage failed.'
    );
  }

  logger.info('embedded_signup_completed', {
    tenantId,
    integrationId: persistenceResult.integrationId,
    integrationStatus: persistenceResult.status,
    hasWabaId: Boolean(persistenceResult.wabaId),
    hasPhoneNumberId: Boolean(persistenceResult.phoneNumberId),
    webhookSubscribed: Boolean(persistenceResult.webhookSubscribed),
  });

  const { stateToken: nextStateToken, customerSessionToken } = await issueSessionAndState(
    persistence,
    oauthConfig,
    tenantId,
    nowMs
  );
  const url = new URL(ctx.request.url);
  const isHttps = url.protocol === 'https:' || oauthConfig.isProduction;

  return jsonResponse(
    ctx,
    200,
    {
      success: true,
      service: 'AI VARSH WhatsApp Embedded Signup',
      tenantId,
      connected: persistenceResult.status === 'active',
      webhookSubscribed: Boolean(persistenceResult.webhookSubscribed),
      integration: {
        integrationId: persistenceResult.integrationId,
        tenantId,
        status: persistenceResult.status,
        onboardingMethod: 'embedded_signup',
        businessName: persistenceResult.businessName,
        businessPortfolioId: persistenceResult.businessPortfolioId,
        wabaId: persistenceResult.wabaId,
        phoneNumberId: persistenceResult.phoneNumberId,
        displayPhoneNumber: persistenceResult.displayPhoneNumber,
        webhookSubscribed: Boolean(persistenceResult.webhookSubscribed),
        expiresAt: persistenceResult.expiresAt,
      },
      nextStateToken,
      customerSessionToken,
      warnings,
      requestId: ctx.requestId,
    },
    { 'Set-Cookie': buildTenantSessionCookieHeader(customerSessionToken, { isHttps }) }
  );
}

async function handleDisconnect(
  ctx: ResponseContext,
  oauthConfig: MetaOAuthConfig,
  persistence: BackendPersistence,
  logger: { info: (e: string, m?: Record<string, unknown>) => void; warn: (e: string, m?: Record<string, unknown>) => void },
  deps: EmbeddedSignupHandlerDeps
): Promise<Response> {
  const originError = validateApprovedBrowserOrigin(ctx);
  if (originError) return originError;

  const url = new URL(ctx.request.url);
  const tenantId = url.searchParams.get('tenantId')?.trim() || 'default';
  if (!isValidTenantId(tenantId)) {
    return errorResponse(ctx, 400, 'INVALID_TENANT_ID', 'Invalid customer workspace identifier.');
  }

  const presentedSession = extractPresentedSessionToken(ctx.request);
  const sessionCheck = verifySignedTenantSessionToken(presentedSession, oauthConfig.oauthStateSecret, {
    expectedTenantId: tenantId,
    nowMs: deps.nowMs,
  });
  if (!sessionCheck.valid) {
    const isMismatch = sessionCheck.reason === 'tenant_authorization_mismatch';
    logger.warn('embedded_signup_disconnect_unauthorized', {
      tenantId,
      reason: sessionCheck.reason,
    });
    return errorResponse(
      ctx,
      isMismatch ? 403 : 401,
      isMismatch ? 'TENANT_AUTHORIZATION_MISMATCH' : 'MISSING_CUSTOMER_AUTHORIZATION',
      isMismatch
        ? 'Your session authorization does not grant permission to disconnect this workspace.'
        : 'Customer session authorization is required to disconnect WhatsApp Business.'
    );
  }

  if (!persistence.getRevocableIntegrationContext || !persistence.markIntegrationRevoked) {
    return errorResponse(
      ctx,
      503,
      'PERSISTENCE_UNAVAILABLE',
      'Database revocation adapter is unavailable.'
    );
  }

  const revocable = await persistence.getRevocableIntegrationContext(tenantId);
  if (!revocable) {
    return errorResponse(
      ctx,
      404,
      'INTEGRATION_NOT_FOUND',
      'No WhatsApp Business integration exists for this workspace.'
    );
  }

  let metaWebhookUnsubscribed = false;
  let metaPermissionsRevoked = false;

  if (revocable.accessToken) {
    if (revocable.wabaId) {
      const unsub = await unsubscribeAppFromWaba({
        wabaId: revocable.wabaId,
        accessToken: revocable.accessToken,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        fetchImpl: deps.fetchImpl,
      });
      metaWebhookUnsubscribed = unsub.unsubscribed;
    }

    const revoked = await revokeMetaTokenPermissions({
      accessToken: revocable.accessToken,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
    metaPermissionsRevoked = revoked.revoked;
  }

  const updatedSummary = await persistence.markIntegrationRevoked(tenantId);
  const nowMs = deps.nowMs ?? Date.now();
  const { stateToken: nextStateToken, customerSessionToken } = await issueSessionAndState(
    persistence,
    oauthConfig,
    tenantId,
    nowMs
  );

  logger.info('embedded_signup_disconnected', {
    tenantId,
    integrationId: revocable.integrationId,
    metaWebhookUnsubscribed,
    metaPermissionsRevoked,
  });

  const isHttps = url.protocol === 'https:' || oauthConfig.isProduction;
  return jsonResponse(
    ctx,
    200,
    {
      success: true,
      service: 'AI VARSH WhatsApp Embedded Signup',
      tenantId,
      connected: false,
      disconnected: true,
      metaWebhookUnsubscribed,
      metaPermissionsRevoked,
      integration: updatedSummary,
      nextStateToken,
      customerSessionToken,
      requestId: ctx.requestId,
    },
    { 'Set-Cookie': buildTenantSessionCookieHeader(customerSessionToken, { isHttps }) }
  );
}

export async function handleEmbeddedSignup(
  request: Request,
  deps: EmbeddedSignupHandlerDeps = {}
): Promise<Response> {
  const env = deps.env ?? process.env;
  const init = initRequestContext(request, ['GET', 'POST', 'DELETE'], env);
  if (!init.ok) return init.response;
  if (init.preflight) return init.preflight;

  const { ctx, logger } = init;

  if (request.method !== 'GET' && request.method !== 'POST' && request.method !== 'DELETE') {
    return methodNotAllowedResponse(ctx);
  }

  const policy =
    request.method === 'GET'
      ? { keyPrefix: 'embedded_signup_status', limit: 60, windowMs: 60_000 }
      : request.method === 'POST'
      ? { keyPrefix: 'embedded_signup_complete', limit: 15, windowMs: 60_000 }
      : { keyPrefix: 'embedded_signup_disconnect', limit: 15, windowMs: 60_000 };

  const rateLimited = await applyRateLimit(ctx, policy, deps.rateLimitStore, deps.nowMs);
  if (rateLimited) return rateLimited;

  let oauthConfig: MetaOAuthConfig;
  try {
    oauthConfig = getMetaOAuthConfig(env);
  } catch (err) {
    const missingCount = err instanceof ConfigError ? err.missingKeys.length : 0;
    logger.error('embedded_signup_config_missing', { missingKeyCount: missingCount });
    return errorResponse(
      ctx,
      500,
      'SERVER_CONFIG_ERROR',
      'WhatsApp Embedded Signup service is not properly configured.'
    );
  }

  const persistenceRes = resolvePersistenceOrError(ctx, oauthConfig, deps);
  if (!persistenceRes.ok) {
    return persistenceRes.response;
  }

  if (request.method === 'GET') {
    return handleGetStatusAndInit(ctx, oauthConfig, persistenceRes.persistence, deps);
  }
  if (request.method === 'POST') {
    return handleCompleteEmbeddedSignup(ctx, oauthConfig, persistenceRes.persistence, logger, deps);
  }
  return handleDisconnect(ctx, oauthConfig, persistenceRes.persistence, logger, deps);
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleEmbeddedSignup(request);
  },
};
