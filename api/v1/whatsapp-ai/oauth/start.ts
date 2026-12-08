import { ConfigError, getMetaOAuthConfig, type EnvSource } from '../../../../lib/config.js';
import {
  errorResponse,
  initRequestContext,
  methodNotAllowedResponse,
} from '../../../../lib/http.js';
import { buildMetaOAuthAuthorizeUrl } from '../../../../lib/meta/whatsapp.js';
import {
  buildOAuthStateCookieHeader,
  createSignedOAuthState,
  getCorsHeaders,
  getSecurityHeaders,
} from '../../../../lib/security.js';

export interface OAuthStartDeps {
  env?: EnvSource;
  nowMs?: number;
}

const TENANT_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export function handleOAuthStart(request: Request, deps: OAuthStartDeps = {}): Response {
  const env = deps.env ?? process.env;
  const init = initRequestContext(request, ['GET'], env);
  if (!init.ok) return init.response;
  if (init.preflight) return init.preflight;

  const { ctx, logger } = init;
  if (request.method !== 'GET') {
    return methodNotAllowedResponse(ctx);
  }

  let oauthConfig;
  try {
    oauthConfig = getMetaOAuthConfig(env);
  } catch (err) {
    const missing = err instanceof ConfigError ? err.missingKeys.length : 0;
    logger.error('oauth_start_config_missing', { missingKeyCount: missing });
    return errorResponse(ctx, 500, 'SERVER_CONFIG_ERROR', 'OAuth service is not properly configured.');
  }

  const url = new URL(request.url);
  const rawTenantId = url.searchParams.get('tenantId')?.trim();
  if (rawTenantId && !TENANT_ID_REGEX.test(rawTenantId)) {
    logger.warn('oauth_start_invalid_tenant_id');
    return errorResponse(
      ctx,
      400,
      'INVALID_TENANT_ID',
      'Tenant identifier must contain 1-64 alphanumeric, hyphen, or underscore characters.'
    );
  }

  const stateToken = createSignedOAuthState(oauthConfig.oauthStateSecret, {
    tenantId: rawTenantId || undefined,
    nowMs: deps.nowMs,
  });

  const authorizeUrl = buildMetaOAuthAuthorizeUrl({
    appId: oauthConfig.metaAppId,
    redirectUri: oauthConfig.metaRedirectUri,
    graphApiVersion: oauthConfig.metaGraphApiVersion,
    state: stateToken,
    configId: oauthConfig.metaOAuthConfigId,
  });

  const isHttps = url.protocol === 'https:' || oauthConfig.nodeEnv === 'production';
  const cookieHeader = buildOAuthStateCookieHeader(stateToken, {
    maxAgeSeconds: 600,
    isHttps,
  });

  logger.info('oauth_authorization_initiated', {
    tenantId: rawTenantId || undefined,
    usesConfigId: Boolean(oauthConfig.metaOAuthConfigId),
  });

  return new Response(null, {
    status: 302,
    headers: {
      ...getSecurityHeaders(ctx.requestId),
      ...getCorsHeaders(request, ctx.config.allowedOrigins, ctx.allowedMethods),
      Location: authorizeUrl,
      'Set-Cookie': cookieHeader,
    },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleOAuthStart(request);
  },
};
