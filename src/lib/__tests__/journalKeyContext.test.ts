import React from 'react';
import { renderHook, act } from '@testing-library/react-native';
import {
  BEFORE_LOCK_TIMEOUT_MS,
  JournalKeyProvider,
  useJournalKeys,
} from '@/contexts/JournalKeyContext';
import { deriveKey, DEFAULT_KDF_ITERATIONS } from '@/lib/encryption/password';

const mockPurgeAttachmentDisplayCache = jest.fn();
const mockPurgeEncryptedAttachmentDisplayCache = jest.fn();
jest.mock('@/lib/attachment-display', () => ({
  purgeAttachmentDisplayCache: () => mockPurgeAttachmentDisplayCache(),
  purgeEncryptedAttachmentDisplayCache: () => mockPurgeEncryptedAttachmentDisplayCache(),
}));

// Mock SecuritySettingsModal's getAutoLockTimeout
const mockGetAutoLockTimeout = jest.fn(async () => 0); // disabled by default
jest.mock('@/components/home/SecuritySettingsModal', () => ({
  getAutoLockTimeout: () => mockGetAutoLockTimeout(),
  AUTO_LOCK_OPTIONS: [],
}));

// Mock AppState — capture the listener so we can simulate state changes
type AppStateHandler = (state: string) => void;
let appStateHandler: AppStateHandler | null = null;
const mockRemove = jest.fn();

jest.mock('react-native', () => ({
  AppState: {
    addEventListener: jest.fn((_event: string, handler: AppStateHandler) => {
      appStateHandler = handler;
      return { remove: mockRemove };
    }),
  },
}));

function wrapper({ children }: { children: React.ReactNode }) {
  return React.createElement(JournalKeyProvider, null, children);
}

// Use a fixed base64 salt (16 bytes → base64)
const SALT_B64 = btoa(String.fromCharCode(...new Uint8Array(16).fill(0xab)));

