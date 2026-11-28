/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.4 (Batch 4) — Real-layer SyncManager E2E tests.
 *
 * Real SyncManager + SyncEngine + native LocalStore + GDriveRemoteStore over an
 * in-memory Drive. Only the Drive HTTP layer and the filesystem are simulated.
 *
 * Covers:
 * - E2E-4.6 (H13, H14, M10, M11): fail-closed secure sync, lock release on
 *   storage failure, debounce re-queue, sign-out cancellation, manager-scoped
 *   refresher, surfaced download failures, redacted errors, Web ledger text sync
 */
import type { JournalContent, Page } from 'canto-data';
import AsyncStorage from '@react-native-async-storage/async-storage';

const mockFs: Record<string, string | Uint8Array> = {};
let mockActiveDocRoot = '/device-a-docs';

jest.mock('expo-file-system', () => {
  class MockFile {
    uri: string;
    constructor(...parts: any[]) {
      this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
    }
    get name() {
      return this.uri.split('/').pop() ?? '';
    }
    get exists() {
      return this.uri in mockFs;
    }
    get size() {
      const val = mockFs[this.uri];
      if (!val) return 0;
      return typeof val === 'string' ? Buffer.byteLength(val, 'utf8') : val.byteLength;
    }
    create() {
      if (!(this.uri in mockFs)) mockFs[this.uri] = '';
    }
    write(content: string | Uint8Array) {
      mockFs[this.uri] = content;
    }
    text() {
      const val = mockFs[this.uri];
      return Promise.resolve(typeof val === 'string' ? val : '');
    }
    delete() {
      delete mockFs[this.uri];
    }
    move(target: any) {
      mockFs[target.uri] = mockFs[this.uri];
      delete mockFs[this.uri];
    }
  }
  class MockDirectory {
    uri: string;
    constructor(...parts: any[]) {
      this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
    }
    get name() {
      return this.uri.split('/').pop() ?? '';
    }
    get exists() {
      return Object.keys(mockFs).some((key) => key.startsWith(`${this.uri}/`));
    }
    create() {}
    list() {
      const prefix = `${this.uri}/`;
      const out: any[] = [];
      const seen = new Set<string>();
      for (const key of Object.keys(mockFs)) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (!rest.includes('/')) out.push(new MockFile(key));
        else {
          const dir = prefix + rest.split('/')[0];
          if (!seen.has(dir)) {
            seen.add(dir);
            out.push(new MockDirectory(dir));
          }
        }
      }
      return out;
    }
    delete() {
      for (const key of Object.keys(mockFs)) {
        if (key === this.uri || key.startsWith(`${this.uri}/`)) delete mockFs[key];
      }
    }
  }
  return {
    Paths: {
      get document() {
        return { uri: mockActiveDocRoot };
      },
      cache: { uri: '/mock-cache' },
    },
    File: MockFile,
    Directory: MockDirectory,
  };
});

jest.mock('../sync/gdrive/api');

import * as api from '../sync/gdrive/api';
import { InMemoryDrive } from './helpers/in-memory-drive';
import { GDriveRemoteStore } from '../sync/gdrive/store';
import { SyncManager } from '../sync/manager';
import { createLocalStore as createNativeLocalStore } from '../storage/local';
import { createEncryptionService } from '../encryption';
import { deriveKey } from '../encryption/password';
import { base64ToUint8, uint8ToBase64 } from '../encryption/utils';
import { chunkedContentForByteLength } from '../storage/attachment-content';

const mockedApi = api as jest.Mocked<typeof api>;
const encryption = createEncryptionService();

function page(id: string, text: string, modified: number): Page {
  return {
    id,
    text,
    date: '2026-05-01T12:00:00.000Z',
    tags: [],
    images: [],
    files: [],
    comments: [],
    modified,
    deleted: false,
  };
}

function journal(id: string, salt: string, secure: boolean, pages: Page[]): JournalContent {
  return {
    id,
    title: 'Secret Diary Title',
    icon: 'book',
    date: '2026-05-01T00:00:00.000Z',
    secure,
    salt,
    kdfIterations: 1000,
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
      autoSync: true,
      syncProvider: 'gdrive',
    },
    version: 1,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timed out');
    await tick(5);
  }
}

