import * as LocalAuthentication from 'expo-local-authentication';
import * as SecureStore from 'expo-secure-store';

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

export async function isBiometricAvailable(): Promise<boolean> {
  const hasHardware = await LocalAuthentication.hasHardwareAsync();
  if (!hasHardware) return false;
  const isEnrolled = await LocalAuthentication.isEnrolledAsync();
  return isEnrolled;
}

export async function authenticateBiometric(reason: string): Promise<boolean> {
  const result = await LocalAuthentication.authenticateAsync({
    promptMessage: reason,
    fallbackLabel: '',
    disableDeviceFallback: true,
  });
  return result.success;
}

function biometricKeyAlias(journalId: string): string {
  return `canto_bio_key_${journalId}`;
}

export async function storeBiometricKey(journalId: string, key: Uint8Array): Promise<void> {
  try {
    await SecureStore.setItemAsync(biometricKeyAlias(journalId), bytesToHex(key), {
      requireAuthentication: true,
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  } catch {
    // requireAuthentication may not be supported on all platforms — silently fail
  }
}

export async function getBiometricKey(journalId: string): Promise<Uint8Array | null> {
  try {
    const hex = await SecureStore.getItemAsync(biometricKeyAlias(journalId), {
      requireAuthentication: true,
    });
    if (!hex) return null;
    return hexToBytes(hex);
  } catch {
    return null;
  }
}

export async function clearBiometricKey(journalId: string): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(biometricKeyAlias(journalId));
  } catch {
    // ignore
  }
}
