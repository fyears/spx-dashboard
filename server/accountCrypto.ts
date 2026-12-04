/**
 * Pure Web-Standards cryptographic utilities for account authentication
 * (PBKDF2-SHA256) and credential encryption at rest (AES-256-GCM).
 * Works identically in Cloudflare Workers, Durable Objects, and Node 22+.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const PBKDF2_ITERATIONS = 100_000;
const DUMMY_PBKDF2_HASH =
  'pbkdf2$100000$000102030405060708090a0b0c0d0e0f$0000000000000000000000000000000000000000000000000000000000000000';

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function derivePbkdf2Bits(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const saltCopy = new Uint8Array(salt.byteLength);
  saltCopy.set(salt);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: saltCopy,
      iterations,
    },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * Hashes a password with PBKDF2-SHA256 (`pbkdf2$100000$<saltHex>$<hashHex>`).
 */
export async function hashPassword(password: string, iterations = PBKDF2_ITERATIONS): Promise<string> {
  if (!password) {
    throw new Error('Password must not be empty');
  }
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const derived = await derivePbkdf2Bits(password, salt, iterations);
  return `pbkdf2$${iterations}$${bytesToHex(salt)}$${bytesToHex(derived)}`;
}

/**
 * Verifies a plaintext password against a stored `pbkdf2$...` hash in constant time.
 */
export async function verifyPasswordHash(
  password: string,
  storedHash: string | null | undefined,
): Promise<boolean> {
  if (!password) return false;
  const target = storedHash && storedHash.startsWith('pbkdf2$') ? storedHash : DUMMY_PBKDF2_HASH;
  const parts = target.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  const salt = hexToBytes(parts[2] ?? '');
  const expected = hexToBytes(parts[3] ?? '');
  if (
    !Number.isInteger(iterations) ||
    iterations < 10_000 ||
    iterations > 500_000 ||
    !salt ||
    !expected
  ) {
    return false;
  }
  const derived = await derivePbkdf2Bits(password, salt, iterations);
  const ok = timingSafeEqual(derived, expected);
  return Boolean(storedHash && storedHash.startsWith('pbkdf2$')) && ok;
}

async function importAesKey(masterSecret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`spx-account-enc-v1:${masterSecret}`),
  );
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, usages);
}

/**
 * Encrypts sensitive user credentials (`v1:<ivHex>:<cipherHex>`) using AES-256-GCM.
 */
export async function encryptSecret(plaintext: string, masterSecret: string): Promise<string> {
  const secret = masterSecret.trim();
  if (!secret) {
    throw new Error('Master encryption secret is required');
  }
  const key = await importAesKey(secret, ['encrypt']);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ivCopy = new Uint8Array(iv.byteLength);
  ivCopy.set(iv);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: ivCopy },
    key,
    encoder.encode(plaintext),
  );
  return `v1:${bytesToHex(iv)}:${bytesToHex(new Uint8Array(ciphertext))}`;
}

/**
 * Decrypts AES-256-GCM credential payloads (`v1:<ivHex>:<cipherHex>`).
 * Returns `null` when input is empty, invalid, or decrypted under a mismatched secret.
 */
export async function decryptSecret(
  encoded: string | null | undefined,
  masterSecret: string,
): Promise<string | null> {
  if (!encoded || !masterSecret.trim()) return null;
  const parts = encoded.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const iv = hexToBytes(parts[1] ?? '');
  const cipher = hexToBytes(parts[2] ?? '');
  if (!iv || iv.length !== 12 || !cipher || cipher.length === 0) return null;
  try {
    const key = await importAesKey(masterSecret.trim(), ['decrypt']);
    const ivCopy = new Uint8Array(iv.byteLength);
    ivCopy.set(iv);
    const cipherCopy = new Uint8Array(cipher.byteLength);
    cipherCopy.set(cipher);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivCopy },
      key,
      cipherCopy,
    );
    return decoder.decode(plainBuf);
  } catch {
    return null;
  }
}

export function maskApiKeyHint(key: string | null | undefined): string | null {
  const trimmed = key?.trim() ?? '';
  if (!trimmed) return null;
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}