describe('Plan 21.4 Batch 4 — SyncManager E2E', () => {
  const drive = new InMemoryDrive(mockedApi);
  let salt: string;
  let key: Uint8Array;

  beforeAll(async () => {
    salt = uint8ToBase64(new Uint8Array(16).fill(47));
    key = await deriveKey('pw', base64ToUint8(salt), 1000);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(mockFs)) delete mockFs[k];
    (globalThis as any).__secureStoreClear?.();
    (globalThis as any).__asyncStoreClear?.();
    drive.setup({ strictNotFound: true });
    mockActiveDocRoot = '/manager-docs';
  });

  afterEach(() => {
    delete (globalThis as any).sessionStorage;
  });

  async function setup(webCheckpointing = false) {
    const local = createNativeLocalStore(encryption);
    await local.initialize();
    const remote = new GDriveRemoteStore();
    const manager = new SyncManager(local, remote, webCheckpointing);
    return { local, remote, manager };
  }

  it('E2E-4.6 (H13, H14, M10, M11): the manager fails closed, never leaks its lock, re-queues debounced work, cancels on sign-out, and redacts errors', async () => {
    const { local, remote, manager } = await setup();
    await local.saveJournal(journal('j-1', salt, true, [page('p1', 'one', 1000)]), key);
    await local.saveJournal(journal('j-2', salt, true, [page('p2', 'two', 1000)]), key);

    // A secure journal is never synced with a derived empty-password key.
    const failed = await manager.runJournalSync('j-1', 'tok');
    expect(failed).toEqual({ kind: 'failed', errorCode: 'journal-locked' });
    expect(manager.getState('j-1').status).toBe('error');
    expect(await remote.listRemoteJournals()).toEqual([]);

    // A throwing AsyncStorage read is reported and releases the journal lock.
    jest.spyOn(AsyncStorage, 'getItem').mockRejectedValueOnce(new Error('storage offline'));
    await expect(manager.syncJournal('j-1', 'tok', key)).resolves.toBeNull();
    expect(manager.getState('j-1').status).toBe('error');
    const ok = await manager.runJournalSync('j-1', 'tok', key);
    expect(ok.kind).toBe('completed');

    // One manager-scoped refresher survives concurrent and debounced runs.
    const refresher = jest.fn(async () => 'tok');
    manager.setAccessTokenRefresher(refresher);
    await Promise.all([
      manager.runJournalSync('j-1', 'tok', key),
      manager.runJournalSync('j-2', 'tok', key),
    ]);
    expect((remote as any).accessTokenRefresher).toBe(refresher);

    // A debounced sync firing while the journal is locked is re-queued.
    const gate = deferred();
    const realList = remote.listRemoteJournals.bind(remote);
    let listCalls = 0;
    jest.spyOn(remote, 'listRemoteJournals').mockImplementation(async () => {
      listCalls++;
      if (listCalls === 1) await gate.promise;
      return realList();
    });
    await local.savePage('j-1', page('p1', 'edited', 2000), key, true);
    const manual = manager.syncJournal('j-1', 'tok', key);
    await waitUntil(() => listCalls === 1);
    manager.scheduleSyncDebounced('j-1', 'tok', key, 5);
    await tick(30);
    gate.resolve();
    await manual;
    const callsAfterManual = listCalls;
    await waitUntil(
      () => listCalls > callsAfterManual && manager.getState('j-1').status === 'idle',
    );
    expect((remote as any).accessTokenRefresher).toBe(refresher);
    (remote.listRemoteJournals as jest.Mock).mockRestore();

    // Sign-out cancels running syncs and pending debounce timers.
    const hold = deferred();
    const realIndex = remote.downloadSyncIndex.bind(remote);
    jest.spyOn(remote, 'openSyncIndexPublication').mockImplementationOnce(async () => {
      await hold.promise;
      throw new Error('should have been cancelled');
    });
    await local.savePage('j-1', page('p1', 'edited again', 3000), key, true);
    const running = manager.syncJournal('j-1', 'tok', key);
    await waitUntil(() => (remote.openSyncIndexPublication as jest.Mock).mock.calls.length === 1);
    const downloads = jest.spyOn(remote, 'downloadSyncIndex').mockImplementation(realIndex);
    manager.scheduleSyncDebounced('j-2', 'tok', key, 20);
    await manager.disconnect();
    hold.resolve();
    await expect(running).resolves.toBeNull();
    expect(manager.getState('j-1').status).toBe('idle');
    await tick(60);
    expect(downloads).not.toHaveBeenCalled();
    expect(manager.getState('j-2').status).toBe('idle');

    // Download failures are surfaced and keep the previous lastSynced.
    const lastSynced = manager.getState('j-1').lastSynced;
    const peer = new GDriveRemoteStore();
    await peer.connect({ accessToken: 'tok' });
    await peer.uploadPage('j-1', 'p-peer', 'unreadable ciphertext');
    const index = (await peer.downloadSyncIndex('j-1'))!;
    await peer.uploadSyncIndex('j-1', { ...index, 'p-peer': { modified: 99_999 } });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const incomplete = await manager.runJournalSync('j-1', 'tok', key);
    expect(incomplete).toEqual({ kind: 'failed', errorCode: 'download-failed' });
    expect(manager.getState('j-1').lastSynced).toBe(lastSynced);

    // Rotated elsewhere: the error never carries the journal title.
    await peer.uploadJournalMeta('j-1', 'meta', {
      title: 'Secret Diary Title',
      encrypted: true,
      salt: uint8ToBase64(new Uint8Array(16).fill(99)),
      kdfIterations: 1000,
    });
    const rotated = await manager.runJournalSync('j-1', 'tok', key);
    expect(rotated).toEqual({ kind: 'failed', errorCode: 'password-changed-elsewhere' });
    const state = manager.getState('j-1');
    expect(state.error).not.toContain('Secret Diary Title');
    expect(JSON.stringify(errors.mock.calls)).not.toContain('Secret Diary Title');
    errors.mockRestore();
  });

  it('E2E-4.6 (M11): a spent Web renderer still syncs text-only journals', async () => {
    const store = new Map<string, string>([
      [
        'canto:sync:renderer-work-ledger:v1',
        JSON.stringify({
          version: 1,
          plaintextBytes: 1,
          nativeAllocationBytes: 6,
          requiresFreshRenderer: true,
        }),
      ],
    ]);
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
    const { local, remote, manager } = await setup(true);
    await local.saveJournal(journal('j-web', salt, true, [page('p-web', 'text only', 1000)]), key);
    const outcome = await manager.runJournalSync('j-web', 'tok', key);
    expect(outcome.kind).toBe('completed');
    expect(outcome.kind === 'completed' && outcome.result.uploaded).toEqual(['p-web']);
    expect(manager.getState('j-web').requiresFreshRenderer).toBe(true);
    expect(await remote.downloadPage('j-web', 'p-web')).toBeTruthy();

    // Pending chunk work on the spent renderer reports a checkpoint with its result.
    const attachment = {
      id: 'att-web',
      path: '',
      name: 'web.bin',
      type: 'file' as const,
      encrypted: false,
      size: 2,
      deleted: false,
      content: chunkedContentForByteLength(2),
    };
    attachment.path = await local.saveAttachmentStream!(
      'j-web',
      'p-att',
      attachment,
      (async function* () {
        yield new Uint8Array([1, 2]);
      })(),
    );
    await local.savePage(
      'j-web',
      { ...page('p-att', 'with chunk', 2000), files: [attachment] },
      key,
      true,
    );
    const checkpointed = await manager.runJournalSync('j-web', 'tok', key);
    expect(checkpointed.kind).toBe('checkpointed');
    expect(checkpointed.kind === 'checkpointed' && checkpointed.result?.checkpointed).toBe(true);
    expect(manager.getState('j-web').status).toBe('checkpointed');

    // A journal that no longer exists locally completes without a metadata digest.
    const missing = await manager.runJournalSync('j-missing', 'tok', key);
    expect(missing.kind).toBe('completed');
    expect(await AsyncStorage.getItem('canto:lastMetadataDigest:j-missing')).toBeNull();
  });
});
