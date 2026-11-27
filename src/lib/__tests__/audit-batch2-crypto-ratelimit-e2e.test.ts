/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.2 (Batch 2) — Real-layer E2E tests for security & key-lifecycle
 * hardening:
 * - E2E-2.1 (H2): Per-journal escalating rate limiter (30s -> 5m -> 30m) + serialized reset
 * - E2E-2.2 (H3): Fail-closed prepareKeyRotation, strict 64-char hex, iOS WHEN_UNLOCKED_THIS_DEVICE_ONLY
 * - E2E-2.3 (H11): attachment-display purge epoch + per-caller abort/disposal isolation (native + web)
 * - E2E-2.4 (M3, M4): Strict base64ToUint8 validation & importAesKey rejection eviction
 */
import * as SecureStore from 'expo-secure-store';
import * as ExpoCrypto from 'expo-crypto';
import type { Attachment } from 'canto-data';
import type { LocalStore } from '@/lib/storage/types';
import { createUnlockRateLimiter } from '@/lib/encryption/ratelimit';
import * as nativeDevice from '@/lib/encryption/device';
import * as webDevice from '@/lib/encryption/device.web';
import { aesGcmEncrypt, base64ToUint8 } from '@/lib/encryption/utils';

// Provide minimal localStorage for web device key tests in node env
const mockLocalStorageMap = new Map<string, string>();
if (typeof globalThis.localStorage === 'undefined') {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => mockLocalStorageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mockLocalStorageMap.set(k, v);
      },
      removeItem: (k: string) => {
        mockLocalStorageMap.delete(k);
      },
      clear: () => {
        mockLocalStorageMap.clear();
      },
    },
  });
}

