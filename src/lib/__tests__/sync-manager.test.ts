import { SyncManager, type SyncState } from '../sync/manager';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { LocalStore } from '../storage/types';
import type { RemoteStore } from '../sync/types';
import type { Page, JournalContent } from 'canto-data';

// Mock encryption as passthrough
jest.mock('../encryption/utils', () => ({
  ...jest.requireActual('../encryption/utils'),
  aesGcmEncrypt: jest.fn((plaintext: string) => Promise.resolve(plaintext)),
  aesGcmDecrypt: jest.fn((ciphertext: string) => Promise.resolve(ciphertext)),
}));

// Mock password key derivation as passthrough (returns a fixed 32-byte key)
jest.mock('../encryption/password', () => ({
  ...jest.requireActual('../encryption/password'),
  deriveKey: jest.fn(() => Promise.resolve(new Uint8Array(32).fill(0xab))),
}));

// Mock AsyncStorage
const asyncStore: Record<string, string> = {};
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn((key: string) => Promise.resolve(asyncStore[key] ?? null)),
  setItem: jest.fn((key: string, value: string) => {
    asyncStore[key] = value;
    return Promise.resolve();
  }),
  removeItem: jest.fn((key: string) => {
    delete asyncStore[key];
    return Promise.resolve();
  }),
}));

function createMockRemoteStore(): RemoteStore {
  return {
    provider: 'gdrive',
    connect: jest.fn(),
    setAccessTokenRefresher: jest.fn(),
    disconnect: jest.fn(),
    isConnected: jest.fn().mockReturnValue(true),
    isRemotePath: jest.fn((path: string) => path.startsWith('gdrive://')),
    buildRemotePath: jest.fn(
      (journalId: string, filename: string) => `gdrive://${journalId}/attachments/${filename}`,
    ),
    listRemoteJournals: jest.fn().mockResolvedValue([]),
    uploadJournalMeta: jest.fn(),
    downloadJournalMeta: jest.fn().mockResolvedValue(null),
    uploadPage: jest.fn(),
    downloadPage: jest.fn().mockResolvedValue(null),
    deletePage: jest.fn(),
    uploadSyncIndex: jest.fn(),
    downloadSyncIndex: jest.fn().mockResolvedValue(null),
    uploadAttachment: jest.fn(),
    downloadAttachment: jest.fn(),
    deleteAttachment: jest.fn(),
    deleteJournal: jest.fn(),
  };
}

const makePage = (id: string, modified: number, deleted = false): Page => ({
  id,
  text: `Page ${id}`,
  date: '2026-03-12T10:00:00Z',
  tags: [],
  files: [],
  images: [],
  comments: [],
  modified,
  deleted,
});

const makeJournal = (pages: Page[]): JournalContent => ({
  id: 'j1',
  title: 'Test',
  icon: 'book',
  date: '2026-01-01T00:00:00Z',
  secure: false,
  salt: 'dGVzdHNhbHQ=',
  pages,
  settings: {
    use24h: false,
    previewTags: true,
    previewThumbnail: true,
    previewIcons: true,
    filterBar: true,
    sort: 'descending',
    autoLocation: false,
    remoteSync: true,
    autoSync: false,
  },
  version: 1,
});

function createMockLocalStore(journal: JournalContent | null): LocalStore {
  const pages = new Map(journal?.pages.map((page) => [page.id, page]) ?? []);
  return {
    initialize: jest.fn(),
    listJournals: jest.fn().mockResolvedValue(journal ? [journal] : []),
    getJournal: jest.fn().mockResolvedValue(journal),
    saveJournal: jest.fn(),
    deleteJournal: jest.fn(),
    getPage: jest
      .fn()
      .mockImplementation((_journalId: string, pageId: string) =>
        Promise.resolve(pages.get(pageId) ?? null),
      ),
    savePage: jest.fn(),
    deletePage: jest.fn(),
    saveAttachment: jest.fn(),
    getAttachment: jest.fn(),
    getAttachmentStorageSize: jest.fn().mockResolvedValue({ status: 'known', bytes: 6 }),
    deleteAttachment: jest.fn(),
    reencryptJournal: jest.fn(),
    reencryptAll: jest.fn(),
    recordFirstInstall: jest.fn(),
    hasExistingData: jest.fn().mockResolvedValue(false),
  };
}

beforeEach(() => {
  Object.keys(asyncStore).forEach((k) => delete asyncStore[k]);
  if (typeof sessionStorage !== 'undefined') sessionStorage.clear();
});

