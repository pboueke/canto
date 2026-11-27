import type { EncryptionProvider } from './types';
import { aesGcmEncrypt, aesGcmDecrypt, releaseAndZeroAesKey } from './utils';

function getRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

function isValidKeyHex(value: string | null): value is string {
  return typeof value === 'string' && HEX_64_RE.test(value);
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error('Invalid hex-encoded device key');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

const DEVICE_KEY_ALIAS = 'canto_device_encryption_key';
const PREVIOUS_DEVICE_KEY_ALIAS = 'canto_device_encryption_previous_key';

if (typeof window !== 'undefined') {
  console.warn(
    '[Canto] Web platform: device encryption key is stored in localStorage. ' +
      'This is less secure than native keychain storage. ' +
      'Use password-protected journals for sensitive data.',
  );
}

let keyCreationPromise: Promise<Uint8Array> | null = null;

async function getOrCreateDeviceKey(): Promise<Uint8Array> {
  if (!keyCreationPromise) {
    keyCreationPromise = (async () => {
      const existing = localStorage.getItem(DEVICE_KEY_ALIAS);
      if (existing !== null) {
        if (!isValidKeyHex(existing)) {
          throw new Error('Stored device encryption key is malformed');
        }
        return hexToBytes(existing);
      }

      const key = getRandomBytes(32);
      localStorage.setItem(DEVICE_KEY_ALIAS, bytesToHex(key));
      return key;
    })().catch((err) => {
      keyCreationPromise = null;
      throw err;
    });
  }
  return keyCreationPromise;
}

/**
 * Keyless probe: does a durable device key already exist? Never creates one.
 * The bootstrap gate uses this to distinguish a fresh install from a populated
 * library whose key is unavailable — the latter must never be treated as a
 * new-library signal or overwritten by a freshly generated key.
 */
export async function hasDeviceKey(): Promise<boolean> {
  return isValidKeyHex(localStorage.getItem(DEVICE_KEY_ALIAS));
}

/**
 * Keyless probe: is a previous device key pending from an interrupted
 * rotation? beginKeyRotation persists the fallback before the current alias,
 * so the current key can be absent while the previous key is still durable.
 */
export async function hasPendingPreviousDeviceKey(): Promise<boolean> {
  return isValidKeyHex(localStorage.getItem(PREVIOUS_DEVICE_KEY_ALIAS));
}

/** Generate a new device key without persisting it. Call commitKeyRotation() after re-encryption succeeds. */
export async function prepareKeyRotation(): Promise<{ oldKey: Uint8Array; newKey: Uint8Array }> {
  const existingHex = localStorage.getItem(DEVICE_KEY_ALIAS);
  if (!isValidKeyHex(existingHex)) {
    throw new Error('Cannot rotate device key: existing device key is missing or invalid');
  }
  const oldKey = hexToBytes(existingHex);
  const newKey = getRandomBytes(32);
  return { oldKey, newKey };
}

/** Persist a fallback key before the staged storage transaction can commit. Call abortKeyRotation if staging fails. */
export async function beginKeyRotation(oldKey: Uint8Array, newKey: Uint8Array): Promise<void> {
  localStorage.setItem(PREVIOUS_DEVICE_KEY_ALIAS, bytesToHex(oldKey));
  localStorage.setItem(DEVICE_KEY_ALIAS, bytesToHex(newKey));
  keyCreationPromise = null;
}

/** Restore the old key when data staging did not reach its durable commit point. */
export async function abortKeyRotation(): Promise<void> {
  const previous = localStorage.getItem(PREVIOUS_DEVICE_KEY_ALIAS);
  if (isValidKeyHex(previous)) localStorage.setItem(DEVICE_KEY_ALIAS, previous);
  localStorage.removeItem(PREVIOUS_DEVICE_KEY_ALIAS);
  keyCreationPromise = null;
}

/**
 * Resolve a restart between beginKeyRotation and the storage commit marker.
 * Without the marker, restore the prior key before a retry can overwrite the
 * only key that decrypts the old committed data.
 */
export async function recoverKeyRotation(completed: boolean): Promise<void> {
  const previous = localStorage.getItem(PREVIOUS_DEVICE_KEY_ALIAS);
  if (!isValidKeyHex(previous)) return;
  if (completed) {
    await finalizeCompletedKeyRotation();
  } else {
    await abortKeyRotation();
  }
}

/** Finalize a completed data transaction and discard the fallback key. */
export async function commitKeyRotation(newKey: Uint8Array): Promise<void> {
  localStorage.setItem(DEVICE_KEY_ALIAS, bytesToHex(newKey));
  await finalizeCompletedKeyRotation();
}

/**
 * Discard a fallback key only after LocalStore has durably proved that its
 * device-data transaction committed. This is idempotent so startup recovery
 * can safely retry across a crash between key finalization and marker cleanup.
 */
export async function finalizeCompletedKeyRotation(): Promise<void> {
  localStorage.removeItem(PREVIOUS_DEVICE_KEY_ALIAS);
  keyCreationPromise = null;
}

/** @internal Reset module-level state for testing only. */
export function _resetKeyCreationPromise(): void {
  keyCreationPromise = null;
}

export function createDeviceEncryption(): EncryptionProvider {
  let cachedKey: Uint8Array | null = null;

  async function getKey(): Promise<Uint8Array> {
    if (!cachedKey) {
      cachedKey = await getOrCreateDeviceKey();
    }
    return cachedKey;
  }

  return {
    async encrypt(plaintext: string): Promise<string> {
      const key = await getKey();
      return await aesGcmEncrypt(plaintext, key);
    },

    async decrypt(ciphertext: string): Promise<string> {
      const key = await getKey();
      try {
        return await aesGcmDecrypt(ciphertext, key);
      } catch (error) {
        const previous = localStorage.getItem(PREVIOUS_DEVICE_KEY_ALIAS);
        if (!isValidKeyHex(previous)) throw error;
        const previousKey = hexToBytes(previous);
        try {
          return await aesGcmDecrypt(ciphertext, previousKey);
        } finally {
          releaseAndZeroAesKey(previousKey);
        }
      }
    },

    clearKey(): void {
      if (cachedKey) {
        releaseAndZeroAesKey(cachedKey);
        cachedKey = null;
      }
      // Reset the module-level promise so the next getKey() re-reads from SecureStore
      keyCreationPromise = null;
    },
  };
}
