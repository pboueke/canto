import { aesEncryptAsync, aesDecryptAsync, AESEncryptionKey, AESSealedData } from 'expo-crypto';

function getRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Sync and device encryption reuse the same Uint8Array key for hundreds of
// bounded chunks. WebCrypto key import creates a native CryptoKey, so importing
// it for every chunk can grow renderer-owned memory while the JS heap remains
// flat. Weak keys preserve key lifecycle: clearing or releasing the Uint8Array
// also permits its imported CryptoKey to be collected.
const importedAesKeys = new WeakMap<Uint8Array, Promise<AESEncryptionKey>>();

/** Evict a native imported key before its mutable source bytes are cleared. */
export function releaseImportedAesKey(key: Uint8Array): void {
  importedAesKeys.delete(key);
}

/** Release the native key identity and then zero the source key material. */
export function releaseAndZeroAesKey(key: Uint8Array): void {
  releaseImportedAesKey(key);
  key.fill(0);
}

function importAesKey(key: Uint8Array): Promise<AESEncryptionKey> {
  let imported = importedAesKeys.get(key);
  if (!imported) {
    imported = AESEncryptionKey.import(key).catch((err) => {
      if (importedAesKeys.get(key) === imported) {
        importedAesKeys.delete(key);
      }
      throw err;
    });
    importedAesKeys.set(key, imported);
  }
  return imported;
}

/** Yield the JS thread so touch events and animations can be processed. */
const yieldThread = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const LEGACY_ZERO_KEY = new Uint8Array(32);

function assertNonZeroKey(key: Uint8Array): void {
  if (key.length !== 32) throw new Error(`Invalid AES key: expected 32 bytes, got ${key.length}`);
  if (!key.some((byte) => byte !== 0)) {
    throw new Error('Invalid AES key: all-zero key rejected');
  }
}

/**
 * Encrypt plaintext with AES-256-GCM.
 * Returns base64([12-byte nonce][ciphertext][16-byte GCM tag]).
 * A unique nonce is generated via CSPRNG for every call.
 */
export async function aesGcmEncrypt(plaintext: string, key: Uint8Array): Promise<string> {
  assertNonZeroKey(key);
  const aesKey = await importAesKey(key);
  const sealed = await aesEncryptAsync(textEncoder.encode(plaintext), aesKey);
  // Expo Crypto's Web `combined('base64')` encoder concatenates one character
  // per byte, creating excessive allocator high-water for each sync chunk.
  // Always request bytes and use Canto's bounded-part encoder instead.
  const combined = await sealed.combined();
  await yieldThread();
  return uint8ToBase64(combined);
}

/**
 * Decrypt base64([12-byte nonce][ciphertext][16-byte GCM tag]) with AES-256-GCM.
 * Throws if authentication fails (tampered data).
 */
export async function aesGcmDecrypt(ciphertext: string, key: Uint8Array): Promise<string> {
  assertNonZeroKey(key);
  if (ciphertext.length < Math.ceil((NONCE_LENGTH + TAG_LENGTH) / 3) * 4) {
    throw new Error('Invalid ciphertext: too short');
  }

  await yieldThread();
  // Canto persists the combined cipher payload as base64 text. Decode it here
  // so both Expo Crypto implementations receive the same raw byte format;
  // Android does not reliably deserialize the base64 string overload.
  const sealed = AESSealedData.fromCombined(base64ToUint8(ciphertext));
  const aesKey = await importAesKey(key);
  const result = await aesDecryptAsync(sealed, aesKey);

  await yieldThread();
  return textDecoder.decode(result);
}

/**
 * Read-only decryption helper exclusively for recovering Canto <= 0.20.0
 * records written under an auto-locked all-zero key. Never usable for writes.
 */
export async function aesGcmDecryptLegacyZeroKey(ciphertext: string): Promise<string> {
  if (ciphertext.length < Math.ceil((NONCE_LENGTH + TAG_LENGTH) / 3) * 4) {
    throw new Error('Invalid ciphertext: too short');
  }
  await yieldThread();
  const sealed = AESSealedData.fromCombined(base64ToUint8(ciphertext));
  const aesKey = await importAesKey(LEGACY_ZERO_KEY);
  const result = await aesDecryptAsync(sealed, aesKey);
  await yieldThread();
  return textDecoder.decode(result);
}