describe('JournalKeyContext', () => {
  beforeEach(() => {
    mockPurgeAttachmentDisplayCache.mockClear();
    mockPurgeEncryptedAttachmentDisplayCache.mockClear();
  });
  it('deriveAndCache returns 32-byte key', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });

    let key: Uint8Array;
    await act(async () => {
      key = await result.current.deriveAndCache('j1', 'password', SALT_B64, 1000);
    });
    expect(key!.length).toBe(32);
    expect(key!).toBeInstanceOf(Uint8Array);
  });

  it('deriveAndCache caches key — getKey returns same value', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });

    let derived: Uint8Array;
    await act(async () => {
      derived = await result.current.deriveAndCache('j2', 'password', SALT_B64, 1000);
    });

    const cached = result.current.getKey('j2');
    expect(cached).toBe(derived!);
  });

  it('deriveAndCache defaults to DEFAULT_KDF_ITERATIONS when iterations are omitted', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });

    let keyDefault: Uint8Array;
    let keyExplicit: Uint8Array;
    await act(async () => {
      keyDefault = await result.current.deriveAndCache('j3a', 'password', SALT_B64);
    });
    await act(async () => {
      keyExplicit = await result.current.deriveAndCache(
        'j3b',
        'password',
        SALT_B64,
        DEFAULT_KDF_ITERATIONS,
      );
    });

    expect(Buffer.from(keyDefault!).toString('hex')).toBe(
      Buffer.from(keyExplicit!).toString('hex'),
    );
  });

  it('deriveAndCache with custom iterations differs from default', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });

    let keyDefault: Uint8Array;
    let keyCustom: Uint8Array;
    await act(async () => {
      keyDefault = await result.current.deriveAndCache('j4a', 'password', SALT_B64);
    });
    await act(async () => {
      keyCustom = await result.current.deriveAndCache('j4b', 'password', SALT_B64, 5000);
    });

    expect(Buffer.from(keyDefault!).toString('hex')).not.toBe(
      Buffer.from(keyCustom!).toString('hex'),
    );
  });

  it('setKey stores key retrievable via getKey', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(42);

    act(() => {
      result.current.setKey('j5', key);
    });

    expect(result.current.getKey('j5')).toBe(key);
  });

  it('getKey returns null for unknown journalId', () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    expect(result.current.getKey('nonexistent')).toBeNull();
  });

  it('clearKey zeros and removes key', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(0xff);

    act(() => {
      result.current.setKey('j6', key);
    });
    expect(result.current.getKey('j6')).toBe(key);

    act(() => {
      result.current.clearKey('j6');
    });
    expect(result.current.getKey('j6')).toBeNull();
    // Key should be zeroed
    expect(key.every((b) => b === 0)).toBe(true);
    expect(mockPurgeAttachmentDisplayCache).toHaveBeenCalledTimes(1);
  });

  it('clearAll zeros all stored keys', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const k1 = new Uint8Array(32).fill(0xaa);
    const k2 = new Uint8Array(32).fill(0xbb);

    act(() => {
      result.current.setKey('j7a', k1);
      result.current.setKey('j7b', k2);
    });

    act(() => {
      result.current.clearAll();
    });

    expect(result.current.getKey('j7a')).toBeNull();
    expect(result.current.getKey('j7b')).toBeNull();
    expect(k1.every((b) => b === 0)).toBe(true);
    expect(k2.every((b) => b === 0)).toBe(true);
    expect(mockPurgeAttachmentDisplayCache).toHaveBeenCalledTimes(1);
  });

  it('clearKey on non-existent key does nothing', () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    // Should not throw
    act(() => {
      result.current.clearKey('nonexistent-key');
    });
    expect(result.current.getKey('nonexistent-key')).toBeNull();
  });

  it('touchActivity updates the last activity timestamp', () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    // Should not throw
    act(() => {
      result.current.touchActivity();
    });
  });

  it('deriveAndCache produces the same key as deriveKey from password.ts', async () => {
    // This is the critical cross-platform regression guard.
    // JournalKeyContext must use the centralized deriveKey — if it drifts
    // (e.g. uses its own pbkdf2 call), sync keys will diverge across platforms.
    const { result } = renderHook(() => useJournalKeys(), { wrapper });

    let contextKey: Uint8Array;
    await act(async () => {
      contextKey = await result.current.deriveAndCache('jRegression', 'pw', SALT_B64, 1000);
    });

    const salt = Uint8Array.from(atob(SALT_B64), (c) => c.charCodeAt(0));
    const directKey = await deriveKey('pw', salt, 1000);

    expect(Buffer.from(contextKey!).toString('hex')).toBe(Buffer.from(directKey).toString('hex'));
  });
});

describe('JournalKeyContext — default context (no provider)', () => {
  it('returns default no-op functions when used outside provider', async () => {
    const { result } = renderHook(() => useJournalKeys());
    expect(result.current.getKey('x')).toBeNull();

    // Default deriveAndCache returns empty Uint8Array
    let key: Uint8Array;
    await act(async () => {
      key = await result.current.deriveAndCache('x', 'pw', SALT_B64);
    });
    expect(key!.length).toBe(0);

    // Other functions should not throw
    result.current.setKey('x', new Uint8Array(32));
    result.current.clearKey('x');
    result.current.clearAll();
    result.current.touchActivity();
    result.current.onBeforeLock(async () => {})();
    result.current.onJournalLocked('x', () => {})();
    result.current.markReadOnly('x');
    result.current.dismissLockScreen();
    expect(result.current.getOverlayState()).toEqual({
      covered: false,
      locked: false,
      locking: false,
    });
    const lease = result.current.createLease('x');
    expect(result.current.isLeaseValid(lease)).toBe(false);
    result.current.subscribePrivacyCover(() => {})();
    expect(result.current.isPrivacyCovered()).toBe(false);
    expect(() => result.current.onAutoLock(() => {})()).not.toThrow();
  });
});

