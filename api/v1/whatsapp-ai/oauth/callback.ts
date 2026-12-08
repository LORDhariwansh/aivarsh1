import { ConfigError, getMetaOAuthConfig, type EnvSource } from '../../../../lib/config.js';
import {
  errorResponse,
  initRequestContext,
  jsonResponse,
  methodNotAllowedResponse,
} from '../../../../lib/http.js';
import {
  exchangeOAuthCodeForToken,
  MetaOAuthExchangeError,
  type FetchLike,
} from '../../../../lib/meta/whatsapp.js';
import {
  clearOAuthStateCookieHeader,
  OAUTH_STATE_COOKIE_NAME,
  parseCookieValue,
  verifyOAuthState,
} from '../../../../lib/security.js';
import {
  defaultIdempotencyStore,
  unconfiguredTokenPersistenceAdapter,
  type OAuthStateStore,
  type TokenPersistenceAdapter,
} from '../../../../lib/storage.js';

export interface OAuthCallbackDeps {
  env?: EnvSource;
  fetchImpl?: FetchLike;
  tokenStore?: TokenPersistenceAdapter;
  stateStore?: OAuthStateStore;
  nowMs?: number;
}

const MAX_CODE_LENGTH = 2048;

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

  let oauthConfig;
  try {
    oauthConfig = getMetaOAuthConfig(env);
  } catch (err) {
    const reason = err instanceof ConfigError ? err.missingKeys : [];
    logger.error('oauth_config_missing', { missingKeyCount: reason.length });
    return errorResponse(ctx, 500, 'SERVER_CONFIG_ERROR', 'OAuth service is not properly configured.');
  }

  const url = new URL(request.url);
  const isHttps = url.protocol === 'https:' || oauthConfig.nodeEnv === 'production';
  const clearCookieHeaders = { 'Set-Cookie': clearOAuthStateCookieHeader(isHttps) };
  const oauthError = url.searchParams.get('error');
  const oauthErrorReason = url.searchParams.get('error_reason');

  // 1. Handle OAuth denial / cancellation from Meta authorization dialog
  if (oauthError) {
    const isDenied = oauthError === 'access_denied' || oauthErrorReason === 'user_denied';
    logger.warn('oauth_authorization_denied_or_error', {
      oauthError,
      oauthErrorReason: oauthErrorReason ?? undefined,
    });
    return errorResponse(
      ctx,
      isDenied ? 403 : 400,
      isDenied ? 'OAUTH_ACCESS_DENIED' : 'OAUTH_PROVIDER_ERROR',
      isDenied
        ? 'WhatsApp integration permissions were denied by the user.'
        : 'Meta authorization returned an error and did not complete.',
      clearCookieHeaders
    );
  }

  // 2. Validate presence of code and state
  const code = url.searchParams.get('code')?.trim();
  const state = url.searchParams.get('state')?.trim() ?? null;

  if (!code || code.length > MAX_CODE_LENGTH) {
    logger.warn('oauth_missing_or_invalid_code');
    return errorResponse(
      ctx,
      400,
      'INVALID_AUTHORIZATION_CODE',
      'Missing or malformed OAuth authorization code.',
      clearCookieHeaders
    );
  }

  // 3. Validate OAuth CSRF state against server secret (+ browser CSRF cookie binding when present, and nonce replay store)
  const rawCookieState = parseCookieValue(
    request.headers.get('cookie'),
    OAUTH_STATE_COOKIE_NAME
  );

  const stateResult = await verifyOAuthState(state, oauthConfig.oauthStateSecret, {
    nowMs: deps.nowMs,
    expectedCookieState: rawCookieState !== null ? rawCookieState : undefined,
    stateStore: deps.stateStore ?? defaultIdempotencyStore,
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

  // 4. Exchange authorization code for access token server-side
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
        statusCode: err.statusCode,
        metaErrorType: err.metaErrorType,
      });
      return errorResponse(
        ctx,
        502,
        'OAUTH_TOKEN_EXCHANGE_FAILED',
        'Unable to exchange authorization code with Meta at this time.',
        clearCookieHeaders
      );
    }
    logger.error('oauth_unexpected_exchange_error', { error: err });
    return errorResponse(
      ctx,
      500,
      'INTERNAL_ERROR',
      'Unexpected error during OAuth callback.',
      clearCookieHeaders
    );
  }

  // 5. Pass access token strictly to persistent storage boundary; NEVER expose token in logs or HTTP response
  const tokenStore = deps.tokenStore ?? unconfiguredTokenPersistenceAdapter;
  const persistence = await tokenStore.saveIntegrationToken({
    provider: 'meta_whatsapp',
    tenantId: stateResult.payload.tenantId,
    tokenType: tokenResult.tokenType,
    expiresInSeconds: tokenResult.expiresInSeconds,
    receivedAt: new Date(deps.nowMs ?? Date.now()).toISOString(),
    accessToken: tokenResult.accessToken,
  });

  logger.info('oauth_token_exchanged', {
    tenantId: stateResult.payload.tenantId,
    persisted: persistence.persisted,
    storageMode: persistence.storageMode,
    hasExpiry: Boolean(tokenResult.expiresInSeconds),
  });

  // Never assume authorization code receipt equals completed production onboarding
  return jsonResponse(
    ctx,
    200,
    {
      success: true,
      service: 'AI VARSH WhatsApp AI OAuth',
      status: 'authorization_exchanged',
      integrationComplete: false,
      persistence: {
        persisted: persistence.persisted,
        storageMode: persistence.storageMode,
        ...(persistence.integrationId ? { integrationId: persistence.integrationId } : {}),
        message: persistence.message,
      },
      nextSteps: [
        'Persist encrypted integration credentials in a configured database backend before activating client traffic.',
        'Verify WhatsApp Business Account (WABA), phone number ownership, and webhook subscription status.',
      ],
      requestId,
    },
    clearCookieHeaders
  );
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleOAuthCallback(request);
  },
};
