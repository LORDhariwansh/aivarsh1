import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

export interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
}

const AES_ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const AUTH_TAG_BYTES = 16;

export class EncryptionKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EncryptionKeyError';
  }
}

export class SecretDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretDecryptionError';
  }
}

/**
 * Parses a 256-bit (32-byte) encryption key from either 64-char hex or base64/base64url.
 */
export function parseEncryptionKey(rawKey: string): Buffer {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new EncryptionKeyError('TOKEN_ENCRYPTION_KEY must not be empty');
  }

  let decoded: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    decoded = Buffer.from(trimmed, 'hex');
  } else {
    const normalizedB64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    decoded = Buffer.from(normalizedB64, 'base64');
  }

  if (decoded.byteLength !== KEY_BYTES) {
    throw new EncryptionKeyError(
      'TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars or 32-byte base64)'
    );
  }

  return decoded;
}

/**
 * Encrypts a plaintext token using AES-256-GCM with an optional Additional Authenticated Data
 * context (e.g. `meta_whatsapp:<tenantId>`) to bind ciphertext to its tenant row.
 */
export function encryptSecret(
  plaintext: string,
  key: string | Buffer,
  options: { aad?: string; keyVersion?: number } = {}
): EncryptedSecret {
  if (!plaintext) {
    throw new Error('Cannot encrypt an empty secret');
  }

  const keyBytes = typeof key === 'string' ? parseEncryptionKey(key) : key;
  if (keyBytes.byteLength !== KEY_BYTES) {
    throw new EncryptionKeyError('Encryption key must be exactly 32 bytes');
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(AES_ALGORITHM, keyBytes, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });

  if (options.aad) {
    cipher.setAAD(Buffer.from(options.aad, 'utf8'));
  }

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    keyVersion: options.keyVersion ?? 1,
  };
}

/**
 * Decrypts AES-256-GCM ciphertext and verifies integrity + optional AAD tenant binding.
 */
export function decryptSecret(
  payload: Pick<EncryptedSecret, 'ciphertext' | 'iv' | 'authTag'>,
  key: string | Buffer,
  options: { aad?: string } = {}
): string {
  const keyBytes = typeof key === 'string' ? parseEncryptionKey(key) : key;
  if (keyBytes.byteLength !== KEY_BYTES) {
    throw new EncryptionKeyError('Decryption key must be exactly 32 bytes');
  }

  const iv = Buffer.from(payload.iv, 'base64');
  const authTag = Buffer.from(payload.authTag, 'base64');
  const ciphertext = Buffer.from(payload.ciphertext, 'base64');

  if (iv.byteLength !== IV_BYTES || authTag.byteLength !== AUTH_TAG_BYTES || ciphertext.byteLength === 0) {
    throw new SecretDecryptionError('Malformed encrypted secret envelope');
  }

  try {
    const decipher = createDecipheriv(AES_ALGORITHM, keyBytes, iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    if (options.aad) {
      decipher.setAAD(Buffer.from(options.aad, 'utf8'));
    }
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new SecretDecryptionError('Failed to authenticate or decrypt stored secret');
  }
}

/**
 * Produces a deterministic, non-reversible identifier hash so PII (such as phone numbers)
 * is never stored or logged in plaintext.
 */
export function hashPiiIdentifier(value: string, key?: string | Buffer): string {
  if (key) {
    return createHmac('sha256', key).update(value, 'utf8').digest('hex').slice(0, 32);
  }
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32);
}
