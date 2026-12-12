import { EncryptionKeyError, parseEncryptionKey } from './crypto.js';

export class ConfigError extends Error {
  public readonly missingKeys: string[];

  constructor(message: string, missingKeys: string[] = []) {
    super(message);
    this.name = 'ConfigError';
    this.missingKeys = missingKeys;
  }
}

export type EnvSource = Record<string, string | undefined>;

export interface BaseRuntimeConfig {
  nodeEnv: string;
  isProduction: boolean;
  frontendUrl: string;
  allowedOrigins: Set<string>;
}

export type MetaEmbeddedSignupMode = 'coexistence' | 'standard';
export type MetaEmbeddedSignupVersion = 'v5' | 'v4';

export interface MetaOAuthConfig extends BaseRuntimeConfig {
  metaAppId: string;
  metaAppSecret: string;
  metaRedirectUri: string;
  metaGraphApiVersion: string;
  oauthStateSecret: string;
  metaOAuthConfigId?: string;
  metaCoexistenceConfigId?: string;
  metaEmbeddedSignupMode: MetaEmbeddedSignupMode;
  metaEmbeddedSignupVersion: MetaEmbeddedSignupVersion;
  databaseUrl?: string;
  tokenEncryptionKey?: string;
}

export interface MetaWebhookVerifyConfig extends BaseRuntimeConfig {
  metaWebhookVerifyToken: string;
}

export interface MetaWebhookEventConfig extends BaseRuntimeConfig {
  metaAppSecret: string;
  metaGraphApiVersion: string;
  databaseUrl?: string;
  tokenEncryptionKey?: string;
  queueWebhookUrl?: string;
  queueSecret?: string;
}

export interface GeminiRuntimeConfig {
  apiKey: string;
  model: string;
  systemInstruction: string;
  timeoutMs: number;
  maxRetries: number;
}

const DEFAULT_FRONTEND_ORIGIN = 'https://www.aivarsh.in';
const DEFAULT_REDIRECT_URI = 'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback';
const DEFAULT_GRAPH_API_VERSION = 'v21.0';
const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
const DEFAULT_GEMINI_TIMEOUT_MS = 5_500;
const GRAPH_VERSION_REGEX = /^v\d+\.\d+$/;
const MIN_SECRET_LENGTH = 16;

export const DEFAULT_WHATSAPP_SYSTEM_INSTRUCTION = [
  'You are AI VARSH, a helpful, concise WhatsApp assistant for clinic management and business workflow enquiries.',
  'Keep replies under 450 characters, clear, polite, and practical.',
  'Never invent clinic timings, doctor availability, diagnoses, or booking confirmations.',
  'If the user shares a medical emergency or asks for human help, instruct them to contact clinic staff or wait for human staff follow-up.',
].join(' ');

function readNonEmpty(env: EnvSource, key: string): string | undefined {
  const val = env[key]?.trim();
  return val && val.length > 0 ? val : undefined;
}

export function isProductionRuntime(env: EnvSource = process.env): boolean {
  const nodeEnv = readNonEmpty(env, 'NODE_ENV');
  const vercelEnv = readNonEmpty(env, 'VERCEL_ENV');
  if (vercelEnv === 'production' || vercelEnv === 'preview') {
    return true;
  }
  return nodeEnv !== 'test' && nodeEnv !== 'development';
}

function normalizeOrigin(rawUrl: string, keyName: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ConfigError(`${keyName} must use http or https protocol`, [keyName]);
    }
    return parsed.origin;
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(`${keyName} is not a valid URL`, [keyName]);
  }
}

function requireHttpsInProduction(urlStr: string, keyName: string, isProd: boolean): void {
  const parsed = new URL(urlStr);
  const isLocalHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (isProd && parsed.protocol !== 'https:' && !isLocalHost) {
    throw new ConfigError(`${keyName} must use HTTPS in production`, [keyName]);
  }
}

function validateDatabaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ConfigError('DATABASE_URL is not a valid PostgreSQL connection URL', ['DATABASE_URL']);
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new ConfigError('DATABASE_URL must use postgres:// or postgresql:// scheme', [
      'DATABASE_URL',
    ]);
  }

  return rawUrl;
}

function validateTokenEncryptionKey(rawKey: string): string {
  try {
    parseEncryptionKey(rawKey);
    return rawKey.trim();
  } catch (err) {
    if (err instanceof EncryptionKeyError) {
      throw new ConfigError(err.message, ['TOKEN_ENCRYPTION_KEY']);
    }
    throw err;
  }
}

function requireVars(env: EnvSource, keys: string[]): Record<string, string> {
  const missing: string[] = [];
  const result: Record<string, string> = {};

  for (const key of keys) {
    const value = readNonEmpty(env, key);
    if (!value) {
      missing.push(key);
    } else {
      result[key] = value;
    }
  }

  if (missing.length > 0) {
    throw new ConfigError(`Missing required environment variable(s): ${missing.join(', ')}`, missing);
  }

  return result;
}