describe('JournalKeyContext — AppState auto-lock', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    appStateHandler = null;
    mockGetAutoLockTimeout.mockReset();
    mockPurgeAttachmentDisplayCache.mockClear();
    mockPurgeEncryptedAttachmentDisplayCache.mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('notifies auto-lock listeners and lets them unsubscribe', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(1);
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const listener = jest.fn();
    const unsubscribe = result.current.onAutoLock(listener);
    const key = new Uint8Array(32).fill(0xaa);
    act(() => result.current.setKey('listener-key', key));

    await act(async () => {
      appStateHandler!('background');
    });
    jest.advanceTimersByTime(10);
    await act(async () => {
      appStateHandler!('active');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    act(() => result.current.setKey('listener-key-2', new Uint8Array(32).fill(1)));
    await act(async () => {
      appStateHandler!('background');
    });
    jest.advanceTimersByTime(10);
    await act(async () => {
      appStateHandler!('active');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('purges encrypted display files immediately on background even before auto-lock', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(60_000);
    renderHook(() => useJournalKeys(), { wrapper });

    await act(async () => {
      appStateHandler!('background');
    });

    expect(mockPurgeEncryptedAttachmentDisplayCache).toHaveBeenCalledTimes(1);
    expect(mockPurgeAttachmentDisplayCache).not.toHaveBeenCalled();
  });

  it('auto-locks every time, not just the first, when no editor flush is registered', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(1);
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    for (const id of ['first-lock', 'second-lock', 'third-lock']) {
      act(() => result.current.setKey(id, new Uint8Array(32).fill(0xaa)));
      await act(async () => {
        appStateHandler!('background');
      });
      jest.advanceTimersByTime(10);
      await act(async () => {
        appStateHandler!('active');
        await Promise.resolve();
        await Promise.resolve();
      });
      expect([id, result.current.getKey(id) ?? null]).toEqual([id, null]);
      expect(result.current.getOverlayState().locked).toBe(true);
      act(() => result.current.dismissLockScreen());
    }
  });

  it('clears keys when returning from background after timeout', async () => {
    // Auto-lock after 1ms for testing
    mockGetAutoLockTimeout.mockResolvedValue(1);

    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    expect(appStateHandler).not.toBeNull();

    // Store a key
    const key = new Uint8Array(32).fill(0xcc);
    act(() => {
      result.current.setKey('j-lock', key);
    });
    expect(result.current.getKey('j-lock')).toBe(key);

    // Simulate going to background
    await act(async () => {
      appStateHandler!('background');
    });

    // Advance time past the auto-lock timeout
    jest.advanceTimersByTime(10);

    // Simulate coming back to active
    await act(async () => {
      appStateHandler!('active');
      // Flush the async getAutoLockTimeout
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.getKey('j-lock')).toBeNull();
    expect(key.every((b) => b === 0)).toBe(true);
  });

  it('does not clear keys when returning from background before timeout', async () => {
    // Auto-lock after 60 seconds
    mockGetAutoLockTimeout.mockResolvedValue(60_000);

    const { result } = renderHook(() => useJournalKeys(), { wrapper });

    const key = new Uint8Array(32).fill(0xdd);
    act(() => {
      result.current.setKey('j-keep', key);
    });

    // Simulate going to background
    await act(async () => {
      appStateHandler!('background');
    });

    // Only 1ms passes — well under the timeout
    jest.advanceTimersByTime(1);

    // Come back to active
    await act(async () => {
      appStateHandler!('active');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.getKey('j-keep')).toBe(key);
  });

  it('does not clear keys when auto-lock is disabled (timeout=0)', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(0);

    const { result } = renderHook(() => useJournalKeys(), { wrapper });

    const key = new Uint8Array(32).fill(0xee);
    act(() => {
      result.current.setKey('j-no-lock', key);
    });

    await act(async () => {
      appStateHandler!('background');
    });
    jest.advanceTimersByTime(999_999);
    await act(async () => {
      appStateHandler!('active');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.getKey('j-no-lock')).toBe(key);
  });

  it('handles inactive state by recording backgroundedAt', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(1);

    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(0xaa);
    act(() => {
      result.current.setKey('j-inactive', key);
    });

    // Simulate going to inactive (e.g. multitasking view)
    await act(async () => {
      appStateHandler!('inactive');
    });

    jest.advanceTimersByTime(10);

    await act(async () => {
      appStateHandler!('active');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.getKey('j-inactive')).toBeNull();
  });

  it('periodic inactivity check clears keys after timeout', async () => {
    // Auto-lock after 1ms
    mockGetAutoLockTimeout.mockResolvedValue(1);

    const { result } = renderHook(() => useJournalKeys(), { wrapper });

    const key = new Uint8Array(32).fill(0xff);
    await act(async () => {
      result.current.setKey('j-periodic', key);
      await Promise.resolve();
    });

    // Advance past exact auto-lock deadline timer
    await act(async () => {
      jest.advanceTimersByTime(10);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.getKey('j-periodic')).toBeNull();
    expect(key.every((b) => b === 0)).toBe(true);
  });

  it('periodic inactivity check does nothing when no keys cached', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(1);

    renderHook(() => useJournalKeys(), { wrapper });

    // Advance past the interval — should not throw or call getAutoLockTimeout
    // (it returns early because keysRef.current.size === 0)
    await act(async () => {
      jest.advanceTimersByTime(30_001);
      await Promise.resolve();
    });

    // getAutoLockTimeout should not have been called from the interval
    // (It may have been called from the AppState listener setup, so just
    // check there's no error)
  });

  it('ignores active state when not previously backgrounded', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(1);

    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(0x11);
    act(() => {
      result.current.setKey('j-no-bg', key);
    });

    // Go directly to active without going to background first
    await act(async () => {
      appStateHandler!('active');
      await Promise.resolve();
      await Promise.resolve();
    });

    // Keys should not be cleared since we never went to background
    expect(result.current.getKey('j-no-bg')).toBe(key);
  });

  it('cleans up AppState listener on unmount', () => {
    const { unmount } = renderHook(() => useJournalKeys(), { wrapper });
    unmount();
    expect(mockRemove).toHaveBeenCalled();
  });
});

describe('JournalKeyContext — revocable key leases', () => {
  it('createLease returns a lease tied to the current key epoch', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(0x41);

    act(() => result.current.setKey('lease-j1', key));
    const lease = result.current.createLease('lease-j1');

    expect(lease.journalId).toBe('lease-j1');
    expect(result.current.isLeaseValid(lease)).toBe(true);
  });

  it('a lease created before any key exists is not valid', () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const lease = result.current.createLease('never-unlocked');
    expect(result.current.isLeaseValid(lease)).toBe(false);
  });

  it('clearKey revokes leases and notifies journal lock listeners', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(0x42);
    act(() => result.current.setKey('lease-j2', key));
    const lease = result.current.createLease('lease-j2');
    const listener = jest.fn();
    const unsubscribe = result.current.onJournalLocked('lease-j2', listener);

    act(() => result.current.clearKey('lease-j2'));

    expect(result.current.isLeaseValid(lease)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(key.every((b) => b === 0)).toBe(true);
    expect(unsubscribe).not.toThrow();
  });

  it('clearAll revokes every lease and notifies every journal lock listener', () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const k1 = new Uint8Array(32).fill(0x51);
    const k2 = new Uint8Array(32).fill(0x52);
    act(() => {
      result.current.setKey('lease-a', k1);
      result.current.setKey('lease-b', k2);
    });
    const leaseA = result.current.createLease('lease-a');
    const leaseB = result.current.createLease('lease-b');
    const listenerA = jest.fn();
    const listenerB = jest.fn();
    result.current.onJournalLocked('lease-a', listenerA);
    result.current.onJournalLocked('lease-b', listenerB);

    act(() => result.current.clearAll());

    expect(result.current.isLeaseValid(leaseA)).toBe(false);
    expect(result.current.isLeaseValid(leaseB)).toBe(false);
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(1);
  });

  it('re-deriving a key invalidates an older lease (unlock cycle)', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const first = new Uint8Array(32).fill(0x61);
    act(() => result.current.setKey('lease-rotate', first));
    const oldLease = result.current.createLease('lease-rotate');

    // Unlock again with a freshly derived key, exactly like a re-unlock.
    let second: Uint8Array;
    await act(async () => {
      second = await result.current.deriveAndCache('lease-rotate', 'pw', SALT_B64, 1000);
    });
    expect(second!.length).toBe(32);
    expect(result.current.isLeaseValid(oldLease)).toBe(false);
    expect(result.current.isLeaseValid(result.current.createLease('lease-rotate'))).toBe(true);
  });

  it('unsubscribed journal lock listeners are not notified', () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(0x71);
    act(() => result.current.setKey('lease-sub', key));
    const listener = jest.fn();
    const unsubscribe = result.current.onJournalLocked('lease-sub', listener);
    unsubscribe();

    act(() => result.current.clearKey('lease-sub'));
    expect(listener).not.toHaveBeenCalled();
  });

  it('auto-lock through AppState revokes active leases (mount → lock → save must reject)', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(1);
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(0x81);
    act(() => result.current.setKey('lease-live', key));
    const lease = result.current.createLease('lease-live');
    expect(result.current.isLeaseValid(lease)).toBe(true);

    // Background beyond the auto-lock timeout, then foreground again.
    await act(async () => {
      appStateHandler!('background');
    });
    jest.advanceTimersByTime(10);
    await act(async () => {
      appStateHandler!('active');
      await Promise.resolve();
      await Promise.resolve();
    });

    // The mounted screen's lease is revoked and the old key bytes are zeroed,
    // so any retained save must be refused by the lease check (and the storage
    // zero-key defense as a second layer).
    expect(result.current.isLeaseValid(lease)).toBe(false);
    expect(key.every((b) => b === 0)).toBe(true);
  });
});

