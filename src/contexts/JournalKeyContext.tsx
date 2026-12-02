import { createContext, useContext, useCallback, useRef, useEffect } from 'react';
import type { ReactNode } from 'react';
import { AppState, Platform } from 'react-native';
import { deriveKey, journalKdfIterations } from '@/lib/encryption/password';
import { base64ToUint8, releaseAndZeroAesKey } from '@/lib/encryption/utils';
import {
  purgeAttachmentDisplayCache,
  purgeEncryptedAttachmentDisplayCache,
} from '@/lib/attachment-display';
import { clearSyncDebugTrace } from '@/lib/sync/debug-trace';
import { getAutoLockTimeout } from '@/components/home/SecuritySettingsModal';

/**
 * A revocable write-capability for one journal. The lease captures the key
 * epoch at mount time; clearKey/clearAll bump the epoch *before* zeroing key
 * material, so an already-mounted editor can never keep writing with a
 * revoked (zeroed) key after an auto-lock.
 */
export interface OverlayState {
  covered: boolean;
  locked: boolean;
  /** True while pre-lock draft flushes and key zeroing are still in flight. */
  locking?: boolean;
}

const NO_OVERLAY: OverlayState = { covered: false, locked: false, locking: false };

export interface KeyLease {
  journalId: string;
  epoch: number;
}

interface JournalKeyContextValue {
  deriveAndCache(
    journalId: string,
    password: string,
    saltBase64: string,
    iterations?: number,
  ): Promise<Uint8Array>;
  setKey(journalId: string, key: Uint8Array): void;
  getKey(journalId: string): Uint8Array | null;
  clearKey(journalId: string): void;
  clearAll(): void;
  touchActivity(): void;
  /** Subscribe to auto-lock events. Returns unsubscribe function. */
  onAutoLock(callback: () => void): () => void;
  /**
   * Run async work (an encrypted draft flush) after the lock screen is shown
   * but before key material is zeroed. Bounded by BEFORE_LOCK_TIMEOUT_MS.
   */
  onBeforeLock(handler: () => Promise<void>): () => void;
  /** True while journal content must stay covered (background, or resume pending a lock decision). */
  isPrivacyCovered(): boolean;
  /**
   * Overlay state shared by every privacy shield: `covered` while content
   * must be hidden, `locked` from an auto-lock until the lock screen is
   * dismissed. The object identity changes only when a field changes.
   */
  getOverlayState(): OverlayState;
  /** Subscribe to overlay changes (covered or locked). */
  subscribePrivacyCover(listener: () => void): () => void;
  /** Close the lock screen; the caller navigates back to the journal list. */
  dismissLockScreen(): void;
  /** Capture the current key epoch for a mounted editor. */
  createLease(journalId: string): KeyLease;
  /** True only while that journal's key epoch is unchanged and writable. */
  isLeaseValid(lease: KeyLease): boolean;
  /**
   * Keep this journal's key for reading only: no record could confirm the
   * password, so nothing may be written under it. Cleared with the key.
   */
  markReadOnly(journalId: string): void;
  /** Notify mounted screens when this journal's key is revoked/locked. */
  onJournalLocked(journalId: string, callback: () => void): () => void;
  /**
   * Notify mounted screens when this journal receives a key (first unlock,
   * late auto-derivation, or a password change starting a new key epoch).
   */
  onJournalKeyChanged(journalId: string, callback: () => void): () => void;
  /** Subscribe to lock/revocation of any journal (e.g., to cancel active syncs). */
  onAnyJournalLocked(callback: (journalId: string) => void): () => void;
  /** Whether biometric verification succeeded for this journal in the current unlock session. */
  isBiometricVerified(journalId: string): boolean;
  /** Mark a journal as biometrically verified for the current unlock session. */
  markBiometricVerified(journalId: string): void;
}

