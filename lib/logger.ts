export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

const SENSITIVE_KEY_PATTERN =
  /^(.*?(secret|token|password|authorization|cookie|signature|api_?key|encryption_?key|database_url|client_secret|code|phone|from|wa_id|sender|recipient|profile_?name|email|message_?body|text_?body|inbound_?text|reply_?text|prompt|system_?instruction|contacts).*)$/i;

const TOKEN_VALUE_PATTERNS = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /EA[A-Za-z0-9]{16,}/g,
  /AIza[0-9A-Za-z\-_]{20,}/g,
  /postgres(?:ql)?:\/\/[^\s'"]+/gi,
  /([?&](?:code|access_token|client_secret|hub\.verify_token)=)[^&\s]+/gi,
];

export function redactString(input: string): string {
  let output = input;
  for (const pattern of TOKEN_VALUE_PATTERNS) {
    output = output.replace(pattern, (_match, prefix?: string) =>
      prefix ? `${prefix}[REDACTED]` : '[REDACTED]'
    );
  }
  return output;
}

export function sanitizeLogMeta(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 5) return '[TRUNCATED]';

  if (typeof value === 'string') {
    return redactString(value);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
    };
  }

  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogMeta(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeLogMeta(val, depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

export interface Logger {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
  error: (event: string, meta?: Record<string, unknown>) => void;
  debug: (event: string, meta?: Record<string, unknown>) => void;
}

function writeLog(
  level: LogLevel,
  event: string,
  requestId: string,
  meta?: Record<string, unknown>
): void {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: 'aivarsh-api',
    requestId,
    event,
    ...(meta ? { meta: sanitizeLogMeta(meta) } : {}),
  };

  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function createLogger(requestId: string): Logger {
  return {
    info: (event, meta) => writeLog('info', event, requestId, meta),
    warn: (event, meta) => writeLog('warn', event, requestId, meta),
    error: (event, meta) => writeLog('error', event, requestId, meta),
    debug: (event, meta) => writeLog('debug', event, requestId, meta),
  };
}
