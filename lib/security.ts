import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { OAuthStateStore } from './storage.js';

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024; // 256 KB
const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CLOCK_SKEW_MS = 60 * 1000;

export class PayloadTooLargeError extends Error {
  constructor(message = 'Request payload exceeds maximum allowed size') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export function getSecurityHeaders(requestId: string): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cache-Control': 'no-store',
    'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Request-Id': requestId,
  };
}

export function getCorsHeaders(
  request: Request,
  allowedOrigins: Set<string>,
  allowedMethods: string[]
): Record<string, string> {
  const origin = request.headers.get('origin');
  if (!origin || !allowedOrigins.has(origin)) {
    return { Vary: 'Origin' };
  }

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': allowedMethods.join(', '),
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Hub-Signature-256',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export function timingSafeEqualString(a: string, b: string): boolean {
  // Compare fixed-size SHA-256 digests so lengths are never leaked via timing
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

export function verifyMetaWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | null,
  appSecret: string
): boolean {
  if (!signatureHeader || !appSecret) {
    return false;
  }

  const trimmed = signatureHeader.trim();
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(trimmed);
  if (!match) {
    return false;
  }

  const receivedHex = match[1].toLowerCase();
  const expectedHex = createHmac('sha256', appSecret).update(rawBody).digest('hex');

  const receivedBuf = Buffer.from(receivedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (receivedBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(receivedBuf, expectedBuf);
}

export interface SignedOAuthStatePayload {
  nonce: string;
  iat: number;
  exp: number;
  tenantId?: string;
}

export function createSignedOAuthState(
  secret: string,
  options: { ttlMs?: number; tenantId?: string; nowMs?: number } = {}
): string {
  const now = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_OAUTH_STATE_TTL_MS;

  const payload: SignedOAuthStatePayload = {
    nonce: randomBytes(16).toString('hex'),
    iat: now,
    exp: now + ttlMs,
    ...(options.tenantId ? { tenantId: options.tenantId } : {}),
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signatureB64 = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `v1.${payloadB64}.${signatureB64}`;
}

export interface OAuthStateValidationResult {
  valid: boolean;
  reason?: string;
  payload?: SignedOAuthStatePayload;
}

export async function verifyOAuthState(
  stateToken: string | null,
  secret: string,
  options: {
    nowMs?: number;
    expectedCookieState?: string | null;
    stateStore?: OAuthStateStore;
  } = {}
): Promise<OAuthStateValidationResult> {
  if (!stateToken || stateToken.length > 1024) {
    return { valid: false, reason: 'missing_or_oversized_state' };
  }

  if (options.expectedCookieState !== undefined) {
    if (!options.expectedCookieState || !timingSafeEqualString(stateToken, options.expectedCookieState)) {
      return { valid: false, reason: 'state_cookie_mismatch' };
    }
  }

  const parts = stateToken.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    return { valid: false, reason: 'malformed_state_format' };
  }

  const [, payloadB64, signatureB64] = parts;
  if (!payloadB64 || !signatureB64) {
    return { valid: false, reason: 'malformed_state_segments' };
  }

  const expectedSig = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  if (!timingSafeEqualString(signatureB64, expectedSig)) {
    return { valid: false, reason: 'invalid_state_signature' };
  }

  let parsed: SignedOAuthStatePayload;
  try {
    const rawJson = Buffer.from(payloadB64, 'base64url').toString('utf8');
    parsed = JSON.parse(rawJson) as SignedOAuthStatePayload;
  } catch {
    return { valid: false, reason: 'invalid_state_payload' };
  }

  if (
    typeof parsed.nonce !== 'string' ||
    parsed.nonce.length < 16 ||
    typeof parsed.iat !== 'number' ||
    typeof parsed.exp !== 'number'
  ) {
    return { valid: false, reason: 'incomplete_state_claims' };
  }

  const now = options.nowMs ?? Date.now();
  if (parsed.iat > now + MAX_CLOCK_SKEW_MS) {
    return { valid: false, reason: 'state_issued_in_future' };
  }

  if (now > parsed.exp) {
    return { valid: false, reason: 'state_expired' };
  }

  if (options.stateStore) {
    const accepted = await options.stateStore.consumeNonce(parsed.nonce, parsed.exp);
    if (!accepted) {
      return { valid: false, reason: 'state_replayed' };
    }
  }

  return { valid: true, payload: parsed };
}

export const OAUTH_STATE_COOKIE_NAME = 'aivarsh_oauth_state';
const OAUTH_STATE_COOKIE_PATH = '/api/v1/whatsapp-ai/oauth';

export function parseCookieValue(cookieHeader: string | null, cookieName: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    if (key === cookieName) {
      try {
        return decodeURIComponent(part.slice(eqIndex + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function buildOAuthStateCookieHeader(
  stateToken: string,
  options: { maxAgeSeconds?: number; isHttps?: boolean } = {}
): string {
  const maxAge = options.maxAgeSeconds ?? 600;
  const parts = [
    `${OAUTH_STATE_COOKIE_NAME}=${encodeURIComponent(stateToken)}`,
    `Path=${OAUTH_STATE_COOKIE_PATH}`,
    `Max-Age=${maxAge}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (options.isHttps !== false) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function clearOAuthStateCookieHeader(isHttps = true): string {
  return buildOAuthStateCookieHeader('', { maxAgeSeconds: 0, isHttps });
}

export async function readRawBodyWithLimit(
  request: Request,
  maxBytes: number = MAX_WEBHOOK_BODY_BYTES
): Promise<Buffer> {
  const declaredLengthHeader = request.headers.get('content-length');
  if (declaredLengthHeader) {
    const declaredLength = Number(declaredLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new PayloadTooLargeError();
    }
  }

  if (!request.body) {
    const buf = Buffer.from(await request.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new PayloadTooLargeError();
    }
    return buf;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;

    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks, totalBytes);
}
