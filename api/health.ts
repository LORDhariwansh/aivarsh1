import { type EnvSource } from '../lib/config.js';
import {
  initRequestContext,
  jsonResponse,
  methodNotAllowedResponse,
} from '../lib/http.js';

export function handleHealth(request: Request, env: EnvSource = process.env): Response {
  const init = initRequestContext(request, ['GET'], env);
  if (!init.ok) return init.response;
  if (init.preflight) return init.preflight;

  const { ctx, logger } = init;
  if (request.method !== 'GET') {
    return methodNotAllowedResponse(ctx);
  }

  logger.info('health_check_ok');

  return jsonResponse(ctx, 200, {
    success: true,
    service: 'AI VARSH API',
    status: 'healthy',
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleHealth(request, process.env);
  },
};
