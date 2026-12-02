import { RotationBlockedError } from './device-key-rotation';

/**
 * Every browser tab shares one IndexedDB library and one device key. A
 * device-key rotation must not run while another tab could write under the
 * old key, and a tab starting up must not roll back a rotation another tab is
 * performing. Web Locks coordinate both; browsers without them fall back to
 * the single-tab behavior.
 */
const TAB_LOCK = 'canto-open-tab';
const ROTATION_LOCK = 'canto-device-key-rotation';
const STORAGE_MUTATION_LOCK = 'canto-storage-mutation';
const IMPORT_LOCK_PREFIX = 'canto-import-';

interface LockManagerLike {
  request<T>(
    name: string,
    options: { mode: 'shared' | 'exclusive'; ifAvailable?: boolean },
    callback: (lock: { name: string } | null) => Promise<T>,
  ): Promise<T>;
  query(): Promise<{ held?: { name?: string }[] }>;
}

function locks(): LockManagerLike | null {
  return (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks ?? null;
}

let registrationPromise: Promise<void> | null = null;

/** Hold a shared lock for this tab's lifetime so other tabs can count it. */
export function registerOpenTab(): Promise<void> {
  const manager = locks();
  if (!manager) return Promise.resolve();
  if (registrationPromise) return registrationPromise;
  registrationPromise = new Promise<void>((resolve) => {
    void manager
      .request(TAB_LOCK, { mode: 'shared' }, () => {
        resolve();
        return new Promise<never>(() => {});
      })
      .catch(() => {
        resolve();
      });
  });
  return registrationPromise;
}

/** Serialize cross-tab IndexedDB mutations (index, catalog, metadata, pages). */
export function withStorageMutationLock<T>(operation: () => Promise<T>): Promise<T> {
  const manager = locks();
  if (!manager) return operation();
  return manager.request(STORAGE_MUTATION_LOCK, { mode: 'exclusive' }, () => operation());
}

/** Hold an exclusive per-journal lock while an import is actively staging/publishing. */
export async function acquireImportLock(journalId: string): Promise<() => void> {
  const manager = locks();
  if (!manager) return () => {};
  const lockName = `${IMPORT_LOCK_PREFIX}${journalId}`;
  let releaseLock!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  await new Promise<void>((resolveAcquired) => {
    void manager
      .request(lockName, { mode: 'exclusive' }, async () => {
        resolveAcquired();
        await held;
      })
      .catch(() => {
        resolveAcquired();
      });
  });
  return () => {
    releaseLock();
  };
}

/** Check whether any tab currently holds the active import lock for `journalId`. */
export async function isImportLockHeld(journalId: string): Promise<boolean> {
  const manager = locks();
  if (!manager) return false;
  const lockName = `${IMPORT_LOCK_PREFIX}${journalId}`;
  try {
    const snapshot = await manager.query();
    return (snapshot.held ?? []).some((lock) => lock.name === lockName);
  } catch {
    return false;
  }
}

/** Startup recovery waits for (and never rolls back) another tab's rotation. */
export function withStartupLock<T>(operation: () => Promise<T>): Promise<T> {
  const manager = locks();
  if (!manager) return operation();
  return manager.request(ROTATION_LOCK, { mode: 'exclusive' }, () => operation());
}

/** Rotate only while this is the sole open tab; new tabs wait at startup. */
export function withRotationLock<T>(operation: () => Promise<T>): Promise<T> {
  const manager = locks();
  if (!manager) return operation();
  return manager.request(ROTATION_LOCK, { mode: 'exclusive' }, async () => {
    await registerOpenTab();
    const snapshot = await manager.query();
    const openTabs = (snapshot.held ?? []).filter((lock) => lock.name === TAB_LOCK).length;
    if (openTabs > 1) {
      throw new RotationBlockedError(
        'OTHER_TABS_OPEN',
        'Canto is open in another tab; rotation refused.',
      );
    }
    return operation();
  });
}

/** @internal Reset module state for tests. */
export function _resetTabRegistration(): void {
  registrationPromise = null;
}
