/**
 * Native apps run one JavaScript instance against their storage, so there is
 * nothing to coordinate. See tab-coordination.web.ts for browsers.
 */
export function registerOpenTab(): Promise<void> {
  return Promise.resolve();
}

export function withStartupLock<T>(operation: () => Promise<T>): Promise<T> {
  return operation();
}

export function withRotationLock<T>(operation: () => Promise<T>): Promise<T> {
  return operation();
}

export function withStorageMutationLock<T>(operation: () => Promise<T>): Promise<T> {
  return operation();
}

export async function acquireImportLock(_journalId: string): Promise<() => void> {
  return () => {};
}

export async function isImportLockHeld(_journalId: string): Promise<boolean> {
  return false;
}