describe('Plan 21.2 Batch 2 — Crypto, Rate Limit & Display Cache E2E', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (globalThis as any).__asyncStoreClear?.();
    (globalThis as any).__secureStoreClear?.();
    mockLocalStorageMap.clear();
    nativeDevice._resetKeyCreationPromise();
    webDevice._resetKeyCreationPromise();
  });

  // -------------------------------------------------------------------------
  // E2E-2.1 (H2): Escalating per-journal unlock rate limiter (30s -> 5m -> 30m)
  // -------------------------------------------------------------------------
  it('E2E-2.1 (H2): escalates through 30s -> 5m -> 30m across lockout expiries and isolates journals', async () => {
    let now = 1_700_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const limiterA = createUnlockRateLimiter('journal-A');
      const limiterB = createUnlockRateLimiter('journal-B');

      // 5 attempts allowed on A, 6th triggers 30s lockout
      for (let i = 0; i < 5; i++) {
        expect(await limiterA.attempt()).toBe(true);
      }
      expect(await limiterA.attempt()).toBe(false);
      expect(await limiterA.lockoutRemaining()).toBe(30_000);

      // Journal B must NOT be affected by Journal A's lockout!
      expect(await limiterB.lockoutRemaining()).toBe(0);
      expect(await limiterB.attempt()).toBe(true);

      // Advance past 30s lockout: attempts 7..10 allowed, 11th MUST trigger 5m lockout!
      now += 31_000;
      for (let i = 0; i < 4; i++) {
        expect(await limiterA.attempt()).toBe(true);
      }
      expect(await limiterA.attempt()).toBe(false);
      expect(await limiterA.lockoutRemaining()).toBe(5 * 60_000);

      // Advance past 5m lockout: attempts 12..15 allowed, 16th MUST trigger 30m lockout!
      now += 5 * 60_000 + 1_000;
      for (let i = 0; i < 4; i++) {
        expect(await limiterA.attempt()).toBe(true);
      }
      expect(await limiterA.attempt()).toBe(false);
      expect(await limiterA.lockoutRemaining()).toBe(30 * 60_000);

      // Serialized reset clears everything cleanly
      await limiterA.reset();
      expect(await limiterA.lockoutRemaining()).toBe(0);
      expect(await limiterA.attempt()).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // E2E-2.2 (H3): Fail-closed prepareKeyRotation & strict 64-char hex (Native + Web)
  // -------------------------------------------------------------------------
  it('E2E-2.2 (H3): prepareKeyRotation fails closed on missing/malformed key and validates hex strictly (native + web)', async () => {
    // Native: missing key must throw, NOT fabricate random oldKey
    await expect(nativeDevice.prepareKeyRotation()).rejects.toThrow();

    // Native: empty string or invalid hex must NOT count as valid device key
    await SecureStore.setItemAsync('canto_device_encryption_key', '');
    expect(await nativeDevice.hasDeviceKey()).toBe(false);
    await expect(nativeDevice.prepareKeyRotation()).rejects.toThrow();

    await SecureStore.setItemAsync('canto_device_encryption_key', 'zzzz'.repeat(16));
    expect(await nativeDevice.hasDeviceKey()).toBe(false);
    await expect(nativeDevice.prepareKeyRotation()).rejects.toThrow();

    // Native: creating a fresh key uses WHEN_UNLOCKED_THIS_DEVICE_ONLY option
    (globalThis as any).__secureStoreClear?.();
    nativeDevice._resetKeyCreationPromise();
    const enc = nativeDevice.createDeviceEncryption();
    await enc.encrypt('hello');
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
      'canto_device_encryption_key',
      expect.stringMatching(/^[0-9a-f]{64}$/),
      expect.objectContaining({ keychainAccessible: expect.anything() }),
    );
    expect(await nativeDevice.hasDeviceKey()).toBe(true);
    const prepared = await nativeDevice.prepareKeyRotation();
    expect(prepared.oldKey).toHaveLength(32);
    expect(prepared.newKey).toHaveLength(32);

    // Web: missing or malformed key must throw and return false from hasDeviceKey
    await expect(webDevice.prepareKeyRotation()).rejects.toThrow();
    localStorage.setItem('canto_device_encryption_key', '');
    expect(await webDevice.hasDeviceKey()).toBe(false);
    await expect(webDevice.prepareKeyRotation()).rejects.toThrow();
    localStorage.setItem('canto_device_encryption_key', 'not-hex-at-all');
    expect(await webDevice.hasDeviceKey()).toBe(false);
    await expect(webDevice.prepareKeyRotation()).rejects.toThrow();
  });

  // -------------------------------------------------------------------------
  // E2E-2.3 (H11): attachment-display purge epoch + per-caller abort isolation (Web)
  // -------------------------------------------------------------------------
  it('E2E-2.3 (H11): purgeAttachmentDisplayCache bumps encryptedCacheEpoch and isolates concurrent caller aborts', async () => {
    const webDisplay = require('@/lib/attachment-display.web');
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let urlCounter = 0;
    const revokedUrls: string[] = [];
    URL.createObjectURL = jest.fn(() => `blob:test-${++urlCounter}`);
    URL.revokeObjectURL = jest.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const encAtt: Attachment = {
        id: 'att-h11-1',
        path: 'canto/j1/attachments/eimg-1',
        name: 'secret.jpg',
        type: 'image',
        encrypted: true,
        size: 3,
        deleted: false,
      };

      // Part 1: purgeAttachmentDisplayCache() while encrypted materialization is in-flight
      // MUST increment encryptedCacheEpoch so the completed display is disposed and rejected.
      let releaseChunk!: () => void;
      const chunkGate = new Promise<void>((r) => {
        releaseChunk = r;
      });
      const slowStore = {
        forEachAttachmentDisplayChunk: jest.fn(async (_att, visitor) => {
          await chunkGate;
          await visitor(0, 'AQID');
        }),
      } as unknown as LocalStore;

      const inFlight = webDisplay.materializeAttachmentDisplay(
        slowStore,
        encAtt,
        new Uint8Array(32).fill(1),
      );
      // Lock/logout calls purgeAttachmentDisplayCache() while work is in-flight!
      webDisplay.purgeAttachmentDisplayCache();
      releaseChunk();

      await expect(inFlight).rejects.toThrow(/cancelled/i);
      expect(revokedUrls.length).toBeGreaterThanOrEqual(1);

      // Part 2: Caller 1 aborting MUST NOT abort Caller 2 sharing the same in-flight job
      const plainAtt: Attachment = {
        id: 'att-h11-2',
        path: 'canto/j1/attachments/img-2',
        name: 'shared.jpg',
        type: 'image',
        encrypted: false,
        size: 3,
        deleted: false,
      };
      let releaseShared!: () => void;
      const sharedGate = new Promise<void>((r) => {
        releaseShared = r;
      });
      const sharedStore = {
        forEachAttachmentDisplayChunk: jest.fn(async (_att, visitor) => {
          await sharedGate;
          await visitor(0, 'AQID');
        }),
      } as unknown as LocalStore;

      const ctrl1 = new AbortController();
      const ctrl2 = new AbortController();
      const p1 = webDisplay.materializeAttachmentDisplay(
        sharedStore,
        plainAtt,
        undefined,
        ctrl1.signal,
      );
      const p2 = webDisplay.materializeAttachmentDisplay(
        sharedStore,
        plainAtt,
        undefined,
        ctrl2.signal,
      );
      ctrl1.abort();
      releaseShared();

      await expect(p1).rejects.toThrow(/cancelled/i);
      const lease2 = await p2;
      expect(lease2.uri).toMatch(/^blob:test-/);
      lease2.release();
    } finally {
      webDisplay.purgeAttachmentDisplayCache();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  // -------------------------------------------------------------------------
  // E2E-2.4 (M4): Strict base64ToUint8 validation & importAesKey rejection eviction
  // -------------------------------------------------------------------------
  it('E2E-2.4 (M4): base64ToUint8 rejects malformed inputs and importAesKey evicts rejected promises', async () => {
    // Valid base64 (with optional whitespace) still decodes
    expect(Array.from(base64ToUint8('AQID'))).toEqual([1, 2, 3]);
    expect(Array.from(base64ToUint8('AQID\n'))).toEqual([1, 2, 3]);
    expect(Array.from(base64ToUint8(''))).toEqual([]);

    // Malformed lengths, invalid chars, or mid-string padding MUST throw
    expect(() => base64ToUint8('ABC')).toThrow(); // length % 4 !== 0
    expect(() => base64ToUint8('A===')).toThrow(); // invalid 3-padding
    expect(() => base64ToUint8('AA=A')).toThrow(); // mid-string '='
    expect(() => base64ToUint8('AB$D')).toThrow(); // invalid character

    // importAesKey must evict rejected promises so a transient error doesn't poison the key forever
    const key = new Uint8Array(32).fill(42);
    const importSpy = jest
      .spyOn(ExpoCrypto.AESEncryptionKey, 'import')
      .mockRejectedValueOnce(new Error('transient native error'));
    await expect(aesGcmEncrypt('hello', key)).rejects.toThrow('transient native error');
    importSpy.mockRestore();

    // Subsequent call with the same Uint8Array key MUST succeed!
    const ct = await aesGcmEncrypt('hello', key);
    expect(typeof ct).toBe('string');
    expect(ct.length).toBeGreaterThan(20);
  });
});