export function getBaseConfig(env: EnvSource = process.env): BaseRuntimeConfig {
  const nodeEnv = readNonEmpty(env, 'NODE_ENV') ?? 'production';
  const isProduction = isProductionRuntime(env);
  const rawFrontend = readNonEmpty(env, 'FRONTEND_URL') ?? DEFAULT_FRONTEND_ORIGIN;
  const frontendUrl = normalizeOrigin(rawFrontend, 'FRONTEND_URL');

  const allowedOrigins = new Set<string>([frontendUrl]);
  const extraOrigins = readNonEmpty(env, 'ALLOWED_ORIGINS');

  if (extraOrigins) {
    for (const entry of extraOrigins.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const origin = normalizeOrigin(trimmed, 'ALLOWED_ORIGINS');
      const parsed = new URL(origin);
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if (parsed.protocol === 'http:' && !isLocal) {
        continue;
      }
      allowedOrigins.add(origin);
    }
  }

  return { nodeEnv, isProduction, frontendUrl, allowedOrigins };
}

export function getMetaOAuthConfig(env: EnvSource = process.env): MetaOAuthConfig {
  const base = getBaseConfig(env);
  const vars = requireVars(env, [
    'META_APP_ID',
    'META_APP_SECRET',
    'META_GRAPH_API_VERSION',
    'OAUTH_STATE_SECRET',
  ]);

  if (vars.OAUTH_STATE_SECRET.length < MIN_SECRET_LENGTH) {
    throw new ConfigError(
      `OAUTH_STATE_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
      ['OAUTH_STATE_SECRET']
    );
  }

  if (vars.OAUTH_STATE_SECRET === vars.META_APP_SECRET) {
    throw new ConfigError(
      'OAUTH_STATE_SECRET must be a dedicated secret distinct from META_APP_SECRET',
      ['OAUTH_STATE_SECRET']
    );
  }

  const rawRedirect = readNonEmpty(env, 'META_REDIRECT_URI') ?? DEFAULT_REDIRECT_URI;
  const parsedRedirect = new URL(rawRedirect);
  requireHttpsInProduction(parsedRedirect.toString(), 'META_REDIRECT_URI', base.isProduction);

  if (!GRAPH_VERSION_REGEX.test(vars.META_GRAPH_API_VERSION)) {
    throw new ConfigError('META_GRAPH_API_VERSION must match format vXX.X (e.g. v21.0)', [
      'META_GRAPH_API_VERSION',
    ]);
  }

  const rawDatabaseUrl = readNonEmpty(env, 'DATABASE_URL');
  const databaseUrl = rawDatabaseUrl ? validateDatabaseUrl(rawDatabaseUrl) : undefined;
  const rawEncryptionKey = readNonEmpty(env, 'TOKEN_ENCRYPTION_KEY');
  const tokenEncryptionKey = rawEncryptionKey
    ? validateTokenEncryptionKey(rawEncryptionKey)
    : undefined;

  const metaOAuthConfigId = readNonEmpty(env, 'META_OAUTH_CONFIG_ID');
  const metaCoexistenceConfigId = readNonEmpty(env, 'META_COEXISTENCE_CONFIG_ID');

  const rawSignupMode = readNonEmpty(env, 'META_EMBEDDED_SIGNUP_MODE')?.toLowerCase();
  if (rawSignupMode && rawSignupMode !== 'coexistence' && rawSignupMode !== 'standard') {
    throw new ConfigError('META_EMBEDDED_SIGNUP_MODE must be either "coexistence" or "standard"', [
      'META_EMBEDDED_SIGNUP_MODE',
    ]);
  }
  const metaEmbeddedSignupMode: MetaEmbeddedSignupMode =
    rawSignupMode === 'standard' ? 'standard' : 'coexistence';

  const rawSignupVersion = readNonEmpty(env, 'META_EMBEDDED_SIGNUP_VERSION')?.toLowerCase();
  if (rawSignupVersion && rawSignupVersion !== 'v5' && rawSignupVersion !== 'v4') {
    throw new ConfigError('META_EMBEDDED_SIGNUP_VERSION must be either "v5" or "v4"', [
      'META_EMBEDDED_SIGNUP_VERSION',
    ]);
  }
  const metaEmbeddedSignupVersion: MetaEmbeddedSignupVersion =
    rawSignupVersion === 'v4' ? 'v4' : 'v5';

  return {
    ...base,
    metaAppId: vars.META_APP_ID,
    metaAppSecret: vars.META_APP_SECRET,
    metaRedirectUri: parsedRedirect.toString(),
    metaGraphApiVersion: vars.META_GRAPH_API_VERSION,
    oauthStateSecret: vars.OAUTH_STATE_SECRET,
    ...(metaOAuthConfigId ? { metaOAuthConfigId } : {}),
    ...(metaCoexistenceConfigId ? { metaCoexistenceConfigId } : {}),
    metaEmbeddedSignupMode,
    metaEmbeddedSignupVersion,
    databaseUrl,
    tokenEncryptionKey,
  };
}

export function getWebhookVerifyConfig(env: EnvSource = process.env): MetaWebhookVerifyConfig {
  const base = getBaseConfig(env);
  const vars = requireVars(env, ['META_WEBHOOK_VERIFY_TOKEN']);
  return {
    ...base,
    metaWebhookVerifyToken: vars.META_WEBHOOK_VERIFY_TOKEN,
  };
}

export function getWebhookEventConfig(env: EnvSource = process.env): MetaWebhookEventConfig {
  const base = getBaseConfig(env);
  const vars = requireVars(env, ['META_APP_SECRET']);

  const graphVersion = readNonEmpty(env, 'META_GRAPH_API_VERSION') ?? DEFAULT_GRAPH_API_VERSION;
  if (!GRAPH_VERSION_REGEX.test(graphVersion)) {
    throw new ConfigError('META_GRAPH_API_VERSION must match format vXX.X (e.g. v21.0)', [
      'META_GRAPH_API_VERSION',
    ]);
  }

  const rawDatabaseUrl = readNonEmpty(env, 'DATABASE_URL');
  const databaseUrl = rawDatabaseUrl ? validateDatabaseUrl(rawDatabaseUrl) : undefined;
  const rawEncryptionKey = readNonEmpty(env, 'TOKEN_ENCRYPTION_KEY');
  const tokenEncryptionKey = rawEncryptionKey
    ? validateTokenEncryptionKey(rawEncryptionKey)
    : undefined;

  const queueWebhookUrl = readNonEmpty(env, 'WHATSAPP_QUEUE_WEBHOOK_URL');
  if (queueWebhookUrl) {
    normalizeOrigin(queueWebhookUrl, 'WHATSAPP_QUEUE_WEBHOOK_URL');
    requireHttpsInProduction(queueWebhookUrl, 'WHATSAPP_QUEUE_WEBHOOK_URL', base.isProduction);
  }

  const queueSecret = readNonEmpty(env, 'WHATSAPP_QUEUE_SECRET');
  if (queueWebhookUrl && !queueSecret) {
    throw new ConfigError(
      'WHATSAPP_QUEUE_SECRET is required when WHATSAPP_QUEUE_WEBHOOK_URL is configured',
      ['WHATSAPP_QUEUE_SECRET']
    );
  }

  return {
    ...base,
    metaAppSecret: vars.META_APP_SECRET,
    metaGraphApiVersion: graphVersion,
    databaseUrl,
    tokenEncryptionKey,
    queueWebhookUrl,
    queueSecret,
  };
}

export function getGeminiConfig(env: EnvSource = process.env): GeminiRuntimeConfig | null {
  const apiKey = readNonEmpty(env, 'GEMINI_API_KEY');
  if (!apiKey) {
    return null;
  }

  const model = readNonEmpty(env, 'GEMINI_MODEL') ?? DEFAULT_GEMINI_MODEL;
  const systemInstruction =
    readNonEmpty(env, 'GEMINI_SYSTEM_INSTRUCTION') ?? DEFAULT_WHATSAPP_SYSTEM_INSTRUCTION;

  const rawTimeout = Number(readNonEmpty(env, 'GEMINI_TIMEOUT_MS') ?? DEFAULT_GEMINI_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(Math.max(Math.trunc(rawTimeout), 1_000), 20_000)
    : DEFAULT_GEMINI_TIMEOUT_MS;

  return {
    apiKey,
    model,
    systemInstruction,
    timeoutMs,
    maxRetries: 1,
  };
}

export interface ReadinessChecks {
  databaseConfigured: boolean;
  encryptionKeyValid: boolean;
  metaOAuthConfigured: boolean;
  metaWebhookConfigured: boolean;
  geminiConfigured: boolean;
  queueWorkerConfigured: boolean;
}

export function evaluateReadinessConfig(env: EnvSource = process.env): ReadinessChecks {
  let databaseConfigured = false;
  const rawDb = readNonEmpty(env, 'DATABASE_URL');
  if (rawDb) {
    try {
      validateDatabaseUrl(rawDb);
      databaseConfigured = true;
    } catch {
      databaseConfigured = false;
    }
  }

  let encryptionKeyValid = false;
  const rawEnc = readNonEmpty(env, 'TOKEN_ENCRYPTION_KEY');
  if (rawEnc) {
    try {
      validateTokenEncryptionKey(rawEnc);
      encryptionKeyValid = true;
    } catch {
      encryptionKeyValid = false;
    }
  }

  let metaOAuthConfigured = false;
  try {
    getMetaOAuthConfig(env);
    metaOAuthConfigured = true;
  } catch {
    metaOAuthConfigured = false;
  }

  let metaWebhookConfigured = false;
  try {
    getWebhookVerifyConfig(env);
    getWebhookEventConfig(env);
    metaWebhookConfigured = true;
  } catch {
    metaWebhookConfigured = false;
  }

  const geminiConfigured = Boolean(readNonEmpty(env, 'GEMINI_API_KEY'));
  const queueWorkerConfigured = Boolean(
    readNonEmpty(env, 'WHATSAPP_QUEUE_WEBHOOK_URL') && readNonEmpty(env, 'WHATSAPP_QUEUE_SECRET')
  );

  return {
    databaseConfigured,
    encryptionKeyValid,
    metaOAuthConfigured,
    metaWebhookConfigured,
    geminiConfigured,
    queueWorkerConfigured,
  };
}