describe('SyncManager', () => {
  it('registers a Drive token refresher for a direct connection', async () => {
    const remote = createMockRemoteStore();
    const manager = new SyncManager(createMockLocalStore(null), remote);
    const refresh = jest.fn().mockResolvedValue('fresh-token');

    await manager.connectWithToken('expired-token', refresh);

    expect(remote.setAccessTokenRefresher).toHaveBeenCalledWith(refresh);
    expect(remote.connect).toHaveBeenCalledWith({ accessToken: 'expired-token' });
  });

  it('keeps the manager-scoped refresher installed after a run finishes (H13)', async () => {
    const remote = createMockRemoteStore();
    const manager = new SyncManager(createMockLocalStore(makeJournal([])), remote);
    const refresh = jest.fn().mockResolvedValue('fresh-token');

    await manager.runJournalSync('j1', 'token', undefined, refresh);

    // A finishing run must not remove protection a concurrent or debounced run needs.
    expect(remote.setAccessTokenRefresher).toHaveBeenCalledWith(refresh);
    expect(remote.setAccessTokenRefresher).not.toHaveBeenCalledWith(undefined);

    // Sign-out clears it.
    await manager.disconnect();
    expect(remote.setAccessTokenRefresher).toHaveBeenLastCalledWith(undefined);
  });

  describe('state management', () => {
    it('coalesces no-change sync progress notifications for large journals', async () => {
      const pages = Array.from({ length: 351 }, (_, index) => makePage(`p${index}`, index));
      const local = createMockLocalStore(makeJournal(pages));
      const remote = createMockRemoteStore();
      remote.downloadSyncIndex = jest
        .fn()
        .mockResolvedValue(
          Object.fromEntries(pages.map((page) => [page.id, { modified: page.modified }])),
        );
      const manager = new SyncManager(local, remote);
      const listener = jest.fn();
      manager.subscribe(listener);
      const now = jest.spyOn(Date, 'now').mockReturnValue(0);

      try {
        await manager.syncJournal('j1', 'token');
      } finally {
        now.mockRestore();
      }

      // Native scrolling runs separately, but touch handlers share the JS
      // thread with these notifications. One per catalog page makes a fast
      // no-op sync leave hundreds of renders queued behind it.
      expect(listener.mock.calls.length).toBeLessThanOrEqual(4);
    });

    it('returns idle state by default', () => {
      const local = createMockLocalStore(null);
      const manager = new SyncManager(local, createMockRemoteStore());

      const state = manager.getState('j1');
      expect(state).toEqual({ status: 'idle', lastSynced: null });
    });

    it('notifies listeners when state changes', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());
      const listener = jest.fn();

      manager.subscribe(listener);
      await manager.syncJournal('j1', 'token');

      // At minimum: syncing → idle
      expect(listener).toHaveBeenCalled();
      expect(listener.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('unsubscribe stops notifications', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());
      const listener = jest.fn();

      const unsub = manager.subscribe(listener);
      unsub();
      await manager.syncJournal('j1', 'token');

      expect(listener).not.toHaveBeenCalled();
    });

    it('transitions through syncing → idle on success', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());
      const states: SyncState[] = [];

      manager.subscribe(() => states.push({ ...manager.getState('j1') }));
      await manager.syncJournal('j1', 'token');

      expect(states[0].status).toBe('syncing');
      expect(states[states.length - 1].status).toBe('idle');
      expect(states[states.length - 1].lastSynced).toBeGreaterThan(0);
    });

    it('returns a discriminated user-facing outcome for completed and failed runs', async () => {
      const completedManager = new SyncManager(
        createMockLocalStore(makeJournal([])),
        createMockRemoteStore(),
      );
      await expect(completedManager.runJournalSync('j1', 'token')).resolves.toMatchObject({
        kind: 'completed',
        result: expect.any(Object),
      });

      const failedLocal = createMockLocalStore(makeJournal([]));
      (failedLocal.getJournal as jest.Mock).mockRejectedValueOnce(new Error('read failure'));
      const failedManager = new SyncManager(failedLocal, createMockRemoteStore());
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();
      try {
        await expect(failedManager.runJournalSync('j1', 'token')).resolves.toEqual({
          kind: 'failed',
        });
      } finally {
        consoleSpy.mockRestore();
      }
    });

    it('keeps a checkpoint across normal reload and resumes only after a new tab', async () => {
      const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
      const session = new Map<string, string>();
      Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        value: {
          getItem: (key: string) => session.get(key) ?? null,
          setItem: (key: string, value: string) => session.set(key, value),
          clear: () => session.clear(),
        },
      });
      const attachment = {
        id: 'chunked-video',
        path: '/local/chunked-video',
        name: 'chunked-video.mp4',
        type: 'file' as const,
        encrypted: false,
        deleted: false,
        content: {
          format: 'canto-chunked-v1' as const,
          byteLength: 80 * 1024 * 1024,
          chunkSize: 1024 * 1024,
          chunkCount: 80,
          generation: 'generation-1',
        },
      };
      const journal = makeJournal([{ ...makePage('p1', 1000), files: [attachment] }]);
      const local = createMockLocalStore(journal);
      const remote = createMockRemoteStore();
      const manager = new SyncManager(local, remote, true);
      const persisted = new Set<number>();
      local.forEachAttachmentChunk = jest.fn(async (_attachment, visitor, indexes) => {
        for (const index of indexes ?? []) await visitor(index, `frame-${index}`);
      });
      remote.listAttachmentChunkIndexes = jest.fn(async () => new Set(persisted));
      remote.uploadAttachmentChunk = jest.fn(async (_journalId, _id, _generation, index) => {
        persisted.add(index);
      });

      try {
        const first = await manager.syncJournal('j1', 'token');

        expect(first?.checkpointed).toBe(true);
        expect(manager.getState('j1').status).toBe('checkpointed');
        manager.scheduleSyncDebounced('j1', 'token');
        expect(manager.getState('j1')).toMatchObject({
          status: 'checkpointed',
          requiresFreshRenderer: true,
        });
        expect(asyncStore['canto:lastSync:j1']).toBeUndefined();
        expect(asyncStore['canto:lastRemoteSalt:j1']).toBeUndefined();
        // sessionStorage survives a normal reload. The next manager must keep
        // the renderer-safety stop rather than reopening native-heavy work.
        // Text-only work may still sync (M11), but no further chunk is opened.
        const reloadedManager = new SyncManager(local, remote, true);
        const persistedBeforeReload = persisted.size;
        await expect(reloadedManager.syncJournal('j1', 'token')).resolves.toMatchObject({
          checkpointed: true,
          requiresFreshRenderer: true,
        });
        expect(reloadedManager.getState('j1')).toMatchObject({
          status: 'checkpointed',
          requiresFreshRenderer: true,
        });
        expect(persisted.size).toBe(persistedBeforeReload);
        expect(persisted.size).toBeLessThan(80);

        // A closed tab starts a new sessionStorage lifetime and can use the
        // immutable chunks published before the checkpoint to finish safely.
        session.clear();
        const newTabManager = new SyncManager(local, remote, true);
        const resumed = await newTabManager.syncJournal('j1', 'token');

        expect(resumed?.checkpointed).toBeFalsy();
        expect(persisted.size).toBe(80);
        expect(newTabManager.getState('j1').status).toBe('idle');
      } finally {
        if (originalSessionStorage) {
          Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
        } else {
          delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
        }
      }
    });

    it('keeps cancellation distinct when the renderer lifetime budget still has capacity', async () => {
      const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
      const session = new Map<string, string>();
      Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        value: {
          getItem: (key: string) => session.get(key) ?? null,
          setItem: (key: string, value: string) => session.set(key, value),
          clear: () => session.clear(),
        },
      });
      const attachment = {
        id: 'chunked-video',
        path: '/local/chunked-video',
        name: 'chunked-video.mp4',
        type: 'file' as const,
        encrypted: false,
        deleted: false,
        content: {
          format: 'canto-chunked-v1' as const,
          byteLength: 512,
          chunkSize: 512,
          chunkCount: 1,
          generation: 'generation-1',
        },
      };
      const journal = makeJournal([{ ...makePage('p1', 1000), files: [attachment] }]);
      const local = createMockLocalStore(journal);
      const remote = createMockRemoteStore();
      const manager = new SyncManager(local, remote, true);
      let releaseUpload!: () => void;
      let markUploadStarted!: () => void;
      const uploadStarted = new Promise<void>((resolve) => {
        markUploadStarted = resolve;
      });
      local.forEachAttachmentChunk = jest.fn(async (_attachment, visitor, indexes) => {
        for (const index of indexes ?? []) await visitor(index, `frame-${index}`);
      });
      remote.listAttachmentChunkIndexes = jest.fn(async () => new Set<number>());
      remote.uploadAttachmentChunk = jest.fn(
        async () =>
          new Promise<void>((resolve) => {
            releaseUpload = resolve;
            markUploadStarted();
          }),
      );

      try {
        const sync = manager.syncJournal('j1', 'token');
        await uploadStarted;
        manager.cancelSync('j1');
        releaseUpload();

        await expect(sync).resolves.toBeNull();
        expect(manager.getState('j1').status).toBe('idle');
        expect(manager.getState('j1').requiresFreshRenderer).toBeUndefined();
      } finally {
        if (originalSessionStorage) {
          Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage);
        } else {
          delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
        }
      }
    });

    it('transitions to error on failure', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      (local.getJournal as jest.Mock).mockRejectedValueOnce(new Error('read failure'));
      const manager = new SyncManager(local, createMockRemoteStore());
      const states: SyncState[] = [];

      manager.subscribe(() => states.push({ ...manager.getState('j1') }));
      await manager.syncJournal('j1', 'token');

      const lastState = states[states.length - 1];
      expect(lastState.status).toBe('error');
      expect(lastState.error).toContain('read failure');
    });
  });

  describe('progress tracking', () => {
    it('reports progress during sync', async () => {
      const pages = [makePage('p1', 1000), makePage('p2', 2000), makePage('p3', 3000)];
      const journal = makeJournal(pages);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());
      const progressUpdates: Array<{ current: number; total: number }> = [];

      manager.subscribe(() => {
        const state = manager.getState('j1');
        if (state.progress) {
          progressUpdates.push({ ...state.progress });
        }
      });

      await manager.syncJournal('j1', 'token');

      // Should have progress updates for each page
      expect(progressUpdates.length).toBeGreaterThanOrEqual(1);
      const last = progressUpdates[progressUpdates.length - 1];
      expect(last.current).toBe(3);
      expect(last.total).toBe(3);
    });

    it('progress is cleared after sync completes', async () => {
      const journal = makeJournal([makePage('p1', 1000)]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.syncJournal('j1', 'token');

      const state = manager.getState('j1');
      expect(state.status).toBe('idle');
      expect(state.progress).toBeUndefined();
    });
  });

  describe('concurrent sync prevention', () => {
    it('prevents concurrent syncs for the same journal', async () => {
      const journal = makeJournal([makePage('p1', 1000)]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());

      // Start two syncs at the same time
      const [result1, result2] = await Promise.all([
        manager.syncJournal('j1', 'token'),
        manager.syncJournal('j1', 'token'),
      ]);

      // One should succeed, the other should be null (locked out)
      const results = [result1, result2];
      expect(results.filter((r) => r === null)).toHaveLength(1);
      expect(results.filter((r) => r !== null)).toHaveLength(1);
    });

    it('allows syncing different journals concurrently', async () => {
      const j1 = makeJournal([makePage('p1', 1000)]);
      const j2 = { ...makeJournal([makePage('p2', 2000)]), id: 'j2' };
      const local = createMockLocalStore(j1);
      (local.listJournals as jest.Mock).mockResolvedValue([j1, j2]);
      (local.getJournal as jest.Mock).mockImplementation((id: string) => {
        if (id === 'j1') return Promise.resolve(j1);
        if (id === 'j2') return Promise.resolve(j2);
        return Promise.resolve(null);
      });
      const manager = new SyncManager(local, createMockRemoteStore());

      const [r1, r2] = await Promise.all([
        manager.syncJournal('j1', 'token'),
        manager.syncJournal('j2', 'token'),
      ]);

      expect(r1).not.toBeNull();
      expect(r2).not.toBeNull();
    });

    it('cancels an in-flight attachment upload without recording a successful sync', async () => {
      const attachment = {
        id: 'video',
        path: '/local/large-video.mp4',
        name: 'large-video.mp4',
        type: 'file' as const,
        encrypted: false,
        deleted: false,
      };
      const journal = makeJournal([{ ...makePage('p1', 1000), files: [attachment] }]);
      const local = createMockLocalStore(journal);
      const remote = createMockRemoteStore();
      const manager = new SyncManager(local, remote);
      let releaseRead!: (data: string) => void;
      let markReadStarted!: () => void;
      const readStarted = new Promise<void>((resolve) => {
        markReadStarted = resolve;
      });
      (local.getAttachment as jest.Mock).mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            releaseRead = resolve;
            markReadStarted();
          }),
      );

      const sync = manager.syncJournal('j1', 'token');
      await readStarted;
      manager.cancelSync('j1');
      releaseRead('base64-video-data');

      await expect(sync).resolves.toBeNull();
      expect(remote.uploadAttachment).not.toHaveBeenCalled();
      expect(remote.uploadPage).not.toHaveBeenCalled();
      expect(manager.getState('j1')).toEqual({ status: 'idle', lastSynced: null });
      expect(asyncStore['canto:lastSync:j1']).toBeUndefined();
    });
  });

  describe('lastKnownRemoteSalt tracking (cross-device password change protection)', () => {
    it('stores remote salt in AsyncStorage after successful sync', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const remote = createMockRemoteStore();
      // Remote registry returns the same salt as local journal (no key change scenario)
      (remote.listRemoteJournals as jest.Mock).mockResolvedValue([
        { id: 'j1', title: 'Test', salt: 'dGVzdHNhbHQ=', encrypted: false, lastModified: 0 },
      ]);
      const manager = new SyncManager(local, remote);

      await manager.syncJournal('j1', 'token');

      expect(asyncStore['canto:lastRemoteSalt:j1']).toBe('dGVzdHNhbHQ=');
    });

    it('passes stored salt to engine on subsequent sync (via local.getJournal call)', async () => {
      // Pre-seed the lastKnownRemoteSalt in AsyncStorage
      asyncStore['canto:lastRemoteSalt:j1'] = 'dGVzdHNhbHQ=';
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const remote = createMockRemoteStore();
      (remote.listRemoteJournals as jest.Mock).mockResolvedValue([
        { id: 'j1', title: 'Test', salt: 'dGVzdHNhbHQ=', encrypted: false, lastModified: 0 },
      ]);
      const manager = new SyncManager(local, remote);

      // Should not throw — local salt matches both stored and remote salt
      const result = await manager.syncJournal('j1', 'token');
      expect(result).not.toBeNull();
    });

    it('aborts sync when remote salt changed externally (using stored lastKnownRemoteSalt)', async () => {
      // Seed: previous sync stored OLD_SALT
      asyncStore['canto:lastRemoteSalt:j1'] = 'b2xkc2FsdA==';
      const journal = makeJournal([]); // local salt = 'dGVzdHNhbHQ=' (default from makeJournal)
      // Override local salt to match the previously stored salt
      journal.salt = 'b2xkc2FsdA==';
      const local = createMockLocalStore(journal);
      const remote = createMockRemoteStore();
      // Remote now has DIFFERENT salt (changed by another device)
      (remote.listRemoteJournals as jest.Mock).mockResolvedValue([
        { id: 'j1', title: 'Test', salt: 'bmV3c2FsdA==', encrypted: false, lastModified: 0 },
      ]);
      const manager = new SyncManager(local, remote);

      const result = await manager.syncJournal('j1', 'token');
      expect(result).toBeNull(); // sync failed
      expect(manager.getState('j1').status).toBe('error');
      expect(manager.getState('j1').error).toMatch(/changed on another device/i);
    });

    it('does NOT store remote salt on failed sync', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      (local.getJournal as jest.Mock).mockRejectedValueOnce(new Error('read failure'));
      const remote = createMockRemoteStore();
      (remote.listRemoteJournals as jest.Mock).mockResolvedValue([
        { id: 'j1', title: 'Test', salt: 'somesalt', encrypted: false, lastModified: 0 },
      ]);
      const manager = new SyncManager(local, remote);

      await manager.syncJournal('j1', 'token');

      expect(asyncStore['canto:lastRemoteSalt:j1']).toBeUndefined();
    });

    it('exposes a method to seed lastKnownRemoteSalt (used by cloud import)', async () => {
      const local = createMockLocalStore(null);
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.recordRemoteSalt('j1', 'importedsalt==');

      expect(asyncStore['canto:lastRemoteSalt:j1']).toBe('importedsalt==');
    });

    it('forgetJournal clears all sync state for a deleted journal', async () => {
      // Pre-seed sync state
      asyncStore['canto:lastSync:j1'] = '1700000000000';
      asyncStore['canto:lastRemoteSalt:j1'] = 'oldsalt==';
      const local = createMockLocalStore(null);
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.forgetJournal('j1');

      expect(asyncStore['canto:lastSync:j1']).toBeUndefined();
      expect(asyncStore['canto:lastRemoteSalt:j1']).toBeUndefined();
      // Other journals' state must be untouched
      asyncStore['canto:lastSync:j2'] = '1700000000000';
      await manager.forgetJournal('j1');
      expect(asyncStore['canto:lastSync:j2']).toBeDefined();
    });
  });

  describe('lastSynced persistence', () => {
    it('stores lastSynced in AsyncStorage', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.syncJournal('j1', 'token');

      expect(asyncStore['canto:lastSync:j1']).toBeDefined();
      const stored = parseInt(asyncStore['canto:lastSync:j1'], 10);
      expect(stored).toBeGreaterThan(0);
    });

    it('loads lastSynced from AsyncStorage', async () => {
      asyncStore['canto:lastSync:j1'] = '1700000000000';
      const local = createMockLocalStore(null);
      const manager = new SyncManager(local, createMockRemoteStore());

      const lastSynced = await manager.loadLastSynced('j1');
      expect(lastSynced).toBe(1700000000000);
    });

    it('returns null for never-synced journals', async () => {
      const local = createMockLocalStore(null);
      const manager = new SyncManager(local, createMockRemoteStore());

      const lastSynced = await manager.loadLastSynced('j1');
      expect(lastSynced).toBeNull();
    });
  });

  describe('derivedKey passthrough', () => {
    it('passes a private copy of derivedKey to local.getJournal and zeroes it after sync', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const observedKeys: Uint8Array[] = [];
      (local.getJournal as jest.Mock).mockImplementation(async (_id: string, k?: Uint8Array) => {
        if (k) observedKeys.push(new Uint8Array(k));
        return journal;
      });
      const manager = new SyncManager(local, createMockRemoteStore());
      const key = new Uint8Array(32).fill(7);

      await manager.syncJournal('j1', 'token', key);

      expect(observedKeys).toHaveLength(1);
      expect(observedKeys[0]).toEqual(key);
      // Caller's key buffer is untouched, while SyncManager's private copy was zeroed in finally
      expect(key.every((b) => b === 7)).toBe(true);
      const passedRef = (local.getJournal as jest.Mock).mock.calls[0][1] as Uint8Array;
      expect(passedRef).not.toBe(key);
      expect(passedRef.every((b) => b === 0)).toBe(true);
    });

    it('passes a private copy of derivedKey to local.savePage when downloading', async () => {
      const remotePage = makePage('p1', 1000);
      // Only a secure journal writes a password layer locally (M11).
      const journal = { ...makeJournal([]), secure: true };
      const local = createMockLocalStore(journal);
      const observedKeys: Uint8Array[] = [];
      (local.savePage as jest.Mock).mockImplementation(
        async (_jId: string, _page: unknown, k?: Uint8Array) => {
          if (k) observedKeys.push(new Uint8Array(k));
        },
      );
      const remote = createMockRemoteStore();
      const manager = new SyncManager(local, remote);
      const key = new Uint8Array(32).fill(9);

      // Make the remote store return a page to download via sync index
      (remote.downloadSyncIndex as jest.Mock).mockResolvedValueOnce({
        p1: { modified: 1000 },
      });
      (remote.downloadPage as jest.Mock).mockResolvedValueOnce(JSON.stringify(remotePage));

      await manager.syncJournal('j1', 'token', key);

      expect(local.savePage).toHaveBeenCalledWith('j1', remotePage, expect.any(Uint8Array), true);
      expect(observedKeys).toHaveLength(1);
      expect(observedKeys[0]).toEqual(key);
    });
  });

  describe('syncKey derivation iterations', () => {
    it('uses DEFAULT_KDF_ITERATIONS when journal.kdfIterations is undefined', async () => {
      const { deriveKey } = require('../encryption/password');
      const { DEFAULT_KDF_ITERATIONS } = jest.requireActual('../encryption/password');
      const journal = makeJournal([]);
      // kdfIterations is undefined on this journal
      expect(journal.kdfIterations).toBeUndefined();

      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.syncJournal('j1', 'token');

      expect(deriveKey).toHaveBeenCalledWith('', expect.any(Uint8Array), DEFAULT_KDF_ITERATIONS);
    });

    it('uses journal.kdfIterations when present', async () => {
      const { deriveKey } = require('../encryption/password');
      const journal = { ...makeJournal([]), kdfIterations: 100_000 };
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.syncJournal('j1', 'token');

      expect(deriveKey).toHaveBeenCalledWith('', expect.any(Uint8Array), 100_000);
    });
  });

  describe('token management', () => {
    it('connects with token before each sync', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const remote = createMockRemoteStore();
      const manager = new SyncManager(local, remote);

      await manager.syncJournal('j1', 'token-1');
      expect(remote.connect).toHaveBeenCalledWith({ accessToken: 'token-1' });

      await manager.syncJournal('j1', 'token-2');
      expect(remote.connect).toHaveBeenCalledWith({ accessToken: 'token-2' });
    });

    it('exposes direct connect, disconnect, and remote-store access', async () => {
      const remote = createMockRemoteStore();
      const manager = new SyncManager(createMockLocalStore(null), remote);

      await manager.connectWithToken('direct-token');
      await manager.disconnect();

      expect(remote.connect).toHaveBeenCalledWith({ accessToken: 'direct-token' });
      expect(remote.disconnect).toHaveBeenCalledTimes(1);
      expect(manager.getRemoteStore()).toBe(remote);
    });
  });

  describe('cancellation and scheduling cleanup', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('restores persisted sync state when cancellation wins after an AsyncStorage write', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const remote = createMockRemoteStore();
      (remote.listRemoteJournals as jest.Mock)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'j1', title: 'Test', lastModified: 1, salt: 'remote-salt' }]);
      const manager = new SyncManager(local, remote);
      asyncStore['canto:lastRemoteSalt:j1'] = 'previous-salt';
      const setItem = AsyncStorage.setItem as jest.Mock;
      const original = setItem.getMockImplementation();
      setItem.mockImplementation(async (key: string, value: string) => {
        asyncStore[key] = value;
        manager.cancelSync('j1');
      });
      try {
        await expect(manager.syncJournal('j1', 'token')).resolves.toBeNull();
        expect(asyncStore['canto:lastRemoteSalt:j1']).toBe('previous-salt');
        expect(manager.getState('j1').status).toBe('idle');
      } finally {
        setItem.mockImplementation(original!);
      }
    });

    it('never starts or retains a persistence write once its run has been cancelled', async () => {
      const manager = new SyncManager(
        createMockLocalStore(makeJournal([])),
        createMockRemoteStore(),
      );
      const persistForRun = (
        manager as unknown as {
          persistForRun: (
            key: string,
            value: string,
            controller: AbortController,
            isCurrentRun: () => boolean,
          ) => Promise<void>;
        }
      ).persistForRun.bind(manager);
      const getItem = AsyncStorage.getItem as jest.Mock;
      const setItem = AsyncStorage.setItem as jest.Mock;
      const originalGet = getItem.getMockImplementation();
      const originalSet = setItem.getMockImplementation();
      try {
        const beforeRead = new AbortController();
        beforeRead.abort();
        await expect(persistForRun('key', 'value', beforeRead, () => true)).rejects.toThrow(
          'Sync cancelled',
        );

        const afterRead = new AbortController();
        getItem.mockImplementationOnce(async () => {
          afterRead.abort();
          return 'previous';
        });
        await expect(persistForRun('key', 'value', afterRead, () => true)).rejects.toThrow(
          'Sync cancelled',
        );

        asyncStore.key = 'previous';
        const afterWrite = new AbortController();
        setItem.mockImplementationOnce(async (key: string, value: string) => {
          asyncStore[key] = value;
          afterWrite.abort();
        });
        await expect(persistForRun('key', 'value', afterWrite, () => true)).rejects.toThrow(
          'Sync cancelled',
        );
        expect(asyncStore.key).toBe('previous');
      } finally {
        getItem.mockImplementation(originalGet!);
        setItem.mockImplementation(originalSet!);
      }
    });

    it('stops cleanly when cancellation occurs during either persisted-state read', async () => {
      const getItem = AsyncStorage.getItem as jest.Mock;
      const original = getItem.getMockImplementation();
      try {
        for (const cancelOnCall of [1, 2]) {
          let calls = 0;
          const manager = new SyncManager(
            createMockLocalStore(makeJournal([])),
            createMockRemoteStore(),
          );
          getItem.mockImplementation(async () => {
            calls++;
            if (calls === cancelOnCall) manager.cancelSync('j1');
            return null;
          });
          await expect(manager.syncJournal('j1', 'token')).resolves.toBeNull();
          expect(manager.getState('j1').status).toBe('idle');
        }
      } finally {
        getItem.mockImplementation(original!);
      }
    });

    it('still syncs text-only work on a spent renderer and keeps reporting it as spent (M11)', async () => {
      const manager = new SyncManager(
        createMockLocalStore(makeJournal([])),
        createMockRemoteStore(),
        true,
      );
      (
        manager as unknown as { rendererWorkLedger: { requireFreshRenderer(): void } }
      ).rendererWorkLedger.requireFreshRenderer();

      await expect(manager.syncJournal('j1', 'token')).resolves.toMatchObject({
        requiresFreshRenderer: true,
      });
      expect(manager.getState('j1')).toMatchObject({
        status: 'idle',
        requiresFreshRenderer: true,
      });
    });

    it('keeps an otherwise successful sync successful when recording remote salt fails', async () => {
      const remote = createMockRemoteStore();
      (remote.listRemoteJournals as jest.Mock)
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('registry temporarily unavailable'));
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      try {
        await expect(
          new SyncManager(createMockLocalStore(makeJournal([])), remote).syncJournal('j1', 'token'),
        ).resolves.toMatchObject({ uploaded: [], downloaded: [] });
        expect(warn).toHaveBeenCalledWith(
          '[Canto] Failed to record remote salt for j1:',
          expect.any(String),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('cancels scheduled work through cancelSync, dispose, and cancelAllSyncs', () => {
      const remote = createMockRemoteStore();
      const manager = new SyncManager(createMockLocalStore(makeJournal([])), remote);

      manager.scheduleSyncDebounced('j1', 'token', undefined, 100);
      manager.cancelSync('j1');
      manager.scheduleSyncDebounced('j2', 'token', undefined, 100);
      manager.dispose();
      manager.scheduleSyncDebounced('j3', 'token', undefined, 100);
      manager.cancelAllSyncs();
      jest.advanceTimersByTime(100);

      expect(remote.connect).not.toHaveBeenCalled();
    });

    it('reports a missing salt as a sync error', async () => {
      const journal = { ...makeJournal([]), salt: undefined } as unknown as JournalContent;
      const manager = new SyncManager(createMockLocalStore(journal), createMockRemoteStore());

      await expect(manager.syncJournal('j1', 'token')).resolves.toBeNull();
      expect(manager.getState('j1').error).toContain('has no salt');
    });

    it('reports a pending web checkpoint as the default state for an untouched journal', () => {
      const manager = new SyncManager(createMockLocalStore(null), createMockRemoteStore(), true);
      (
        manager as unknown as { rendererWorkLedger: { requireFreshRenderer(): void } }
      ).rendererWorkLedger.requireFreshRenderer();

      // No state has ever been recorded for this journal, so getState must fall
      // back to the renderer-safety checkpoint rather than reporting idle.
      expect(manager.getState('never-synced')).toEqual({
        status: 'checkpointed',
        lastSynced: null,
        requiresFreshRenderer: true,
      });
    });

    it('classifies a text-only run on a spent renderer as completed (M11)', async () => {
      const remote = createMockRemoteStore();
      const manager = new SyncManager(createMockLocalStore(makeJournal([])), remote, true);
      (
        manager as unknown as { rendererWorkLedger: { requireFreshRenderer(): void } }
      ).rendererWorkLedger.requireFreshRenderer();

      await expect(manager.runJournalSync('j1', 'token')).resolves.toMatchObject({
        kind: 'completed',
        result: { requiresFreshRenderer: true },
      });
      expect(remote.connect).toHaveBeenCalled();
    });

    it('classifies a run cancelled before publishing as cancelled', async () => {
      const manager = new SyncManager(
        createMockLocalStore(makeJournal([])),
        createMockRemoteStore(),
      );
      const getItem = AsyncStorage.getItem as jest.Mock;
      const original = getItem.getMockImplementation();
      try {
        getItem.mockImplementationOnce(async () => {
          manager.cancelSync('j1');
          return null;
        });

        await expect(manager.runJournalSync('j1', 'token')).resolves.toEqual({
          kind: 'cancelled',
        });
      } finally {
        getItem.mockImplementation(original!);
      }
    });

    it('reports already-running while a journal run still holds its lock', async () => {
      const local = createMockLocalStore(makeJournal([]));
      let releaseList!: (journals: JournalContent[]) => void;
      (local.listJournals as jest.Mock).mockImplementationOnce(
        () => new Promise<JournalContent[]>((resolve) => (releaseList = resolve)),
      );
      const manager = new SyncManager(local, createMockRemoteStore());

      const first = manager.runJournalSync('j1', 'token');
      await expect(manager.runJournalSync('j1', 'token')).resolves.toEqual({
        kind: 'already-running',
      });

      // Let the held run progress to the awaited catalog lookup before releasing it.
      await jest.advanceTimersByTimeAsync(0);
      releaseList([makeJournal([])]);
      await expect(first).resolves.toMatchObject({ kind: 'completed' });
    });

    it('aborts the run when cancellation lands while reconnecting', async () => {
      const remote = createMockRemoteStore();
      const manager = new SyncManager(createMockLocalStore(makeJournal([])), remote);
      (remote.connect as jest.Mock).mockImplementationOnce(async () => {
        manager.cancelSync('j1');
      });

      await expect(manager.syncJournal('j1', 'token')).resolves.toBeNull();
      expect(manager.getState('j1').status).toBe('idle');
    });

    it('removes a freshly written value when cancellation wins right after the write', async () => {
      const manager = new SyncManager(
        createMockLocalStore(makeJournal([])),
        createMockRemoteStore(),
      );
      const persistForRun = (
        manager as unknown as {
          persistForRun: (
            key: string,
            value: string,
            controller: AbortController,
            isCurrentRun: () => boolean,
          ) => Promise<void>;
        }
      ).persistForRun.bind(manager);
      const setItem = AsyncStorage.setItem as jest.Mock;
      const removeItem = AsyncStorage.removeItem as jest.Mock;
      const originalSet = setItem.getMockImplementation();
      const originalRemove = removeItem.getMockImplementation();
      try {
        delete asyncStore.key;
        const afterWrite = new AbortController();
        setItem.mockImplementationOnce(async (key: string, value: string) => {
          asyncStore[key] = value;
          afterWrite.abort();
        });

        await expect(persistForRun('key', 'value', afterWrite, () => true)).rejects.toThrow(
          'Sync cancelled',
        );
        expect(removeItem).toHaveBeenCalledWith('key');
        expect(asyncStore.key).toBeUndefined();
      } finally {
        setItem.mockImplementation(originalSet!);
        removeItem.mockImplementation(originalRemove!);
      }
    });
  });

  describe('error recovery', () => {
    it('returns to idle after error — can retry sync', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());

      // First sync fails
      (local.getJournal as jest.Mock).mockRejectedValueOnce(new Error('network'));
      await manager.syncJournal('j1', 'token');
      expect(manager.getState('j1').status).toBe('error');

      // Retry succeeds (getJournal back to normal)
      (local.getJournal as jest.Mock).mockResolvedValueOnce(journal);
      const result = await manager.syncJournal('j1', 'token');
      expect(result).not.toBeNull();
      expect(manager.getState('j1').status).toBe('idle');
    });

    it('preserves lastSynced from before the error', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());

      // First sync succeeds
      await manager.syncJournal('j1', 'token');
      const lastSynced = manager.getState('j1').lastSynced;
      expect(lastSynced).toBeGreaterThan(0);

      // Second sync fails
      (local.getJournal as jest.Mock).mockRejectedValueOnce(new Error('fail'));
      await manager.syncJournal('j1', 'token');

      const errorState = manager.getState('j1');
      expect(errorState.status).toBe('error');
      expect(errorState.lastSynced).toBe(lastSynced);
    });

    it('error message is captured in state', async () => {
      const local = createMockLocalStore(makeJournal([]));
      (local.getJournal as jest.Mock).mockRejectedValueOnce(new Error('Drive API error (401)'));
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.syncJournal('j1', 'token');

      expect(manager.getState('j1').error).toBe('Drive API error (401)');
    });

    it('non-Error throws are captured as strings', async () => {
      const local = createMockLocalStore(makeJournal([]));
      (local.getJournal as jest.Mock).mockRejectedValueOnce('string error');
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.syncJournal('j1', 'token');

      expect(manager.getState('j1').error).toBe('string error');
    });

    it('captures errorStack from Error objects', async () => {
      const local = createMockLocalStore(makeJournal([]));
      (local.getJournal as jest.Mock).mockRejectedValueOnce(new Error('stack test'));
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.syncJournal('j1', 'token');

      expect(manager.getState('j1').errorStack).toBeDefined();
      expect(manager.getState('j1').errorStack).toContain('stack test');
    });

    it('errorStack is undefined for non-Error throws', async () => {
      const local = createMockLocalStore(makeJournal([]));
      (local.getJournal as jest.Mock).mockRejectedValueOnce('plain string');
      const manager = new SyncManager(local, createMockRemoteStore());

      await manager.syncJournal('j1', 'token');

      expect(manager.getState('j1').errorStack).toBeUndefined();
    });
  });

  describe('multiple listeners', () => {
    it('notifies all listeners on state change', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());
      const listener1 = jest.fn();
      const listener2 = jest.fn();

      manager.subscribe(listener1);
      manager.subscribe(listener2);
      await manager.syncJournal('j1', 'token');

      expect(listener1).toHaveBeenCalled();
      expect(listener2).toHaveBeenCalled();
    });

    it('unsubscribing one listener does not affect others', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());
      const listener1 = jest.fn();
      const listener2 = jest.fn();

      const unsub1 = manager.subscribe(listener1);
      manager.subscribe(listener2);
      unsub1();
      await manager.syncJournal('j1', 'token');

      expect(listener1).not.toHaveBeenCalled();
      expect(listener2).toHaveBeenCalled();
    });
  });

  describe('debounced sync', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('debounces sync calls', async () => {
      const journal = makeJournal([]);
      const local = createMockLocalStore(journal);
      const manager = new SyncManager(local, createMockRemoteStore());

      // Schedule three syncs rapidly
      manager.scheduleSyncDebounced('j1', 'token', undefined, 1000);
      manager.scheduleSyncDebounced('j1', 'token', undefined, 1000);
      manager.scheduleSyncDebounced('j1', 'token', undefined, 1000);

      // Only the last one should fire
      jest.advanceTimersByTime(1000);

      // Flush the promise queue so the async sync completes
      // Switch to real timers to await the full async chain
      jest.useRealTimers();
      await new Promise((r) => setTimeout(r, 50));
      jest.useFakeTimers();

      // The engine uses a single immutable journal snapshot for content and index.
      expect(local.getJournal).toHaveBeenCalledTimes(1);
      // listJournals called once to resolve sync key from salt
      expect(local.listJournals).toHaveBeenCalledTimes(1);
    });

    it('debounced sync errors are captured in state (not unhandled)', async () => {
      const local = createMockLocalStore(makeJournal([]));
      (local.getJournal as jest.Mock).mockRejectedValue(new Error('debounce fail'));
      const remote = createMockRemoteStore();
      const manager = new SyncManager(local, remote);

      manager.scheduleSyncDebounced('j1', 'token', undefined, 100);

      // Advance past the debounce delay
      jest.advanceTimersByTime(100);

      // The debounced callback fires syncJournal which is async.
      // We need to flush microtasks until the async chain completes.
      // Use real timers temporarily to await the async work.
      jest.useRealTimers();
      // Wait for the async sync to complete
      await new Promise((r) => setTimeout(r, 50));

      expect(manager.getState('j1').status).toBe('error');
      expect(manager.getState('j1').error).toBe('debounce fail');

      jest.useFakeTimers();
    });
  });
});