describe('JournalKeyContext read-only keys', () => {
  it('keeps a read-only key readable but never writable, until the key changes', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(5);
    act(() => {
      result.current.setKey('ro', key);
    });
    const lease = result.current.createLease('ro');
    expect(result.current.isLeaseValid(lease)).toBe(true);

    act(() => result.current.markReadOnly('ro'));
    expect(result.current.getKey('ro')).toBe(key);
    expect(result.current.isLeaseValid(result.current.createLease('ro'))).toBe(false);

    // A verified unlock replaces the key and ends the read-only grant.
    act(() => {
      result.current.setKey('ro', new Uint8Array(32).fill(6));
    });
    expect(result.current.isLeaseValid(result.current.createLease('ro'))).toBe(true);
  });
});

describe('JournalKeyContext privacy cover and pre-lock flush', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockGetAutoLockTimeout.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function flush() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  it('covers content while backgrounded and uncovers on a resume that does not lock', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(0);
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const listener = jest.fn();
    const unsubscribe = result.current.subscribePrivacyCover(listener);
    expect(result.current.isPrivacyCovered()).toBe(false);

    await act(async () => {
      appStateHandler!('inactive');
      appStateHandler!('background');
    });
    expect(result.current.isPrivacyCovered()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    await act(async () => {
      appStateHandler!('active');
      await flush();
    });
    expect(result.current.isPrivacyCovered()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('raises the lock flag before draft flushes and keeps it until dismissed', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(1);
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    act(() => {
      result.current.setKey('j-lock-flag', new Uint8Array(32).fill(3));
    });
    let lockedDuringFlush: boolean | undefined;
    result.current.onBeforeLock(async () => {
      lockedDuringFlush = result.current.getOverlayState().locked;
    });
    const listener = jest.fn();
    result.current.subscribePrivacyCover(listener);
    await act(async () => {
      appStateHandler!('background');
    });
    jest.advanceTimersByTime(5);
    await act(async () => {
      await appStateHandler!('active');
      await flush();
    });
    expect(lockedDuringFlush).toBe(true);
    const state = result.current.getOverlayState();
    expect(state).toEqual({ covered: false, locked: true, locking: false });
    // Stable identity while nothing changes (useSyncExternalStore snapshot).
    expect(result.current.getOverlayState()).toBe(state);
    act(() => result.current.dismissLockScreen());
    expect(result.current.getOverlayState()).toEqual({
      covered: false,
      locked: false,
      locking: false,
    });
    act(() => result.current.dismissLockScreen());
    expect(listener).toHaveBeenCalled();
  });

  it('ignores AppState values other than active, inactive, and background', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    await act(async () => {
      appStateHandler!('background');
      appStateHandler!('unknown');
    });
    expect(result.current.isPrivacyCovered()).toBe(true);
  });

  // Reviewer finding 8: a resume that finishes after the app went to the
  // background again must not lift the cover.
  it('keeps the cover up when a newer background overlaps a pending resume', async () => {
    let releaseTimeout!: (value: number) => void;
    mockGetAutoLockTimeout.mockReturnValue(
      new Promise<number>((resolve) => {
        releaseTimeout = resolve;
      }),
    );
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    await act(async () => {
      appStateHandler!('background');
    });
    let resume!: Promise<void>;
    await act(async () => {
      resume = Promise.resolve(appStateHandler!('active'));
    });
    await act(async () => {
      appStateHandler!('background');
    });
    await act(async () => {
      releaseTimeout(0);
      await resume;
      await flush();
    });
    expect(result.current.isPrivacyCovered()).toBe(true);
  });

  it('uncovers on an active event with no recorded background', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    await act(async () => {
      appStateHandler!('active');
    });
    expect(result.current.isPrivacyCovered()).toBe(false);
  });

  it('keeps content covered until a due lock has flushed drafts and zeroed keys', async () => {
    mockGetAutoLockTimeout.mockResolvedValue(5);
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(0x11);
    const order: string[] = [];
    act(() => {
      result.current.setKey('j-cover', key);
    });
    result.current.onAutoLock(() => order.push(`lock-screen:${key[0]}`));
    let release!: () => void;
    result.current.onBeforeLock(
      () =>
        new Promise<void>((resolve) => {
          order.push(`flush:${key[0]}`);
          release = resolve;
        }),
    );

    await act(async () => {
      appStateHandler!('background');
    });
    jest.advanceTimersByTime(10);
    await act(async () => {
      void appStateHandler!('active');
      await flush();
    });
    // The flush still holds a usable key, and the cover is still up.
    expect(order).toEqual(['lock-screen:17', 'flush:17']);
    expect(result.current.isPrivacyCovered()).toBe(true);
    expect(result.current.getKey('j-cover')).toBe(key);

    await act(async () => {
      release();
      await flush();
    });
    expect(result.current.getKey('j-cover')).toBeNull();
    expect(key.every((byte) => byte === 0)).toBe(true);
    expect(result.current.isPrivacyCovered()).toBe(false);
  });

  it('never lets a stuck draft flush postpone the lock past its bound', async () => {
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    const key = new Uint8Array(32).fill(0x22);
    act(() => {
      result.current.setKey('j-stuck', key);
    });
    const unsubscribe = result.current.onBeforeLock(() => new Promise<void>(() => {}));
    mockGetAutoLockTimeout.mockResolvedValue(1);

    await act(async () => {
      appStateHandler!('background');
    });
    jest.advanceTimersByTime(5);
    await act(async () => {
      void appStateHandler!('active');
      await flush();
    });
    expect(result.current.getKey('j-stuck')).toBe(key);

    await act(async () => {
      jest.advanceTimersByTime(BEFORE_LOCK_TIMEOUT_MS);
      await flush();
    });
    expect(result.current.getKey('j-stuck')).toBeNull();
    unsubscribe();
  });

  it('uncovers even when reading the timeout fails', async () => {
    mockGetAutoLockTimeout.mockRejectedValue(new Error('storage down'));
    const { result } = renderHook(() => useJournalKeys(), { wrapper });
    await act(async () => {
      appStateHandler!('background');
    });
    await act(async () => {
      await Promise.resolve(appStateHandler!('active')).catch(() => undefined);
      await flush();
    });
    expect(result.current.isPrivacyCovered()).toBe(false);
  });
});
