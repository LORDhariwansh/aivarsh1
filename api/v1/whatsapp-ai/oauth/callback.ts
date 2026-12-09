import { ConfigError, getMetaOAuthConfig, type EnvSource } from '../../../../lib/config.js';
import {
  applyRateLimit,
  errorResponse,
  initRequestContext,
  jsonResponse,
  methodNotAllowedResponse,
  prefersJsonResponse,
  redirectResponse,
} from '../../../../lib/http.js';
import {
  exchangeOAuthCodeForToken,
  MetaOAuthExchangeError,
  type FetchLike,
} from '../../../../lib/meta/whatsapp.js';
import { type RateLimitStore } from '../../../../lib/rateLimit.js';
import {
  clearOAuthStateCookieHeader,
  OAUTH_STATE_COOKIE_NAME,
  parseCookieValue,
  verifyOAuthState,
} from '../../../../lib/security.js';
import {
  PersistenceUnavailableError,
  resolvePostgresPersistence,
  type BackendPersistence,
} from '../../../../lib/storage.js';

export interface OAuthCallbackDeps {
  env?: EnvSource;
  fetchImpl?: FetchLike;
  persistence?: BackendPersistence;
  rateLimitStore?: RateLimitStore;
  nowMs?: number;
}

const MAX_CODE_LENGTH = 2048;

function buildFrontendRedirectUrl(
  frontendOrigin: string,
  params: Record<string, string | undefined>
): string {
  const target = new URL('/whatsapp-connect', frontendOrigin);
  for (const [key, value] of Object.entries(params)) {
    if (value) {
      target.searchParams.set(key, value);
    }
  }
  return target.toString();
}

