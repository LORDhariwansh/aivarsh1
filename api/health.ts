import { type EnvSource } from '../lib/config.js';
import {
  applyRateLimit,
  initRequestContext,
  jsonResponse,
  methodNotAllowedResponse,
} from '../lib/http.js';
import { type RateLimitStore } from '../lib/rateLimit.js';

export interface HealthHandlerDeps {
  env?: EnvSource;
  rateLimitStore?: RateLimitStore;
  nowMs?: number;
}

export async function handleHealth(
  request: Request,
  envOrDeps: EnvSource | HealthHandlerDeps = process.env
): Promise<Response> {
  const deps: HealthHandlerDeps =
    'env' in envOrDeps || 'rateLimitStore' in envOrDeps || 'nowMs' in envOrDeps
      ? (envOrDeps as HealthHandlerDeps)
      : { env: envOrDeps as EnvSource };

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
    { keyPrefix: 'health', limit: 120, windowMs: 60_000 },
    deps.rateLimitStore,
    deps.nowMs
  );
  if (rateLimited) return rateLimited;

  logger.info('health_check_ok');

  return jsonResponse(ctx, 200, {
    success: true,
    service: 'AI VARSH API',
    status: 'healthy',
    requestId: ctx.requestId,
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleHealth(request, { env: process.env });
  },
};
