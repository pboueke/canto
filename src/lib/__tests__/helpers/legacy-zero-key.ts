import { aesEncryptAsync, AESEncryptionKey } from 'expo-crypto';
import { uint8ToBase64 } from '@/lib/encryption/utils';

const textEncoder = new TextEncoder();

/**
 * Test-only fixture helper: simulates Canto <= 0.20.0 persisting a record
 * encrypted under an auto-locked all-zero AES-256 key. Production
 * `aesGcmEncrypt` intentionally rejects all-zero keys.
 */
export async function encryptWithLegacyZeroKey(plaintext: string): Promise<string> {
  const zeroKey = await AESEncryptionKey.import(new Uint8Array(32));
  const sealed = await aesEncryptAsync(textEncoder.encode(plaintext), zeroKey);
  const combined = await sealed.combined();
  return uint8ToBase64(combined);
}
