import crypto from 'node:crypto';

const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_HASH_REGEX = /^scrypt\$([0-9a-f]{32})\$([0-9a-f]{128})$/;

const JWT_HEADER_B64 = Buffer.from(
  JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
  'utf8',
).toString('base64url');

/**
 * Constant-time string comparison backed by SHA-256 digests + crypto.timingSafeEqual.
 * Prevents timing attacks and avoids RangeError on differing input lengths.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function isApprovalPasswordHash(value: string): boolean {
  return SCRYPT_HASH_REGEX.test(value);
}

export function hashApprovalPassword(plaintext: string): string {
  const salt = crypto.randomBytes(SCRYPT_SALT_BYTES).toString('hex');
  const derived = crypto.scryptSync(plaintext, salt, SCRYPT_KEY_LENGTH).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyApprovalPasswordHash(candidatePassword: string, storedValue: string): boolean {
  const match = SCRYPT_HASH_REGEX.exec(storedValue);
  if (!match) {
    return timingSafeEqualString(candidatePassword, storedValue);
  }
  const [, salt, expectedHex] = match;
  const derived = crypto.scryptSync(candidatePassword, salt, SCRYPT_KEY_LENGTH);
  const expected = Buffer.from(expectedHex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

export function generateRandomHex(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function generateRandomBase64Url(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function generateUuid(): string {
  return crypto.randomUUID();
}

export function sha256Base64Url(input: string, encoding: BufferEncoding = 'utf8'): string {
  return crypto.createHash('sha256').update(input, encoding).digest('base64url');
}

/**
 * Signs a JSON payload using HMAC-SHA256 in compact JWT format.
 */
export function signHs256Jwt<T extends object>(payload: T, secret: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest('base64url');
  return `${signingInput}.${signature}`;
}

/**
 * Verifies an HS256 JWT signature and decodes its JSON object payload.
 * Returns null if malformed, signature verification fails, or algorithm is not HS256.
 */
export function verifyHs256Jwt<T = Record<string, unknown>>(token: string, secret: string): T | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) {
    return null;
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest('base64url');

  if (!timingSafeEqualString(signatureB64, expectedSig)) {
    return null;
  }

  try {
    const header = JSON.parse(
      Buffer.from(headerB64, 'base64url').toString('utf8'),
    ) as { alg?: unknown };
    if (header.alg !== 'HS256') {
      return null;
    }

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as unknown;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null;
    }

    return payload as T;
  } catch {
    return null;
  }
}
