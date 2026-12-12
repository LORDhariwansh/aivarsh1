import { ConfigError, getMetaOAuthConfig, type EnvSource } from '../../../../lib/config.js';
import {
  applyRateLimit,
  errorResponse,
  initRequestContext,
  methodNotAllowedResponse,
  redirectResponse,
} from '../../../../lib/http.js';
import { buildMetaOAuthAuthorizeUrl } from '../../../../lib/meta/whatsapp.js';
import { type RateLimitStore } from '../../../../lib/rateLimit.js';
import {
  buildOAuthStateCookieHeader,
  createSignedOAuthState,
  isValidMetaNumericId,
  isValidTenantId,
} from '../../../../lib/security.js';
import {
  PersistenceUnavailableError,
  resolvePostgresPersistence,
  type BackendPersistence,
} from '../../../../lib/storage.js';

export interface OAuthStartDeps {
  env?: EnvSource;
  persistence?: BackendPersistence;
  rateLimitStore?: RateLimitStore;
  nowMs?: number;
}

const DEFAULT_STATE_TTL_MS = 10 * 60 * 1000;

export async function handleOAuthStart(
  request: Request,
  deps: OAuthStartDeps = {}
): Promise<Response> {
  const env = deps.env ?? process.env;
  const init = initRequestContext(request, ['GET'], env);
  if (!init.ok) return init.response;
  if (init.preflight) return init.preflight;

  const { ctx, logger } = init;
  if (request.method !== 'GET') {
    return methodNotAllowedResponse(ctx);
  }

  const rateLimited = await applyRateLimit(
    ctx,
    { keyPrefix: 'oauth_start', limit: 30, windowMs: 60_000 },
    deps.rateLimitStore,
    deps.nowMs
  );
  if (rateLimited) return rateLimited;

  let oauthConfig;
  try {
    oauthConfig = getMetaOAuthConfig(env);
  } catch (err) {
    const missing = err instanceof ConfigError ? err.missingKeys.length : 0;
    logger.error('oauth_start_config_missing', { missingKeyCount: missing });
    return errorResponse(ctx, 500, 'SERVER_CONFIG_ERROR', 'OAuth service is not properly configured.');
  }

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
    logger.error('oauth_start_persistence_unavailable', { errorCode: code });
    return errorResponse(
      ctx,
      503,
      code,
      'Persistent database storage is required before initiating WhatsApp OAuth.'
    );
  }

  const url = new URL(request.url);
  const rawTenantId = url.searchParams.get('tenantId')?.trim();
  if (rawTenantId && !isValidTenantId(rawTenantId)) {
    logger.warn('oauth_start_invalid_tenant_id');
    return errorResponse(
      ctx,
      400,
      'INVALID_TENANT_ID',
      'Tenant identifier must contain 1-64 alphanumeric, hyphen, or underscore characters.'
    );
  }

  const rawWabaId = (url.searchParams.get('wabaId') ?? url.searchParams.get('waba_id'))?.trim();
  const rawPhoneNumberId = (
    url.searchParams.get('phoneNumberId') ?? url.searchParams.get('phone_number_id')
  )?.trim();

  if (
    (rawWabaId && !isValidMetaNumericId(rawWabaId)) ||
    (rawPhoneNumberId && !isValidMetaNumericId(rawPhoneNumberId))
  ) {
    logger.warn('oauth_start_invalid_meta_ids');
    return errorResponse(
      ctx,
      400,
      'INVALID_META_IDENTIFIER',
      'wabaId and phoneNumberId must be 4-32 digit Meta identifiers.'
    );
  }

  const tenantId = rawTenantId || 'default';
  const nowMs = deps.nowMs ?? Date.now();
  const stateToken = createSignedOAuthState(oauthConfig.oauthStateSecret, {
    tenantId,
    wabaId: rawWabaId || undefined,
    phoneNumberId: rawPhoneNumberId || undefined,
    ttlMs: DEFAULT_STATE_TTL_MS,
    nowMs,
  });

  // Extract generated nonce so pending OAuth state can be durably recorded in oauth_states
  const payloadSegment = stateToken.split('.')[1] ?? '';
  const decodedPayload = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8')) as {
    nonce: string;
    exp: number;
  };

  if (persistence.recordIssuedState) {
    try {
      await persistence.recordIssuedState(decodedPayload.nonce, tenantId, decodedPayload.exp);
    } catch (err) {
      logger.error('oauth_start_state_record_failed', { error: err, tenantId });
      return errorResponse(
        ctx,
        503,
        'OAUTH_STATE_STORAGE_ERROR',
        'Unable to initialize secure OAuth session state.'
      );
    }
  }

  const authorizeUrl = buildMetaOAuthAuthorizeUrl({
    appId: oauthConfig.metaAppId,
    redirectUri: oauthConfig.metaRedirectUri,
    graphApiVersion: oauthConfig.metaGraphApiVersion,
    state: stateToken,
    configId:
      oauthConfig.metaEmbeddedSignupMode === 'coexistence'
        ? oauthConfig.metaCoexistenceConfigId ?? oauthConfig.metaOAuthConfigId
        : oauthConfig.metaOAuthConfigId,
  });

  const isHttps = url.protocol === 'https:' || oauthConfig.isProduction;
  const cookieHeader = buildOAuthStateCookieHeader(stateToken, {
    maxAgeSeconds: 600,
    isHttps,
  });

  logger.info('oauth_authorization_initiated', {
    tenantId,
    usesConfigId: Boolean(oauthConfig.metaOAuthConfigId),
  });

  return redirectResponse(ctx, authorizeUrl, {
    'Set-Cookie': cookieHeader,
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleOAuthStart(request);
  },
};
