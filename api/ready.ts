import {
  evaluateReadinessConfig,
  type EnvSource,
} from '../lib/config.js';
import {
  applyRateLimit,
  initRequestContext,
  jsonResponse,
  methodNotAllowedResponse,
} from '../lib/http.js';
import { type RateLimitStore } from '../lib/rateLimit.js';
import { resolvePostgresPersistence, type BackendPersistence } from '../lib/storage.js';

export interface ReadyHandlerDeps {
  env?: EnvSource;
  persistence?: BackendPersistence;
  rateLimitStore?: RateLimitStore;
  nowMs?: number;
}

export async function handleReady(
  request: Request,
  deps: ReadyHandlerDeps = {}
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
    { keyPrefix: 'ready', limit: 60, windowMs: 60_000 },
    deps.rateLimitStore,
    deps.nowMs
  );
  if (rateLimited) return rateLimited;

  const configChecks = evaluateReadinessConfig(env);
  let databaseReachable = false;

  if (deps.persistence) {
    try {
      databaseReachable = await deps.persistence.ping();
    } catch {
      databaseReachable = false;
    }
  } else if (configChecks.databaseConfigured) {
    try {
      const persistence = resolvePostgresPersistence({
        databaseUrl: env.DATABASE_URL?.trim(),
        tokenEncryptionKey: env.TOKEN_ENCRYPTION_KEY?.trim(),
        requireDatabase: true,
        requireEncryptionKey: false,
      });
      databaseReachable = await persistence.ping();
    } catch {
      databaseReachable = false;
    }
  }

  const coreReady =
    (deps.persistence !== undefined || configChecks.databaseConfigured) &&
    databaseReachable &&
    configChecks.encryptionKeyValid &&
    configChecks.metaOAuthConfigured &&
    configChecks.metaWebhookConfigured;

  logger.info('readiness_check_completed', {
    ready: coreReady,
    databaseReachable,
    geminiConfigured: configChecks.geminiConfigured,
  });

  return jsonResponse(ctx, coreReady ? 200 : 503, {
    success: coreReady,
    service: 'AI VARSH API',
    status: coreReady ? 'ready' : 'not_ready',
    checks: {
      databaseConfigured: deps.persistence !== undefined || configChecks.databaseConfigured,
      databaseReachable,
      encryptionKeyValid: configChecks.encryptionKeyValid,
      metaOAuthConfigured: configChecks.metaOAuthConfigured,
      metaWebhookConfigured: configChecks.metaWebhookConfigured,
      geminiConfigured: configChecks.geminiConfigured,
      queueWorkerConfigured: configChecks.queueWorkerConfigured,
    },
    requestId: ctx.requestId,
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleReady(request);
  },
};
