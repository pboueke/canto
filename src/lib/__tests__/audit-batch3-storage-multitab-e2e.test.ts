/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.3 (Batch 3) — Real-layer E2E tests for Web multi-tab Web Locks
 * coordination (H9) and storage sanitization, transaction/barrier hardening,
 * and IndexedDB lifecycle safety (M8).
 *
 * Covers: E2E-3.4 (H9), E2E-3.5 (M8).
 */
import 'fake-indexeddb/auto';
import { isSafeRecordId, safeFileExtension } from '@/lib/storage/record-id';
import { DeviceKeyWriteBarrier, serializeDeviceKeyWrites } from '@/lib/storage/write-barrier';
import * as tabCoord from '@/lib/storage/tab-coordination.web';

function createMockLockManager() {
  const held = new Map<string, { mode: 'shared' | 'exclusive'; count: number }>();
  const queues = new Map<string, (() => void)[]>();

  function canAcquire(name: string, mode: 'shared' | 'exclusive'): boolean {
    const current = held.get(name);
    if (!current || current.count === 0) return true;
    return mode === 'shared' && current.mode === 'shared';
  }

  function release(name: string) {
    const current = held.get(name);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) held.delete(name);
    const q = queues.get(name);
    while (q && q.length > 0) {
      const next = q[0];
      if (!next) break;
      q.shift();
      next();
    }
  }

  return {
    async request<T>(
      name: string,
      options: { mode: 'shared' | 'exclusive'; ifAvailable?: boolean },
      callback: (lock: { name: string } | null) => Promise<T>,
    ): Promise<T> {
      if (options.ifAvailable && !canAcquire(name, options.mode)) {
        return callback(null);
      }
      while (!canAcquire(name, options.mode)) {
        await new Promise<void>((r) => {
          const list = queues.get(name) ?? [];
          list.push(r);
          queues.set(name, list);
        });
      }
      const prev = held.get(name);
      held.set(name, { mode: options.mode, count: (prev?.count ?? 0) + 1 });
      try {
        return await callback({ name });
      } finally {
        release(name);
      }
    },
    async query() {
      const result: { name: string; mode: string }[] = [];
      for (const [name, entry] of held.entries()) {
        for (let i = 0; i < entry.count; i++) result.push({ name, mode: entry.mode });
      }
      return { held: result };
    },
  };
}

