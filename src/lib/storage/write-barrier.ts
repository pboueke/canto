import { RotationInterruptedError } from './integrity';

/**
 * Serializes mutating LocalStore calls with device-key rotation. A rotation
 * first waits for writes already in flight, then blocks later writes until its
 * durable data transaction completes. This prevents old-device-key ciphertext
 * being committed after the rotation scan and before the fallback key can be
 * discarded.
 */
export class DeviceKeyWriteBarrier {
  private activeWriters = 0;
  private activeReaders = 0;
  private rotating = false;
  private operationsDrained: (() => void) | undefined;
  private rotationWaiters: (() => void)[] = [];
  /**
   * Serializes mutations (index/catalog/metadata/page/journal writes) so no
   * last-writer-wins snapshot can silently drop another committed mutation.
   * Reads are never queued behind writes; only device-key rotation is.
   */
  private mutationTail: Promise<void> = Promise.resolve();
  /**
   * Set when a device-key rotation passed its commit point but could not
   * finish. Startup replays that transaction byte for byte, so any later
   * write would be overwritten; refuse writes until restart instead.
   */
  private sealed = false;

  seal(): void {
    this.sealed = true;
  }

  private waitForRotation(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.rotationWaiters.push(resolve);
    });
  }

  private operationFinished(): void {
    if (this.activeWriters === 0 && this.activeReaders === 0) this.operationsDrained?.();
  }

  async read<T>(operation: () => Promise<T>): Promise<T> {
    // Enter synchronously before the first await. A rotation begun immediately
    // afterwards waits for this read instead of changing device ciphertext under
    // an active sync/preview reader. External readers ALWAYS wait while a
    // rotation is active/draining so they can never slip past `rotating`.
    while (this.rotating) await this.waitForRotation();
    this.activeReaders++;
    try {
      return await operation();
    } finally {
      this.activeReaders--;
      this.operationFinished();
    }
  }

  /**
   * Internal reader invocation made by an already-active guarded writer via
   * `this.<reader>()` (e.g. `deletePage -> this.getPage`). Must not wait on
   * `this.rotating`, because the rotation is waiting for this active writer.
   */
  async readReentrant<T>(operation: () => Promise<T>): Promise<T> {
    this.activeReaders++;
    try {
      return await operation();
    } finally {
      this.activeReaders--;
      this.operationFinished();
    }
  }

  async write<T>(operation: () => Promise<T>): Promise<T> {
    // The rotate() flag and the mutation-tail handoff both happen in one
    // synchronous block, so a rotation cannot slip between the lock check and
    // the enqueue of this mutation.
    while (this.rotating) await this.waitForRotation();
    if (this.sealed) throw new RotationInterruptedError();
    const previous = this.mutationTail;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.mutationTail = gate;

    await previous;
    this.activeWriters++;
    try {
      return await operation();
    } finally {
      this.activeWriters--;
      this.operationFinished();
      release?.();
    }
  }

  async rotate<T>(operation: () => Promise<T>): Promise<T> {
    while (this.rotating) await this.waitForRotation();
    this.rotating = true;
    // Serialized mutations enqueued before the rotation flag must finish
    // before the rotation scan starts. Writes arriving after the flag wait on
    // rotationWaiters instead.
    await this.mutationTail;
    if (this.activeWriters > 0 || this.activeReaders > 0) {
      await new Promise<void>((resolve) => {
        this.operationsDrained = resolve;
      });
      this.operationsDrained = undefined;
    }
    try {
      return await operation();
    } finally {
      this.rotating = false;
      const waiters = this.rotationWaiters;
      this.rotationWaiters = [];
      waiters.forEach((resolve) => resolve());
    }
  }
}

/** Wrap LocalStore reads and writes so a device-key rotation never races either. */
export function serializeDeviceKeyWrites<T extends object>(
  store: T,
  barrier: DeviceKeyWriteBarrier = new DeviceKeyWriteBarrier(),
  withExternalWriteLock?: <R>(operation: () => Promise<R>) => Promise<R>,
): T {
  const mutable = store as Record<string, unknown>;
  const readerMethods = new Set([
    'listJournals',
    'getJournal',
    'getJournalOverview',
    'getJournalSyncSnapshot',
    'getPage',
    'getAttachment',
    'getAttachmentStorageSize',
    'forEachAttachmentChunk',
    'forEachAttachmentDisplayChunk',
    'hasExistingData',
    'hasCompletedDeviceKeyRotation',
    // Read-only recovery scan: never queued behind the mutation tail, but a
    // device-key rotation still waits for it. The confirmed restore is a
    // mutation and intentionally stays on the serialized write path.
    'scanJournalPages',
    // Key verification, support diagnostics, and draft reads only decrypt.
    'verifyJournalKey',
    'collectDiagnostics',
    'getDraft',
    'listDrafts',
  ]);
  const rotationMethods = new Set(['reencryptAll', 'rotateDeviceKey']);
  const originals = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  for (const [name, original] of Object.entries(mutable)) {
    if (typeof original === 'function') {
      originals.set(name, original as (...args: unknown[]) => Promise<unknown>);
    }
  }

  // Writer-scoped receiver: `this.<reader>()` called from inside a writer
  // (e.g. `deletePage -> this.getPage`) routes through `readReentrant` so it
  // never deadlocks with a waiting rotation, while external callers on `store`
  // always wait on `this.rotating`.
  const reentrantReceiver = new Proxy(store, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && readerMethods.has(prop)) {
        const orig = originals.get(prop);
        if (orig) {
          return (...args: unknown[]) => barrier.readReentrant(() => orig.apply(target, args));
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  for (const [name, original] of originals.entries()) {
    if (rotationMethods.has(name)) continue;
    if (readerMethods.has(name)) {
      mutable[name] = (...args: unknown[]) =>
        barrier.read(() => original.apply(reentrantReceiver, args));
    } else {
      mutable[name] = (...args: unknown[]) =>
        barrier.write(() => {
          const run = () => original.apply(reentrantReceiver, args);
          return withExternalWriteLock ? withExternalWriteLock(run) : run();
        });
    }
  }
  for (const name of rotationMethods) {
    const rotate = originals.get(name);
    if (!rotate) continue;
    mutable[name] = (...args: unknown[]) =>
      barrier.rotate(() => rotate.apply(reentrantReceiver, args));
  }
  return store;
}