export async function handleOAuthCallback(
  request: Request,
  deps: OAuthCallbackDeps = {}
): Promise<Response> {
  const env = deps.env ?? process.env;
  const init = initRequestContext(request, ['GET'], env);
  if (!init.ok) return init.response;
  if (init.preflight) return init.preflight;

  const { ctx, logger } = init;
  const { requestId } = ctx;

  if (request.method !== 'GET') {
    return methodNotAllowedResponse(ctx);
  }

  const rateLimited = await applyRateLimit(
    ctx,
    { keyPrefix: 'oauth_callback', limit: 30, windowMs: 60_000 },
    deps.rateLimitStore,
    deps.nowMs
  );
  if (rateLimited) return rateLimited;

  let oauthConfig;
  try {
    oauthConfig = getMetaOAuthConfig(env);
  } catch (err) {
    const reason = err instanceof ConfigError ? err.missingKeys : [];
    logger.error('oauth_config_missing', { missingKeyCount: reason.length });
    return errorResponse(ctx, 500, 'SERVER_CONFIG_ERROR', 'OAuth service is not properly configured.');
  }

  const url = new URL(request.url);
  const isHttps = url.protocol === 'https:' || oauthConfig.isProduction;
  const clearCookieHeaders = { 'Set-Cookie': clearOAuthStateCookieHeader(isHttps) };

  let persistence: BackendPersistence;
  try {
    persistence =
      deps.persistence ??
      resolvePostgresPersistence({
        databaseUrl: oauthConfig.databaseUrl,
        tokenEncryptionKey: oauthConfig.tokenEncryptionKey,
        requireDatabase: true,
        requireEncryptionKey: true,
      });
  } catch (err) {
    const code = err instanceof PersistenceUnavailableError ? err.code : 'PERSISTENCE_UNAVAILABLE';
    logger.error('oauth_callback_persistence_unavailable', { errorCode: code });
    return errorResponse(
      ctx,
      503,
      code,
      'Persistent encrypted database storage is required before completing WhatsApp OAuth.',
      clearCookieHeaders
    );
  }

  // 1. Require a valid browser-bound aivarsh_oauth_state cookie unconditionally (prevents login-CSRF)
  const rawCookieState = parseCookieValue(
    request.headers.get('cookie'),
    OAUTH_STATE_COOKIE_NAME
  );
  if (!rawCookieState) {
    logger.warn('oauth_missing_state_cookie');
    return errorResponse(
      ctx,
      403,
      'OAUTH_STATE_COOKIE_MISSING',
      'Missing OAuth verification cookie. Restart authorization from the AI VARSH onboarding link.',
      clearCookieHeaders
    );
  }

  const state = url.searchParams.get('state')?.trim() ?? null;
  const stateResult = await verifyOAuthState(state, oauthConfig.oauthStateSecret, {
    nowMs: deps.nowMs,
    expectedCookieState: rawCookieState,
    requireCookieBinding: true,
    stateStore: persistence,
  });

  if (!stateResult.valid || !stateResult.payload) {
    logger.warn('oauth_invalid_state', { reason: stateResult.reason ?? 'unknown' });
    return errorResponse(
      ctx,
      403,
      'INVALID_OAUTH_STATE',
      'OAuth state verification failed. Please restart the authorization flow.',
      clearCookieHeaders
    );
  }

  const tenantId = stateResult.payload.tenantId;

  // 2. Handle OAuth denial / cancellation from Meta authorization dialog safely
  const oauthError = url.searchParams.get('error');
  const oauthErrorReason = url.searchParams.get('error_reason');
  if (oauthError) {
    const isDenied = oauthError === 'access_denied' || oauthErrorReason === 'user_denied';
    const mappedCode = isDenied ? 'OAUTH_ACCESS_DENIED' : 'OAUTH_PROVIDER_ERROR';

    logger.warn('oauth_authorization_denied_or_error', {
      tenantId,
      oauthError,
      oauthErrorReason: oauthErrorReason ?? undefined,
    });

    if (prefersJsonResponse(request)) {
      return errorResponse(
        ctx,
        isDenied ? 403 : 400,
        mappedCode,
        isDenied
          ? 'WhatsApp integration permissions were denied by the user.'
          : 'Meta authorization returned an error and did not complete.',
        clearCookieHeaders
      );
    }

    const deniedRedirect = buildFrontendRedirectUrl(oauthConfig.frontendUrl, {
      status: 'error',
      code: mappedCode,
      tenantId,
      requestId,
    });
    return redirectResponse(ctx, deniedRedirect, clearCookieHeaders);
  }

  // 3. Validate authorization code
  const code = url.searchParams.get('code')?.trim();
  if (!code || code.length > MAX_CODE_LENGTH) {
    logger.warn('oauth_missing_or_invalid_code', { tenantId });
    return errorResponse(
      ctx,
      400,
      'INVALID_AUTHORIZATION_CODE',
      'Missing or malformed OAuth authorization code.',
      clearCookieHeaders
    );
  }

  // 4. Exchange authorization code for access token strictly server-side
  let tokenResult;
  try {
    tokenResult = await exchangeOAuthCodeForToken({
      code,
      appId: oauthConfig.metaAppId,
      appSecret: oauthConfig.metaAppSecret,
      redirectUri: oauthConfig.metaRedirectUri,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
  } catch (err) {
    if (err instanceof MetaOAuthExchangeError) {
      logger.error('oauth_token_exchange_failed', {
        tenantId,
        statusCode: err.statusCode,
        metaErrorType: err.metaErrorType,
      });
      if (prefersJsonResponse(request)) {
        return errorResponse(
          ctx,
          502,
          'OAUTH_TOKEN_EXCHANGE_FAILED',
          'Unable to exchange authorization code with Meta at this time.',
          clearCookieHeaders
        );
      }
      const failRedirect = buildFrontendRedirectUrl(oauthConfig.frontendUrl, {
        status: 'error',
        code: 'OAUTH_TOKEN_EXCHANGE_FAILED',
        tenantId,
        requestId,
      });
      return redirectResponse(ctx, failRedirect, clearCookieHeaders);
    }

    logger.error('oauth_unexpected_exchange_error', { tenantId, error: err });
    return errorResponse(
      ctx,
      500,
      'INTERNAL_ERROR',
      'Unexpected error during OAuth callback.',
      clearCookieHeaders
    );
  }

  // Accept WABA/phone bindings strictly from HMAC-signed OAuth state (ignore untrusted callback URL query params)
  const wabaId = stateResult.payload.wabaId;
  const phoneNumberId = stateResult.payload.phoneNumberId;

  // 5. Persist AES-256-GCM encrypted token for this tenant; NEVER expose token in URLs, logs, or body
  let persistenceResult;
  try {
    persistenceResult = await persistence.saveIntegrationToken({
      provider: 'meta_whatsapp',
      tenantId,
      tokenType: tokenResult.tokenType,
      expiresInSeconds: tokenResult.expiresInSeconds,
      wabaId,
      phoneNumberId,
      receivedAt: new Date(deps.nowMs ?? Date.now()).toISOString(),
      accessToken: tokenResult.accessToken,
    });
  } catch (err) {
    logger.error('oauth_token_persistence_failed', { tenantId, error: err });
    if (prefersJsonResponse(request)) {
      return errorResponse(
        ctx,
        503,
        'TOKEN_PERSISTENCE_FAILED',
        'Authorization succeeded with Meta, but saving encrypted credentials failed.',
        clearCookieHeaders
      );
    }
    const failRedirect = buildFrontendRedirectUrl(oauthConfig.frontendUrl, {
      status: 'error',
      code: 'TOKEN_PERSISTENCE_FAILED',
      tenantId,
      requestId,
    });
    return redirectResponse(ctx, failRedirect, clearCookieHeaders);
  }

  logger.info('oauth_token_exchanged_and_persisted', {
    tenantId,
    integrationId: persistenceResult.integrationId,
    integrationStatus: persistenceResult.status,
    storageMode: persistenceResult.storageMode,
    hasExpiry: Boolean(tokenResult.expiresInSeconds),
  });

  if (prefersJsonResponse(request)) {
    return jsonResponse(
      ctx,
      200,
      {
        success: true,
        service: 'AI VARSH WhatsApp AI OAuth',
        tenantId,
        status: 'authorization_persisted',
        integrationComplete: persistenceResult.status === 'active',
        persistence: {
          persisted: persistenceResult.persisted,
          storageMode: persistenceResult.storageMode,
          integrationId: persistenceResult.integrationId,
          integrationStatus: persistenceResult.status,
          message: persistenceResult.message,
        },
        requestId,
      },
      clearCookieHeaders
    );
  }

  const successRedirect = buildFrontendRedirectUrl(oauthConfig.frontendUrl, {
    status: 'connected',
    tenantId,
    integrationId: persistenceResult.integrationId,
    integrationStatus: persistenceResult.status,
    requestId,
  });

  return redirectResponse(ctx, successRedirect, clearCookieHeaders);
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleOAuthCallback(request);
  },
};
