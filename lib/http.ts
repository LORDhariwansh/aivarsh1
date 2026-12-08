import { randomUUID } from 'node:crypto';
import { getBaseConfig, type BaseRuntimeConfig, type EnvSource } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { getCorsHeaders, getSecurityHeaders } from './security.js';

export interface ResponseContext {
  request: Request;
  requestId: string;
  config: BaseRuntimeConfig;
  allowedMethods: string[];
}

export type InitContextResult =
  | { ok: true; ctx: ResponseContext; logger: Logger; preflight?: Response }
  | { ok: false; response: Response };

export function initRequestContext(
  request: Request,
  allowedMethods: string[],
  env: EnvSource = process.env
): InitContextResult {
  const requestId = createRequestId(request);
  const logger = createLogger(requestId);

  let config: BaseRuntimeConfig;
  try {
    config = getBaseConfig(env);
  } catch (err) {
    logger.error('base_config_error', { error: err });
    return {
      ok: false,
      response: new Response(
        JSON.stringify({
          success: false,
          error: { code: 'SERVER_CONFIG_ERROR', message: 'Service configuration error' },
          requestId,
        }),
        {
          status: 500,
          headers: {
            ...getSecurityHeaders(requestId),
            'Content-Type': 'application/json; charset=utf-8',
          },
        }
      ),
    };
  }

  const ctx: ResponseContext = {
    request,
    requestId,
    config,
    allowedMethods,
  };

  if (request.method === 'OPTIONS') {
    return { ok: true, ctx, logger, preflight: preflightResponse(ctx) };
  }

  return { ok: true, ctx, logger };
}

export function createRequestId(request: Request): string {
  const headerId = request.headers.get('x-request-id')?.trim();
  if (headerId && /^[A-Za-z0-9\-_.]{8,64}$/.test(headerId)) {
    return headerId;
  }
  return randomUUID();
}

function buildHeaders(
  ctx: ResponseContext,
  contentType?: string,
  extraHeaders?: Record<string, string>
): Record<string, string> {
  return {
    ...getSecurityHeaders(ctx.requestId),
    ...getCorsHeaders(ctx.request, ctx.config.allowedOrigins, ctx.allowedMethods),
    ...(contentType ? { 'Content-Type': contentType } : {}),
    ...(extraHeaders ?? {}),
  };
}

export function jsonResponse(
  ctx: ResponseContext,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: buildHeaders(ctx, 'application/json; charset=utf-8', extraHeaders),
  });
}

export function textResponse(
  ctx: ResponseContext,
  status: number,
  body: string,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(body, {
    status,
    headers: buildHeaders(ctx, 'text/plain; charset=utf-8', extraHeaders),
  });
}

export function errorResponse(
  ctx: ResponseContext,
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>
): Response {
  return jsonResponse(
    ctx,
    status,
    {
      success: false,
      error: {
        code,
        message,
      },
      requestId: ctx.requestId,
    },
    extraHeaders
  );
}

export function preflightResponse(ctx: ResponseContext): Response {
  return new Response(null, {
    status: 204,
    headers: buildHeaders(ctx),
  });
}

export function methodNotAllowedResponse(ctx: ResponseContext): Response {
  return errorResponse(
    ctx,
    405,
    'METHOD_NOT_ALLOWED',
    `HTTP method ${ctx.request.method} is not allowed on this endpoint.`,
    { Allow: [...ctx.allowedMethods, 'OPTIONS'].join(', ') }
  );
}