const JournalKeyContext = createContext<JournalKeyContextValue>({
  deriveAndCache: async () => new Uint8Array(0),
  setKey: () => {},
  getKey: () => null,
  clearKey: () => {},
  clearAll: () => {},
  touchActivity: () => {},
  onAutoLock: () => () => {},
  onBeforeLock: () => () => {},
  isPrivacyCovered: () => false,
  getOverlayState: () => NO_OVERLAY,
  subscribePrivacyCover: () => () => {},
  dismissLockScreen: () => {},
  createLease: () => ({ journalId: '', epoch: 0 }),
  isLeaseValid: () => false,
  markReadOnly: () => {},
  onJournalLocked: () => () => {},
  onJournalKeyChanged: () => () => {},
  onAnyJournalLocked: () => () => {},
  isBiometricVerified: () => false,
  markBiometricVerified: () => {},
});

/** Upper bound on pre-lock draft flushes; the lock always completes. */
export const BEFORE_LOCK_TIMEOUT_MS = 3_000;

export function JournalKeyProvider({ children }: { children: ReactNode }) {
  const keysRef = useRef(new Map<string, Uint8Array>());
  const lastActivityRef = useRef(Date.now());
  const backgroundedAtRef = useRef<number | null>(null);
  // Bumped on every background transition: only the resume that started last
  // may lift the cover, so an overlapping background is never uncovered.
  const coverGenerationRef = useRef(0);
  const clearAllRef = useRef<() => Promise<void>>(async () => {});
  const autoLockListenersRef = useRef(new Set<() => void>());
  const beforeLockHandlersRef = useRef(new Set<() => Promise<void>>());
  const overlayRef = useRef<OverlayState>(NO_OVERLAY);
  const privacyListenersRef = useRef(new Set<() => void>());
  const journalLockListenersRef = useRef(new Map<string, Set<() => void>>());
  const journalKeyListenersRef = useRef(new Map<string, Set<() => void>>());
  const anyJournalLockListenersRef = useRef(new Set<(journalId: string) => void>());
  const epochsRef = useRef(new Map<string, number>());
  const readOnlyRef = useRef(new Set<string>());
  const biometricVerifiedRef = useRef(new Set<string>());
  const lockInFlightRef = useRef<Promise<void> | null>(null);
  const inactivityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bumpEpoch = useCallback((journalId: string): number => {
    // Any key change (new password, lock) ends a read-only grant.
    readOnlyRef.current.delete(journalId);
    const next = (epochsRef.current.get(journalId) ?? 0) + 1;
    epochsRef.current.set(journalId, next);
    return next;
  }, []);

  const notifyJournalLocked = useCallback((journalId: string) => {
    for (const listener of anyJournalLockListenersRef.current) {
      listener(journalId);
    }
    for (const listener of journalLockListenersRef.current.get(journalId) ?? []) {
      listener();
    }
  }, []);

  const notifyJournalKeyChanged = useCallback((journalId: string) => {
    for (const listener of journalKeyListenersRef.current.get(journalId) ?? []) {
      listener();
    }
  }, []);

  const scheduleInactivityCheckRef = useRef<() => void>(() => {});

  const deriveAndCache = useCallback(
    async (journalId: string, password: string, saltBase64: string, iterations?: number) => {
      const salt = base64ToUint8(saltBase64);
      const key = await deriveKey(password, salt, journalKdfIterations(iterations));
      const prev = keysRef.current.get(journalId);
      bumpEpoch(journalId);
      keysRef.current.set(journalId, key);
      if (prev && prev !== key) {
        releaseAndZeroAesKey(prev);
      }
      lastActivityRef.current = Date.now();
      scheduleInactivityCheckRef.current();
      notifyJournalKeyChanged(journalId);
      return key;
    },
    [bumpEpoch, notifyJournalKeyChanged],
  );

  const setKey = useCallback(
    (journalId: string, key: Uint8Array) => {
      const prev = keysRef.current.get(journalId);
      bumpEpoch(journalId);
      keysRef.current.set(journalId, key);
      if (prev && prev !== key) {
        releaseAndZeroAesKey(prev);
      }
      lastActivityRef.current = Date.now();
      scheduleInactivityCheckRef.current();
      notifyJournalKeyChanged(journalId);
    },
    [bumpEpoch, notifyJournalKeyChanged],
  );

  const getKey = useCallback((journalId: string) => {
    return keysRef.current.get(journalId) ?? null;
  }, []);

  const clearKey = useCallback(
    (journalId: string) => {
      biometricVerifiedRef.current.delete(journalId);
      const key = keysRef.current.get(journalId);
      if (key) {
        // Display cache entries may contain decrypted bytes for this key. Paths
        // do not carry a journal id, so evict all completed leased displays.
        purgeAttachmentDisplayCache();
        bumpEpoch(journalId);
        notifyJournalLocked(journalId);
        releaseAndZeroAesKey(key);
        keysRef.current.delete(journalId);
      }
      if (keysRef.current.size === 0 && inactivityTimerRef.current) {
        clearTimeout(inactivityTimerRef.current);
        inactivityTimerRef.current = null;
      }
    },
    [bumpEpoch, notifyJournalLocked],
  );

  const clearAll = useCallback(() => {
    biometricVerifiedRef.current.clear();
    purgeAttachmentDisplayCache();
    clearSyncDebugTrace();
    for (const journalId of keysRef.current.keys()) {
      bumpEpoch(journalId);
      notifyJournalLocked(journalId);
    }
    for (const key of keysRef.current.values()) {
      releaseAndZeroAesKey(key);
    }
    keysRef.current.clear();
    if (inactivityTimerRef.current) {
      clearTimeout(inactivityTimerRef.current);
      inactivityTimerRef.current = null;
    }
  }, [bumpEpoch, notifyJournalLocked]);

  const isBiometricVerified = useCallback((journalId: string): boolean => {
    return biometricVerifiedRef.current.has(journalId);
  }, []);

  const markBiometricVerified = useCallback((journalId: string): void => {
    biometricVerifiedRef.current.add(journalId);
  }, []);

  const createLease = useCallback((journalId: string): KeyLease => {
    return { journalId, epoch: epochsRef.current.get(journalId) ?? 0 };
  }, []);

  const isLeaseValid = useCallback((lease: KeyLease): boolean => {
    if (readOnlyRef.current.has(lease.journalId)) return false;
    return epochsRef.current.get(lease.journalId) === lease.epoch;
  }, []);

  const markReadOnly = useCallback((journalId: string) => {
    readOnlyRef.current.add(journalId);
  }, []);

  const onJournalLocked = useCallback((journalId: string, callback: () => void) => {
    const listeners = journalLockListenersRef.current.get(journalId) ?? new Set<() => void>();
    listeners.add(callback);
    journalLockListenersRef.current.set(journalId, listeners);
    return () => {
      listeners.delete(callback);
      if (listeners.size === 0) journalLockListenersRef.current.delete(journalId);
    };
  }, []);

  const onJournalKeyChanged = useCallback((journalId: string, callback: () => void) => {
    const listeners = journalKeyListenersRef.current.get(journalId) ?? new Set<() => void>();
    listeners.add(callback);
    journalKeyListenersRef.current.set(journalId, listeners);
    return () => {
      listeners.delete(callback);
      if (listeners.size === 0) journalKeyListenersRef.current.delete(journalId);
    };
  }, []);

  const onAnyJournalLocked = useCallback((callback: (journalId: string) => void) => {
    anyJournalLockListenersRef.current.add(callback);
    return () => {
      anyJournalLockListenersRef.current.delete(callback);
    };
  }, []);

  const touchActivity = useCallback(() => {
    lastActivityRef.current = Date.now();
    scheduleInactivityCheckRef.current();
  }, []);

  const onAutoLock = useCallback((callback: () => void) => {
    autoLockListenersRef.current.add(callback);
    return () => {
      autoLockListenersRef.current.delete(callback);
    };
  }, []);

  const onBeforeLock = useCallback((handler: () => Promise<void>) => {
    beforeLockHandlersRef.current.add(handler);
    return () => {
      beforeLockHandlersRef.current.delete(handler);
    };
  }, []);

  const updateOverlay = useCallback((patch: Partial<OverlayState>) => {
    const next = { ...overlayRef.current, ...patch };
    if (
      next.covered === overlayRef.current.covered &&
      next.locked === overlayRef.current.locked &&
      next.locking === overlayRef.current.locking
    ) {
      return;
    }
    overlayRef.current = next;
    for (const listener of privacyListenersRef.current) listener();
  }, []);

  const setPrivacyCovered = useCallback(
    (covered: boolean) => updateOverlay({ covered }),
    [updateOverlay],
  );

  const isPrivacyCovered = useCallback(() => overlayRef.current.covered, []);
  const getOverlayState = useCallback(() => overlayRef.current, []);
  const dismissLockScreen = useCallback(() => {
    // Never allow dismissing the lock screen while pre-lock draft flushes or
    // key zeroing are still running.
    if (overlayRef.current.locking) return;
    updateOverlay({ locked: false });
  }, [updateOverlay]);

  const subscribePrivacyCover = useCallback((listener: () => void) => {
    privacyListenersRef.current.add(listener);
    return () => {
      privacyListenersRef.current.delete(listener);
    };
  }, []);

  const triggerAutoLock = useCallback(async () => {
    if (lockInFlightRef.current) return lockInFlightRef.current;
    const run = (async () => {
      // The opaque lock screen goes up first, synchronously, and cannot be
      // dismissed until draft flushes and key zeroing complete.
      updateOverlay({ locked: true, locking: true });
      try {
        for (const listener of autoLockListenersRef.current) {
          listener();
        }
        // Editors persist their unsaved draft, encrypted, while the key is still
        // valid. A slow or failing flush never delays the lock past the bound.
        const handlers = [...beforeLockHandlersRef.current];
        if (handlers.length > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            Promise.allSettled(handlers.map((handler) => handler())),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, BEFORE_LOCK_TIMEOUT_MS);
            }),
          ]);
          clearTimeout(timer);
        }
        clearAll();
      } finally {
        updateOverlay({ locking: false });
      }
    })();
    // Clear the in-flight marker only after it has been set. With no pre-lock
    // handlers the body above runs to completion synchronously, so clearing it
    // inside `finally` happened before this assignment and left a settled
    // promise behind that made every later lock a no-op.
    lockInFlightRef.current = run;
    const release = () => {
      if (lockInFlightRef.current === run) lockInFlightRef.current = null;
    };
    run.then(release, release);
    return run;
  }, [clearAll, updateOverlay]);

  // Keep clearAllRef in sync so effects use the latest triggerAutoLock without re-registering
  clearAllRef.current = triggerAutoLock;

  // Schedule an exact foreground inactivity deadline timer whenever keys are cached
  const scheduleInactivityCheck = useCallback(() => {
    if (inactivityTimerRef.current) {
      clearTimeout(inactivityTimerRef.current);
      inactivityTimerRef.current = null;
    }
    if (keysRef.current.size === 0) return;
    void Promise.resolve(getAutoLockTimeout())
      .then((timeout) => {
        if (typeof timeout !== 'number' || timeout <= 0 || keysRef.current.size === 0) return;
        const remaining = Math.max(0, timeout - (Date.now() - lastActivityRef.current));
        if (inactivityTimerRef.current) clearTimeout(inactivityTimerRef.current);
        inactivityTimerRef.current = setTimeout(async () => {
          inactivityTimerRef.current = null;
          if (keysRef.current.size === 0) return;
          const currentTimeout = await getAutoLockTimeout();
          if (currentTimeout <= 0) return;
          const idle = Date.now() - lastActivityRef.current;
          if (idle >= currentTimeout) {
            void clearAllRef.current();
          } else {
            scheduleInactivityCheckRef.current();
          }
        }, remaining);
      })
      .catch(() => undefined);
  }, []);
  scheduleInactivityCheckRef.current = scheduleInactivityCheck;

  useEffect(() => {
    return () => {
      if (inactivityTimerRef.current) {
        clearTimeout(inactivityTimerRef.current);
        inactivityTimerRef.current = null;
      }
    };
  }, []);

  // Auto-lock: check on app foreground resume
  useEffect(() => {
    const subscription = AppState.addEventListener('change', async (state) => {
      if (state === 'background' || state === 'inactive') {
        if (inactivityTimerRef.current) {
          clearTimeout(inactivityTimerRef.current);
          inactivityTimerRef.current = null;
        }
        // Cover journal content before the OS can snapshot the app switcher.
        coverGenerationRef.current++;
        setPrivacyCovered(true);
        // A background transition can happen before the configured auto-lock
        // threshold. Remove password-encrypted display originals immediately
        // while retaining only the bounded unencrypted LRU cache.
        purgeEncryptedAttachmentDisplayCache();
        // iOS reports inactive before background; keep the earliest moment.
        backgroundedAtRef.current ??= Date.now();
      } else if (state === 'active') {
        const generation = coverGenerationRef.current;
        if (backgroundedAtRef.current !== null) {
          const now = Date.now();
          const backgroundElapsed = now - backgroundedAtRef.current;
          const totalIdle = Math.max(backgroundElapsed, now - lastActivityRef.current);
          backgroundedAtRef.current = null;
          // Content stays covered until this decision is made, so a lock that
          // is due never reveals the page first.
          try {
            const timeout = await getAutoLockTimeout();
            if (timeout > 0 && totalIdle >= timeout && keysRef.current.size > 0) {
              await clearAllRef.current();
            } else {
              scheduleInactivityCheckRef.current();
            }
          } finally {
            if (generation === coverGenerationRef.current) setPrivacyCovered(false);
          }
        } else {
          setPrivacyCovered(false);
        }
      }
    });
    return () => subscription?.remove();
  }, [setPrivacyCovered]);

  // Web activity tracking (keyboard, pointer, wheel) and desktop window blur cover
  useEffect(() => {
    if (Platform?.OS !== 'web' || typeof window === 'undefined') return;
    const onActivity = () => {
      lastActivityRef.current = Date.now();
      scheduleInactivityCheckRef.current();
    };
    const onBlur = () => {
      if (keysRef.current.size === 0) return;
      coverGenerationRef.current++;
      setPrivacyCovered(true);
      purgeEncryptedAttachmentDisplayCache();
      backgroundedAtRef.current ??= Date.now();
    };
    const onFocus = async () => {
      const generation = coverGenerationRef.current;
      if (backgroundedAtRef.current !== null) {
        const now = Date.now();
        const totalIdle = Math.max(now - backgroundedAtRef.current, now - lastActivityRef.current);
        backgroundedAtRef.current = null;
        try {
          const timeout = await getAutoLockTimeout();
          if (timeout > 0 && totalIdle >= timeout && keysRef.current.size > 0) {
            await clearAllRef.current();
          } else {
            scheduleInactivityCheckRef.current();
          }
        } finally {
          if (generation === coverGenerationRef.current) setPrivacyCovered(false);
        }
      } else {
        setPrivacyCovered(false);
      }
    };
    window.addEventListener('keydown', onActivity);
    window.addEventListener('pointerdown', onActivity);
    window.addEventListener('wheel', onActivity, { passive: true });
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('keydown', onActivity);
      window.removeEventListener('pointerdown', onActivity);
      window.removeEventListener('wheel', onActivity);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, [setPrivacyCovered]);

  return (
    <JournalKeyContext.Provider
      value={{
        deriveAndCache,
        setKey,
        getKey,
        clearKey,
        clearAll,
        touchActivity,
        onAutoLock,
        onBeforeLock,
        isPrivacyCovered,
        getOverlayState,
        subscribePrivacyCover,
        dismissLockScreen,
        createLease,
        isLeaseValid,
        markReadOnly,
        onJournalLocked,
        onJournalKeyChanged,
        onAnyJournalLocked,
        isBiometricVerified,
        markBiometricVerified,
      }}
    >
      {children}
    </JournalKeyContext.Provider>
  );
}

export function useJournalKeys(): JournalKeyContextValue {
  return useContext(JournalKeyContext);
}