/**
 * Encrypt plaintext with AES-256-GCM, returning raw bytes.
 * Returns Uint8Array([12-byte nonce][ciphertext][16-byte GCM tag]).
 * Use this for binary storage (e.g. ZIP files) to avoid base64/string
 * round-trips that can be corrupted by JSZip compression on Hermes.
 */
export async function aesGcmEncryptBytes(plaintext: string, key: Uint8Array): Promise<Uint8Array> {
  assertNonZeroKey(key);
  const aesKey = await importAesKey(key);
  const sealed = await aesEncryptAsync(textEncoder.encode(plaintext), aesKey);
  const combined = await sealed.combined();
  await yieldThread();
  return combined;
}

/**
 * Decrypt raw bytes ([12-byte nonce][ciphertext][16-byte GCM tag]) with AES-256-GCM.
 * Counterpart to aesGcmEncryptBytes — operates on Uint8Array directly.
 */
export async function aesGcmDecryptBytes(data: Uint8Array, key: Uint8Array): Promise<string> {
  assertNonZeroKey(key);
  if (data.length < NONCE_LENGTH + TAG_LENGTH) {
    throw new Error('Invalid ciphertext: too short');
  }

  await yieldThread();
  const sealed = AESSealedData.fromCombined(data);
  const aesKey = await importAesKey(key);
  const result = await aesDecryptAsync(sealed, aesKey);

  await yieldThread();
  return textDecoder.decode(result);
}

/**
 * Generate a cryptographically random salt.
 */
export function generateSalt(length: number = 16): Uint8Array {
  return getRandomBytes(length);
}

/**
 * Generate a cryptographically random UUID v4 (RFC 4122).
 */
export function generateUUID(): string {
  const bytes = getRandomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 1
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(128);
B64_LOOKUP.fill(255);
for (let i = 0; i < B64.length; i++) B64_LOOKUP[B64.charCodeAt(i)] = i;

const BASE64_ENCODE_BLOCK_BYTES = 8_190; // divisible by three

/**
 * Encode bytes without building a binary string one character at a time for
 * the entire input. The final base64 result is required by legacy wire APIs,
 * but intermediate binary strings stay bounded to one small block.
 */
export function uint8ToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_ENCODE_BLOCK_BYTES) {
    const block = bytes.subarray(offset, offset + BASE64_ENCODE_BLOCK_BYTES);
    let binary = '';
    for (let index = 0; index < block.length; index++) {
      binary += String.fromCharCode(block[index]);
    }
    parts.push(btoa(binary));
  }
  return parts.join('');
}

export function base64ToUint8(base64: string): Uint8Array {
  // Strip only ASCII whitespace (newlines/spaces from PEM or line-wrapped payloads);
  // reject any other non-base64 character instead of silently truncating.
  const str = base64.replace(/[\r\n\t ]+/g, '');
  if (str.length === 0) return new Uint8Array(0);
  if (str.length % 4 !== 0) {
    throw new Error('Invalid base64 length');
  }

  let padding = 0;
  if (str.endsWith('==')) padding = 2;
  else if (str.endsWith('=')) padding = 1;

  // Reject any '=' padding appearing before the trailing padding position
  const firstPad = str.indexOf('=');
  if (firstPad !== -1 && firstPad < str.length - padding) {
    throw new Error('Invalid base64 padding');
  }

  const outLen = (str.length * 3) / 4 - padding;
  const out = new Uint8Array(outLen);

  let j = 0;
  for (let i = 0; i < str.length; i += 4) {
    const aCode = str.charCodeAt(i);
    const bCode = str.charCodeAt(i + 1);
    const cCode = str.charCodeAt(i + 2);
    const dCode = str.charCodeAt(i + 3);
    const a = aCode < 128 ? B64_LOOKUP[aCode] : 255;
    const b = bCode < 128 ? B64_LOOKUP[bCode] : 255;
    const isLast = i + 4 === str.length;
    const c = isLast && padding === 2 && cCode === 61 ? 0 : cCode < 128 ? B64_LOOKUP[cCode] : 255;
    const d = isLast && padding >= 1 && dCode === 61 ? 0 : dCode < 128 ? B64_LOOKUP[dCode] : 255;
    if ((a | b | c | d) & 0x80) {
      throw new Error('Invalid base64 character in input');
    }
    out[j++] = (a << 2) | (b >> 4);
    if (j < outLen) out[j++] = ((b & 15) << 4) | (c >> 2);
    if (j < outLen) out[j++] = ((c & 3) << 6) | d;
  }
  return out;
}
