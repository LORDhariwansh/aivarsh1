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
  frontendUrl: string;
  allowedOrigins: Set<string>;
}

export interface MetaOAuthConfig extends BaseRuntimeConfig {
  metaAppId: string;
  metaAppSecret: string;
  metaRedirectUri: string;
  metaGraphApiVersion: string;
  oauthStateSecret: string;
  metaOAuthConfigId?: string;
}

export interface MetaWebhookVerifyConfig extends BaseRuntimeConfig {
  metaWebhookVerifyToken: string;
}

export interface MetaWebhookEventConfig extends BaseRuntimeConfig {
  metaAppSecret: string;
  databaseUrl?: string;
}

const DEFAULT_FRONTEND_ORIGIN = 'https://www.aivarsh.in';
const DEFAULT_REDIRECT_URI = 'https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback';
const GRAPH_VERSION_REGEX = /^v\d+\.\d+$/;

function readNonEmpty(env: EnvSource, key: string): string | undefined {
  const val = env[key]?.trim();
  return val && val.length > 0 ? val : undefined;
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

function requireHttpsInProduction(urlStr: string, keyName: string, nodeEnv: string): void {
  const parsed = new URL(urlStr);
  const isLocalHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (nodeEnv === 'production' && parsed.protocol !== 'https:' && !isLocalHost) {
    throw new ConfigError(`${keyName} must use HTTPS in production`, [keyName]);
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
      // Block HTTP non-localhost origins from being trusted via env
      if (parsed.protocol === 'http:' && !isLocal) {
        continue;
      }
      allowedOrigins.add(origin);
    }
  }

  return { nodeEnv, frontendUrl, allowedOrigins };
}

export function getMetaOAuthConfig(env: EnvSource = process.env): MetaOAuthConfig {
  const base = getBaseConfig(env);
  const vars = requireVars(env, [
    'META_APP_ID',
    'META_APP_SECRET',
    'META_GRAPH_API_VERSION',
  ]);

  const rawRedirect = readNonEmpty(env, 'META_REDIRECT_URI') ?? DEFAULT_REDIRECT_URI;
  const parsedRedirect = new URL(rawRedirect);
  requireHttpsInProduction(parsedRedirect.toString(), 'META_REDIRECT_URI', base.nodeEnv);

  if (!GRAPH_VERSION_REGEX.test(vars.META_GRAPH_API_VERSION)) {
    throw new ConfigError('META_GRAPH_API_VERSION must match format vXX.X (e.g. v21.0)', [
      'META_GRAPH_API_VERSION',
    ]);
  }

  const oauthStateSecret = readNonEmpty(env, 'OAUTH_STATE_SECRET') ?? vars.META_APP_SECRET;
  const metaOAuthConfigId = readNonEmpty(env, 'META_OAUTH_CONFIG_ID');

  return {
    ...base,
    metaAppId: vars.META_APP_ID,
    metaAppSecret: vars.META_APP_SECRET,
    metaRedirectUri: parsedRedirect.toString(),
    metaGraphApiVersion: vars.META_GRAPH_API_VERSION,
    oauthStateSecret,
    ...(metaOAuthConfigId ? { metaOAuthConfigId } : {}),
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
  const databaseUrl = readNonEmpty(env, 'DATABASE_URL');

  if (databaseUrl) {
    try {
      new URL(databaseUrl);
    } catch {
      throw new ConfigError('DATABASE_URL is not a valid connection URL', ['DATABASE_URL']);
    }
  }

  return {
    ...base,
    metaAppSecret: vars.META_APP_SECRET,
    databaseUrl,
  };
}