describe('Plan 21.3 Batch 3 — Multi-Tab Coordination & Storage Hardening E2E', () => {
  const origNav = (globalThis as any).navigator;

  beforeEach(() => {
    tabCoord._resetTabRegistration();
  });

  afterEach(() => {
    (globalThis as any).navigator = origNav;
  });

  // -------------------------------------------------------------------------
  // E2E-3.4 (H9): Multi-tab Web Locks serialize mutations, await tab
  // registration, and protect active imports from sibling-tab sweeps
  // -------------------------------------------------------------------------
  it('E2E-3.4 (H9): tab-coordination exposes awaitable registerOpenTab, withStorageMutationLock, and per-journal import lock detection', async () => {
    const lockMgr = createMockLockManager();
    (globalThis as any).navigator = { locks: lockMgr };

    // 1. registerOpenTab returns a promise that resolves once shared lock is held
    const regResult = tabCoord.registerOpenTab();
    expect(regResult).toBeInstanceOf(Promise);
    await regResult;
    const snap = await lockMgr.query();
    expect(snap.held.some((l) => l.name === 'canto-open-tab')).toBe(true);

    // 2. withStorageMutationLock serializes cross-tab mutations
    expect(typeof (tabCoord as any).withStorageMutationLock).toBe('function');
    const order: string[] = [];
    let releaseFirst!: () => void;
    const first = (tabCoord as any).withStorageMutationLock(async () => {
      order.push('t1:start');
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      order.push('t1:end');
    });
    const second = (tabCoord as any).withStorageMutationLock(async () => {
      order.push('t2:start');
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(['t1:start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['t1:start', 't1:end', 't2:start']);

    // 3. Per-journal import lock lets Tab 2 see Tab 1's active import
    expect(typeof (tabCoord as any).acquireImportLock).toBe('function');
    expect(typeof (tabCoord as any).isImportLockHeld).toBe('function');
    expect(await (tabCoord as any).isImportLockHeld('j-importing')).toBe(false);
    const releaseImport = await (tabCoord as any).acquireImportLock('j-importing');
    expect(await (tabCoord as any).isImportLockHeld('j-importing')).toBe(true);
    releaseImport();
    await new Promise((r) => setTimeout(r, 10));
    expect(await (tabCoord as any).isImportLockHeld('j-importing')).toBe(false);

    // 4. Native tab-coordination no-op fallbacks work seamlessly
    const nativeTab = require('@/lib/storage/tab-coordination');
    await nativeTab.registerOpenTab();
    expect(await nativeTab.withStorageMutationLock(async () => 42)).toBe(42);
    const nativeRel = await nativeTab.acquireImportLock('j1');
    nativeRel();
    expect(await nativeTab.isImportLockHeld('j1')).toBe(false);

    // 5. Real local.web.ts store: Tab 2 initialize() must NOT sweep Tab 1's active import
    const { createLocalStore: createWebStore, _resetDB } = require('@/lib/storage/local.web');
    const passthroughEnc = {
      encrypt: async (s: string) => s,
      decrypt: async (s: string) => s,
      encryptWithPassword: async (s: string) => s,
      decryptWithPassword: async (s: string) => s,
      generateSalt: () => new Uint8Array(16),
      clearSession: () => {},
    };
    _resetDB();
    const tab1 = createWebStore(passthroughEnc);
    await tab1.initialize();
    await tab1.beginJournalImport!('j-tab1-active');
    await tab1.updateJournalImport!('j-tab1-active', 'writing');

    const tab2 = createWebStore(passthroughEnc);
    await tab2.initialize();
    // Tab 1's import marker must still be intact (not deleted by Tab 2's initialize)!
    await expect(tab1.updateJournalImport!('j-tab1-active', 'publishing')).resolves.toBeUndefined();
    await tab1.abortJournalImport!('j-tab1-active');

    // 6. openDB() handles onversionchange, onclose, and onblocked cleanly
    _resetDB();
    const origOpen = indexedDB.open.bind(indexedDB);
    const openSpy = jest.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      const fakeReq: any = {};
      setTimeout(() => fakeReq.onblocked?.(), 0);
      return fakeReq;
    });
    await expect(tab1.listJournals()).rejects.toThrow(/blocked/i);
    openSpy.mockRestore();

    // Concurrent openDB() calls share one open promise and recover after onversionchange / onclose
    _resetDB();
    let openedDb: IDBDatabase | null = null;
    const captureSpy = jest.spyOn(indexedDB, 'open').mockImplementation((...args: any[]) => {
      const req = (origOpen as any)(...args);
      const origOnSuccess = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(req),
        'onsuccess',
      );
      void origOnSuccess;
      req.addEventListener('success', () => {
        openedDb = req.result;
      });
      return req;
    });
    await Promise.all([tab1.listJournals(), tab2.listJournals()]);
    expect(openedDb).not.toBeNull();
    (openedDb as any).onversionchange?.();
    (openedDb as any).onclose?.();
    captureSpy.mockRestore();
    await expect(tab1.listJournals()).resolves.toEqual([]);

    // 7. tab-coordination.web fallback when navigator.locks is unavailable or query() throws
    (globalThis as any).navigator = {
      locks: {
        ...lockMgr,
        query: async () => {
          throw new Error('query unsupported');
        },
      },
    };
    expect(await tabCoord.isImportLockHeld('j-any')).toBe(false);
    // A lock snapshot without a `held` list (older Web Locks shims) reports not held
    (globalThis as any).navigator = { locks: { ...lockMgr, query: async () => ({}) } };
    expect(await tabCoord.isImportLockHeld('j-any')).toBe(false);
    (globalThis as any).navigator = {};
    tabCoord._resetTabRegistration();
    await tabCoord.registerOpenTab();
    expect(await tabCoord.withStorageMutationLock(async () => 'ok')).toBe('ok');
    const noopRel = await tabCoord.acquireImportLock('j-none');
    noopRel();
    expect(await tabCoord.isImportLockHeld('j-none')).toBe(false);
  });

  // -------------------------------------------------------------------------
  // E2E-3.5 (M8): Strict isSafeRecordId & write-barrier reader classification +
  // external reader isolation during rotation
  // -------------------------------------------------------------------------
  it('E2E-3.5 (M8): isSafeRecordId enforces strict allowlist and write-barrier isolates external readers during rotation', async () => {
    // Strict allowlist rejects whitespace, colons, control chars, traversal
    expect(isSafeRecordId('abc-123_XYZ.1')).toBe(true);
    expect(isSafeRecordId('has space')).toBe(false);
    expect(isSafeRecordId('has:colon')).toBe(false);
    expect(isSafeRecordId('ctrl\u0000id')).toBe(false);
    expect(isSafeRecordId('a?b=c')).toBe(false);
    expect(isSafeRecordId('..')).toBe(false);
    expect(isSafeRecordId('.')).toBe(false);
    expect(isSafeRecordId('a/b')).toBe(false);
    expect(safeFileExtension('photo.jpg')).toBe('jpg');
    expect(safeFileExtension('noext')).toBe('bin');
    expect(safeFileExtension('evil.a/b')).toBe('bin');
    expect(safeFileExtension('.hidden')).toBe('bin');

    // Write-barrier classifies forEachAttachmentDisplayChunk, hasExistingData,
    // hasCompletedDeviceKeyRotation as readers (never queued behind mutations)
    let releaseWrite!: () => void;
    const ran: string[] = [];
    const barrier = new DeviceKeyWriteBarrier();
    const store = serializeDeviceKeyWrites(
      {
        savePage: async () => {
          ran.push('write:start');
          await new Promise<void>((r) => {
            releaseWrite = r;
          });
          ran.push('write:end');
        },
        forEachAttachmentDisplayChunk: async () => {
          ran.push('displayChunk');
        },
        hasExistingData: async () => {
          ran.push('hasExistingData');
          return true;
        },
        hasCompletedDeviceKeyRotation: async () => {
          ran.push('hasCompletedRotation');
          return false;
        },
        getPage: async () => {
          ran.push('externalRead');
          return null;
        },
        rotateDeviceKey: async () => {
          ran.push('rotate');
        },
      },
      barrier,
    );

    const w = store.savePage();
    await new Promise((r) => setImmediate(r));
    // All 3 newly classified readers must execute concurrently with an active write
    await Promise.all([
      store.forEachAttachmentDisplayChunk(),
      store.hasExistingData(),
      store.hasCompletedDeviceKeyRotation(),
    ]);
    expect(ran).toEqual(['write:start', 'displayChunk', 'hasExistingData', 'hasCompletedRotation']);

    // Now start rotation while write is STILL active; an UNRELATED external
    // getPage() MUST wait for rotation instead of slipping through guardedWriteDepth!
    const rot = store.rotateDeviceKey();
    const extRead = store.getPage();
    await new Promise((r) => setImmediate(r));
    expect(ran).not.toContain('externalRead');

    releaseWrite();
    await Promise.all([w, rot, extRead]);
    expect(ran.indexOf('rotate')).toBeLessThan(ran.indexOf('externalRead'));
  });
});
