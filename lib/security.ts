import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { OAuthStateStore } from './storage.js';

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024; // 256 KB
const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CLOCK_SKEW_MS = 60 * 1000;
const TENANT_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const META_NUMERIC_ID_REGEX = /^[0-9]{4,32}$/;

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
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': allowedMethods.join(', '),
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-Hub-Signature-256, X-Request-Id, X-Tenant-Session',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export function timingSafeEqualString(a: string, b: string): boolean {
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

export function verifyWorkerBearerToken(
  authorizationHeader: string | null,
  expectedSecret: string
): boolean {
  if (!authorizationHeader || !expectedSecret) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match?.[1]) {
    return false;
  }
  return timingSafeEqualString(match[1].trim(), expectedSecret);
}

export function isValidTenantId(value: string): boolean {
  return TENANT_ID_REGEX.test(value);
}

export function isValidMetaNumericId(value: string): boolean {
  return META_NUMERIC_ID_REGEX.test(value);
}

export interface SignedOAuthStatePayload {
  nonce: string;
  iat: number;
  exp: number;
  tenantId: string;
  wabaId?: string;
  phoneNumberId?: string;
}

export function createSignedOAuthState(
  secret: string,
  options: {
    ttlMs?: number;
    tenantId?: string;
    wabaId?: string;
    phoneNumberId?: string;
    nowMs?: number;
  } = {}
): string {
  const now = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_OAUTH_STATE_TTL_MS;
  const tenantId = options.tenantId?.trim() || 'default';

  if (!isValidTenantId(tenantId)) {
    throw new Error('Invalid tenant identifier for OAuth state');
  }

  const wabaId = options.wabaId?.trim();
  const phoneNumberId = options.phoneNumberId?.trim();
  if ((wabaId && !isValidMetaNumericId(wabaId)) || (phoneNumberId && !isValidMetaNumericId(phoneNumberId))) {
    throw new Error('Invalid Meta numeric identifier for OAuth state');
  }

  const payload: SignedOAuthStatePayload = {
    nonce: randomBytes(16).toString('hex'),
    iat: now,
    exp: now + ttlMs,
    tenantId,
    ...(wabaId ? { wabaId } : {}),
    ...(phoneNumberId ? { phoneNumberId } : {}),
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
    requireCookieBinding?: boolean;
    stateStore?: OAuthStateStore;
  } = {}
): Promise<OAuthStateValidationResult> {
  if (!stateToken || stateToken.length > 1024) {
    return { valid: false, reason: 'missing_or_oversized_state' };
  }

  const requireCookie = options.requireCookieBinding ?? true;
  if (requireCookie) {
    if (!options.expectedCookieState) {
      return { valid: false, reason: 'missing_state_cookie' };
    }
    if (!timingSafeEqualString(stateToken, options.expectedCookieState)) {
      return { valid: false, reason: 'state_cookie_mismatch' };
    }
  } else if (options.expectedCookieState !== undefined) {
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

  let parsed: Partial<SignedOAuthStatePayload>;
  try {
    const rawJson = Buffer.from(payloadB64, 'base64url').toString('utf8');
    parsed = JSON.parse(rawJson) as Partial<SignedOAuthStatePayload>;
  } catch {
    return { valid: false, reason: 'invalid_state_payload' };
  }

  const tenantId = typeof parsed.tenantId === 'string' && parsed.tenantId.length > 0
    ? parsed.tenantId
    : 'default';

  if (
    typeof parsed.nonce !== 'string' ||
    !/^[0-9a-f]{32,128}$/i.test(parsed.nonce) ||
    typeof parsed.iat !== 'number' ||
    !Number.isFinite(parsed.iat) ||
    typeof parsed.exp !== 'number' ||
    !Number.isFinite(parsed.exp) ||
    !isValidTenantId(tenantId)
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
    const accepted = await options.stateStore.consumeNonce(parsed.nonce, parsed.exp, tenantId);
    if (!accepted) {
      return { valid: false, reason: 'state_replayed' };
    }
  }

  return {
    valid: true,
    payload: {
      nonce: parsed.nonce,
      iat: parsed.iat,
      exp: parsed.exp,
      tenantId,
      ...(typeof parsed.wabaId === 'string' && isValidMetaNumericId(parsed.wabaId)
        ? { wabaId: parsed.wabaId }
        : {}),
      ...(typeof parsed.phoneNumberId === 'string' && isValidMetaNumericId(parsed.phoneNumberId)
        ? { phoneNumberId: parsed.phoneNumberId }
        : {}),
    },
  };
}

export const OAUTH_STATE_COOKIE_NAME = 'aivarsh_oauth_state';
const OAUTH_STATE_COOKIE_PATH = '/api/v1/whatsapp-ai/oauth';
export const TENANT_SESSION_COOKIE_NAME = 'aivarsh_tenant_session';
const EMBEDDED_SIGNUP_COOKIE_PATH = '/api/v1/whatsapp-ai/embedded-signup';
const MAX_COOKIE_HEADER_LENGTH = 8192;
const DEFAULT_TENANT_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface SignedTenantSessionPayload {
  purpose: 'tenant_session';
  nonce: string;
  iat: number;
  exp: number;
  tenantId: string;
}

export interface TenantSessionValidationResult {
  valid: boolean;
  reason?: string;
  payload?: SignedTenantSessionPayload;
}

/**
 * Issues a cryptographically signed session token scoped strictly to one AI VARSH tenant.
 */
export function createSignedTenantSessionToken(
  secret: string,
  options: {
    tenantId: string;
    ttlMs?: number;
    nowMs?: number;
  }
): string {
  const tenantId = options.tenantId.trim();
  if (!isValidTenantId(tenantId)) {
    throw new Error('Invalid tenant identifier for tenant session');
  }

  const now = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_TENANT_SESSION_TTL_MS;
  const payload: SignedTenantSessionPayload = {
    purpose: 'tenant_session',
    nonce: randomBytes(16).toString('hex'),
    iat: now,
    exp: now + ttlMs,
    tenantId,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signatureB64 = createHmac('sha256', secret).update(`ts1.${payloadB64}`).digest('base64url');
  return `ts1.${payloadB64}.${signatureB64}`;
}

export function verifySignedTenantSessionToken(
  token: string | null | undefined,
  secret: string,
  options: {
    expectedTenantId: string;
    nowMs?: number;
  }
): TenantSessionValidationResult {
  if (!token || token.length > 1024) {
    return { valid: false, reason: 'missing_tenant_session' };
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'ts1') {
    return { valid: false, reason: 'malformed_tenant_session' };
  }

  const [, payloadB64, signatureB64] = parts;
  if (!payloadB64 || !signatureB64) {
    return { valid: false, reason: 'malformed_tenant_session' };
  }

  const expectedSig = createHmac('sha256', secret).update(`ts1.${payloadB64}`).digest('base64url');
  if (!timingSafeEqualString(signatureB64, expectedSig)) {
    return { valid: false, reason: 'invalid_tenant_session_signature' };
  }

  let parsed: Partial<SignedTenantSessionPayload>;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Partial<SignedTenantSessionPayload>;
  } catch {
    return { valid: false, reason: 'invalid_tenant_session_payload' };
  }

  if (
    parsed.purpose !== 'tenant_session' ||
    typeof parsed.nonce !== 'string' ||
    !/^[0-9a-f]{32,128}$/i.test(parsed.nonce) ||
    typeof parsed.iat !== 'number' ||
    !Number.isFinite(parsed.iat) ||
    typeof parsed.exp !== 'number' ||
    !Number.isFinite(parsed.exp) ||
    typeof parsed.tenantId !== 'string' ||
    !isValidTenantId(parsed.tenantId)
  ) {
    return { valid: false, reason: 'incomplete_tenant_session_claims' };
  }

  const now = options.nowMs ?? Date.now();
  if (parsed.iat > now + MAX_CLOCK_SKEW_MS) {
    return { valid: false, reason: 'tenant_session_issued_in_future' };
  }
  if (now > parsed.exp) {
    return { valid: false, reason: 'tenant_session_expired' };
  }
  if (parsed.tenantId !== options.expectedTenantId) {
    return { valid: false, reason: 'tenant_authorization_mismatch' };
  }

  return {
    valid: true,
    payload: {
      purpose: 'tenant_session',
      nonce: parsed.nonce,
      iat: parsed.iat,
      exp: parsed.exp,
      tenantId: parsed.tenantId,
    },
  };
}

export function buildTenantSessionCookieHeader(
  token: string,
  options: { maxAgeSeconds?: number; isHttps?: boolean } = {}
): string {
  const maxAge = options.maxAgeSeconds ?? 86400;
  const isHttps = options.isHttps !== false;
  const parts = [
    `${TENANT_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Path=${EMBEDDED_SIGNUP_COOKIE_PATH}`,
    `Max-Age=${maxAge}`,
    'HttpOnly',
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function clearTenantSessionCookieHeader(isHttps = true): string {
  return buildTenantSessionCookieHeader('', { maxAgeSeconds: 0, isHttps });
}

export function parseCookieValue(cookieHeader: string | null, cookieName: string): string | null {
  if (!cookieHeader || cookieHeader.length > MAX_COOKIE_HEADER_LENGTH) {
    return null;
  }

  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    if (key === cookieName) {
      const rawVal = part.slice(eqIndex + 1).trim();
      if (!rawVal) return null;
      try {
        return decodeURIComponent(rawVal);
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
