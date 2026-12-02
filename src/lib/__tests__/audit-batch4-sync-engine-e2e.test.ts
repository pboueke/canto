/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.4 (Batch 4) — Real-layer sync engine E2E tests.
 *
 * Two or three simulated devices (independent native LocalStores) share one
 * in-memory Google Drive through the real GDriveRemoteStore.
 *
 * Covers:
 * - E2E-4.1 (H12): symmetric deletion timestamps, rotation guard, no-history fail-closed
 * - E2E-4.2 (H13, H14): pull freshness, surfaced download failures, metadata publication
 * - E2E-4.3 (M11): non-secure local key, remote attachment GC, Web renderer ledger
 */
import type { Attachment, JournalContent, Page } from 'canto-data';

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
import { SyncEngine, SyncPasswordChangedElsewhereError } from '../sync/engine';
import * as engineModule from '../sync/engine';
import { RendererWorkLedger } from '../sync/renderer-work-ledger';
import { createLocalStore as createNativeLocalStore } from '../storage/local';
import { createEncryptionService } from '../encryption';
import { deriveKey } from '../encryption/password';
import { aesGcmDecrypt, base64ToUint8, uint8ToBase64 } from '../encryption/utils';
import { chunkedContentForByteLength } from '../storage/attachment-content';
import type { LocalStore } from '../storage/types';

const mockedApi = api as jest.Mocked<typeof api>;
const encryption = createEncryptionService();

function makeSettings() {
  return {
    use24h: false,
    previewTags: true,
    previewThumbnail: true,
    previewIcons: true,
    filterBar: true,
    sort: 'descending' as const,
    autoLocation: false,
    remoteSync: true,
    autoSync: false,
    syncProvider: 'gdrive' as const,
  };
}

function page(id: string, text: string, modified: number, extra: Partial<Page> = {}): Page {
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
    ...extra,
  };
}

function journal(id: string, salt: string, secure: boolean, pages: Page[]): JournalContent {
  return {
    id,
    title: `Journal ${id}`,
    icon: 'book',
    date: '2026-05-01T00:00:00.000Z',
    secure,
    salt,
    kdfIterations: 1000,
    pages,
    settings: makeSettings(),
    version: 1,
  };
}

interface Device {
  root: string;
  local: LocalStore;
  remote: GDriveRemoteStore;
  engine: SyncEngine;
}

async function device(root: string): Promise<Device> {
  mockActiveDocRoot = root;
  const local = createNativeLocalStore(encryption);
  await local.initialize();
  const remote = new GDriveRemoteStore();
  await remote.connect({ accessToken: 'tok' });
  return { root, local, remote, engine: new SyncEngine(local, remote) };
}

/** Run an operation with the device's filesystem root active. */
async function on<T>(d: Device, fn: () => Promise<T>): Promise<T> {
  mockActiveDocRoot = d.root;
  return fn();
}

async function remotePageText(d: Device, journalId: string, pageId: string, key: Uint8Array) {
  const ct = await d.remote.downloadPage(journalId, pageId);
  return ct ? (JSON.parse(await aesGcmDecrypt(ct, key)) as Page).text : null;
}

async function* bytes(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield data;
}

describe('Plan 21.4 Batch 4 — Sync Engine E2E', () => {
  const drive = new InMemoryDrive(mockedApi);

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(mockFs)) delete mockFs[k];
    (globalThis as any).__secureStoreClear?.();
    (globalThis as any).__asyncStoreClear?.();
    drive.setup({ strictNotFound: true });
  });

  // -------------------------------------------------------------------------
  // E2E-4.1 (H12)
  // -------------------------------------------------------------------------
  it('E2E-4.1 (H12): deletions compare timestamps symmetrically, rotation never clobbers newer remote edits, and a key mismatch without history fails closed', async () => {
    const salt = uint8ToBase64(new Uint8Array(16).fill(41));
    const key = await deriveKey('pw', base64ToUint8(salt), 1000);
    const base = journal('j-h12', salt, true, [
      page('p-del-old', 'original', 1000),
      page('p-res', 'original', 1000),
      page('p-tie', 'original', 1000),
    ]);

    const A = await device('/h12-a');
    await on(A, () => A.local.saveJournal(base, key));
    await on(A, () => A.engine.sync('j-h12', key));
    const B = await device('/h12-b');
    await on(B, () => B.local.saveJournal(base, key));
    await on(B, () => B.engine.sync('j-h12', key, undefined, salt));

    // B edits p-del-old (3000) and deletes p-res (2000).
    await on(B, () =>
      B.local.savePage('j-h12', page('p-del-old', 'B newer edit', 3000), key, true),
    );
    await on(B, () =>
      B.local.savePage('j-h12', page('p-res', 'original', 2000, { deleted: true }), key, true),
    );
    await on(B, () => B.engine.sync('j-h12', key, undefined, salt));

    // A deletes p-del-old earlier than B's edit, edits p-res later than B's
    // deletion, and deletes p-tie at exactly the remote revision.
    await on(A, () =>
      A.local.savePage('j-h12', page('p-del-old', 'original', 2000, { deleted: true }), key, true),
    );
    await on(A, () => A.local.savePage('j-h12', page('p-res', 'A newer edit', 3000), key, true));
    await on(A, () =>
      A.local.savePage('j-h12', page('p-tie', 'original', 1000, { deleted: true }), key, true),
    );
    await on(A, () => A.engine.sync('j-h12', key, undefined, salt));

    const index = (await on(A, () => A.remote.downloadSyncIndex('j-h12')))!;
    // Older local tombstone: the newer remote edit survives and is pulled.
    expect(index['p-del-old']).toEqual({ modified: 3000 });
    expect(await remotePageText(A, 'j-h12', 'p-del-old', key)).toBe('B newer edit');
    const localDelOld = await on(A, () => A.local.getPage('j-h12', 'p-del-old', key));
    expect(localDelOld?.deleted).toBeFalsy();
    expect(localDelOld?.text).toBe('B newer edit');
    // Older remote tombstone: the newer local edit is re-published.
    expect(index['p-res']).toEqual({ modified: 3000 });
    expect(await remotePageText(A, 'j-h12', 'p-res', key)).toBe('A newer edit');
    expect((await on(A, () => A.local.getPage('j-h12', 'p-res', key)))?.deleted).toBeFalsy();
    // Equal revisions: deletion wins.
    expect(index['p-tie']).toEqual({ modified: 1000, deleted: true });
    expect(await on(A, () => A.remote.downloadPage('j-h12', 'p-tie'))).toBeNull();

    // B pulls A's resurrected page instead of keeping its stale tombstone.
    await on(B, () => B.engine.sync('j-h12', key, undefined, salt));
    const resOnB = await on(B, () => B.local.getPage('j-h12', 'p-res', key));
    expect(resOnB?.deleted).toBeFalsy();
    expect(resOnB?.text).toBe('A newer edit');

    // --- Key rotation must not overwrite a newer remote edit -------------
    const salt2 = uint8ToBase64(new Uint8Array(16).fill(42));
    const key2 = await deriveKey('pw-2', base64ToUint8(salt2), 1000);
    const rot = journal('j-rot', salt, true, [page('p-rot', 'original', 1000)]);
    await on(A, () => A.local.saveJournal(rot, key));
    await on(A, () => A.engine.sync('j-rot', key));
    await on(B, () => B.local.saveJournal(rot, key));
    await on(B, () => B.engine.sync('j-rot', key, undefined, salt));
    await on(B, () =>
      B.local.savePage('j-rot', page('p-rot', 'B edit before rotation', 5000), key, true),
    );
    await on(B, () => B.engine.sync('j-rot', key, undefined, salt));

    const loaded = (await on(A, () => A.local.getJournal('j-rot', key)))!;
    await on(A, () => A.local.reencryptJournal({ ...loaded, salt: salt2 }, key, key2));
    await expect(on(A, () => A.engine.sync('j-rot', key2, undefined, salt))).rejects.toThrow(
      /newer/i,
    );
    const registry = await on(A, () => A.remote.listRemoteJournals());
    expect(registry.find((j) => j.id === 'j-rot')?.salt).toBe(salt);
    expect(await remotePageText(A, 'j-rot', 'p-rot', key)).toBe('B edit before rotation');

    // --- Mismatched remote key with no local history fails closed --------
    const salt3 = uint8ToBase64(new Uint8Array(16).fill(43));
    const key3 = await deriveKey('other', base64ToUint8(salt3), 1000);
    const C = await device('/h12-c');
    await on(C, () =>
      C.local.saveJournal(journal('j-h12', salt3, true, [page('p-c', 'C', 9000)]), key3),
    );
    await expect(on(C, () => C.engine.sync('j-h12', key3))).rejects.toBeInstanceOf(
      SyncPasswordChangedElsewhereError,
    );
    const afterC = await on(C, () => C.remote.listRemoteJournals());
    expect(afterC.find((j) => j.id === 'j-h12')?.salt).toBe(salt);
    expect(await on(C, () => C.remote.downloadPage('j-h12', 'p-c'))).toBeNull();
  });

  // -------------------------------------------------------------------------
  // E2E-4.2 (H13, H14)
  // -------------------------------------------------------------------------
  it('E2E-4.2 (H13, H14): pull re-checks local freshness, download failures are surfaced, and metadata is published three-way', async () => {
    const salt = uint8ToBase64(new Uint8Array(16).fill(44));
    const key = await deriveKey('pw', base64ToUint8(salt), 1000);
    const base = journal('j-h14', salt, true, [
      page('p-pull', 'original', 1000),
      page('p-tomb', 'original', 1000),
    ]);

    const A = await device('/h14-a');
    await on(A, () => A.local.saveJournal(base, key));
    const firstA = await on(A, () => A.engine.sync('j-h14', key));
    const B = await device('/h14-b');
    await on(B, () => B.local.saveJournal(base, key));
    const firstB = await on(B, () => B.engine.sync('j-h14', key, undefined, salt));

    // B edits p-pull and deletes p-tomb.
    await on(B, () => B.local.savePage('j-h14', page('p-pull', 'B remote edit', 3000), key, true));
    await on(B, () =>
      B.local.savePage('j-h14', page('p-tomb', 'original', 3000, { deleted: true }), key, true),
    );
    await on(B, () =>
      B.engine.sync('j-h14', key, undefined, salt, undefined, {
        previousMetadataDigest: firstB.metadataDigest,
      }),
    );

    // While A's sync is already running on its snapshot, the user edits both pages.
    const originalList = A.remote.listRemoteJournals.bind(A.remote);
    jest.spyOn(A.remote, 'listRemoteJournals').mockImplementationOnce(async () => {
      await A.local.savePage('j-h14', page('p-pull', 'A typed during sync', 4000), key, true);
      await A.local.savePage('j-h14', page('p-tomb', 'A typed during sync', 4000), key, true);
      return originalList();
    });
    await on(A, () => A.engine.sync('j-h14', key, undefined, salt));
    const pulled = await on(A, () => A.local.getPage('j-h14', 'p-pull', key));
    expect(pulled?.text).toBe('A typed during sync');
    const tomb = await on(A, () => A.local.getPage('j-h14', 'p-tomb', key));
    expect(tomb?.deleted).toBeFalsy();
    expect(tomb?.text).toBe('A typed during sync');

    // A failed (non-cancel) download must not report a completed sync.
    await on(B, () => B.local.savePage('j-h14', page('p-new', 'from B', 6000), key, true));
    await on(B, () => B.engine.sync('j-h14', key, undefined, salt));
    const originalDownload = A.remote.downloadPage.bind(A.remote);
    jest.spyOn(A.remote, 'downloadPage').mockImplementation(async (journalId, pageId) => {
      if (pageId === 'p-new') throw new Error('network reset');
      return originalDownload(journalId, pageId);
    });
    await expect(on(A, () => A.engine.sync('j-h14', key, undefined, salt))).rejects.toMatchObject({
      name: 'SyncIncompleteError',
    });
    expect(engineModule.isSyncIncompleteError(new engineModule.SyncIncompleteError(1))).toBe(true);
    (A.remote.downloadPage as jest.Mock).mockRestore();

    // A no-op sync performs no meta.json or registry write.
    const settled = await on(A, () => A.engine.sync('j-h14', key, undefined, salt));
    mockedApi.updateFile.mockClear();
    mockedApi.createFile.mockClear();
    await on(A, () =>
      A.engine.sync('j-h14', key, undefined, salt, undefined, {
        previousMetadataDigest: settled.metadataDigest,
      }),
    );
    const metadataWrites = [
      ...mockedApi.updateFile.mock.calls.map((call) => call[2]?.name),
      ...mockedApi.createFile.mock.calls.map((call) => call[1]?.name),
    ].filter((name) => name === 'meta.json' || name === 'canto-journals.json');
    expect(metadataWrites).toEqual([]);
    expect(typeof settled.metadataDigest).toBe('string');

    // A metadata change made only on B is pulled by an unchanged A.
    const metaB = (await on(B, () => B.local.getJournal('j-h14', key)))!;
    const { pages: pagesB, ...metaOnlyB } = metaB;
    expect(pagesB.length).toBeGreaterThan(0);
    await on(B, () =>
      B.local.saveJournalMetadata!({ ...metaOnlyB, title: 'Renamed on B', icon: 'star' }, key),
    );
    const syncedB = await on(B, () =>
      B.engine.sync('j-h14', key, undefined, salt, undefined, {
        previousMetadataDigest: firstB.metadataDigest,
      }),
    );
    expect(syncedB.metadataDigest).not.toBe(firstB.metadataDigest);
    const pulledMeta = await on(A, () =>
      A.engine.sync('j-h14', key, undefined, salt, undefined, {
        previousMetadataDigest: settled.metadataDigest,
      }),
    );
    expect(pulledMeta.metadataDigest).toBe(syncedB.metadataDigest);
    const localA = (await on(A, () => A.local.listJournals())).find((j) => j.id === 'j-h14');
    expect(localA?.title).toBe('Renamed on B');
    expect(localA?.icon).toBe('star');
    const remoteMeta = JSON.parse(
      await aesGcmDecrypt((await on(A, () => A.remote.downloadJournalMeta('j-h14')))!, key),
    );
    expect(remoteMeta.title).toBe('Renamed on B');
    expect(firstA.metadataDigest).toBeDefined();
  });

  it('E2E-4.2 (H12, H14): edge cases — stale snapshots, rotation preflight, and best-effort remote attachment cleanup', async () => {
    const salt = uint8ToBase64(new Uint8Array(16).fill(48));
    const key = await deriveKey('pw', base64ToUint8(salt), 1000);
    const A = await device('/edge-a');
    const legacy: Attachment = {
      id: 'att-edge',
      path: '',
      name: 'edge.png',
      type: 'image',
      encrypted: false,
      size: 3,
      deleted: false,
    };
    await on(A, () => A.local.saveJournal(journal('j-edge', salt, true, []), key));
    legacy.path = await on(A, () =>
      A.local.saveAttachment('j-edge', 'p-edge', legacy, uint8ToBase64(new Uint8Array([1, 2, 3]))),
    );
    const edgePage = page('p-edge', 'edge', 1000, { images: [legacy] });
    await on(A, () => A.local.savePage('j-edge', edgePage, key, true));
    await on(A, () => A.engine.sync('j-edge', key));

    // A tombstone whose descriptor-only chunk has no generation skips it;
    // a failing legacy cleanup is deferred, never a failed sync.
    const ungenerated: Attachment = {
      id: 'att-ungenerated',
      path: '/edge/chunk-root',
      name: 'ungenerated.bin',
      type: 'file',
      encrypted: false,
      size: 1,
      deleted: false,
      content: { format: 'canto-chunked-v1', byteLength: 1, chunkSize: 1, chunkCount: 1 },
    } as Attachment;
    await on(A, () =>
      A.local.savePage(
        'j-edge',
        { ...edgePage, files: [ungenerated], deleted: true, modified: 2000 },
        key,
        true,
      ),
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(A.remote, 'deleteAttachment').mockRejectedValueOnce(new Error('offline'));
    const deleted = await on(A, () => A.engine.sync('j-edge', key, undefined, salt));
    expect(deleted.deleted).toContain('p-edge');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Deferred remote attachment cleanup att-edge'),
      'Error: offline',
    );
    warn.mockRestore();

    // Cancellation during cleanup still cancels the run.
    await on(A, () =>
      A.local.savePage('j-edge', page('p-cancel', 'x', 1000, { images: [legacy] }), key, true),
    );
    await on(A, () => A.engine.sync('j-edge', key, undefined, salt));
    await on(A, () =>
      A.local.savePage(
        'j-edge',
        page('p-cancel', 'x', 3000, { images: [legacy], deleted: true }),
        key,
        true,
      ),
    );
    const controller = new AbortController();
    jest.spyOn(A.remote, 'deleteAttachment').mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('aborted mid-request');
    });
    await expect(
      on(A, () => A.engine.sync('j-edge', key, undefined, salt, controller.signal)),
    ).rejects.toThrow('aborted mid-request');

    // Rotation preflight fails closed when a page changes after the snapshot.
    const salt2 = uint8ToBase64(new Uint8Array(16).fill(49));
    const key2 = await deriveKey('pw-2', base64ToUint8(salt2), 1000);
    await on(A, () =>
      A.local.saveJournal(journal('j-rot2', salt, true, [page('p-r', 'r', 1000)]), key),
    );
    await on(A, () => A.engine.sync('j-rot2', key));
    const loaded = (await on(A, () => A.local.getJournal('j-rot2', key)))!;
    await on(A, () => A.local.reencryptJournal({ ...loaded, salt: salt2 }, key, key2));
    const realList = A.remote.listRemoteJournals.bind(A.remote);
    jest.spyOn(A.remote, 'listRemoteJournals').mockImplementationOnce(async () => {
      await A.local.savePage('j-rot2', page('p-r', 'edited mid-rotation', 4000), key2, true);
      return realList();
    });
    await expect(on(A, () => A.engine.sync('j-rot2', key2, undefined, salt))).rejects.toThrow(
      /changed while preparing password rotation/,
    );

    // A remote-only page that appears locally after the snapshot is kept.
    const B = await device('/edge-b');
    await on(B, () => B.local.saveJournal(journal('j-rot2', salt2, true, []), key2));
    const realIndex = B.remote.openSyncIndexPublication.bind(B.remote);
    jest.spyOn(B.remote, 'openSyncIndexPublication').mockImplementationOnce(async (...args) => {
      await B.local.savePage('j-rot2', page('p-r', 'typed on B first', 9000), key2, true);
      return realIndex(...args);
    });
    await on(A, () => A.engine.sync('j-rot2', key2, undefined, salt));
    await on(B, () => B.engine.sync('j-rot2', key2, undefined, salt2));
    expect((await on(B, () => B.local.getPage('j-rot2', 'p-r', key2)))?.text).toBe(
      'typed on B first',
    );
  });

  // -------------------------------------------------------------------------
  // E2E-4.3 (M11)
  // -------------------------------------------------------------------------
  it('E2E-4.3 (M11): non-secure pages stay device-only, winning deletions remove remote attachments, and the Web ledger defers only chunk work', async () => {
    // --- Non-secure journal: pulled pages are readable without a key -----
    const nsSalt = uint8ToBase64(new Uint8Array(16).fill(45));
    const nsKey = await deriveKey('', base64ToUint8(nsSalt), 1000);
    const ns = journal('j-ns', nsSalt, false, [page('p-ns', 'plain page', 1000)]);
    const A = await device('/m11-a');
    await on(A, () => A.local.saveJournal(ns, undefined));
    await on(A, () => A.engine.sync('j-ns', nsKey));
    const B = await device('/m11-b');
    await on(B, () => B.local.saveJournal({ ...ns, pages: [] }, undefined));
    const nsResult = await on(B, () => B.engine.sync('j-ns', nsKey, undefined, nsSalt));
    expect(nsResult.downloaded).toContain('p-ns');
    expect((await on(B, () => B.local.getPage('j-ns', 'p-ns')))?.text).toBe('plain page');

    // --- Winning page deletion removes its remote attachments ------------
    const salt = uint8ToBase64(new Uint8Array(16).fill(46));
    const key = await deriveKey('pw', base64ToUint8(salt), 1000);
    const gc = journal('j-gc', salt, true, []);
    await on(A, () => A.local.saveJournal(gc, key));
    const legacy: Attachment = {
      id: 'att-legacy',
      path: '',
      name: 'legacy.png',
      type: 'image',
      encrypted: false,
      size: 9,
      deleted: false,
    };
    legacy.path = await on(A, () =>
      A.local.saveAttachment(
        'j-gc',
        'p-gc',
        legacy,
        uint8ToBase64(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])),
      ),
    );
    const chunked: Attachment = {
      id: 'att-chunk',
      path: '',
      name: 'chunk.bin',
      type: 'file',
      encrypted: false,
      size: 5,
      deleted: false,
      content: chunkedContentForByteLength(5),
    };
    chunked.path = await on(A, () =>
      A.local.saveAttachmentStream!(
        'j-gc',
        'p-gc',
        chunked,
        bytes(new Uint8Array([5, 4, 3, 2, 1])),
      ),
    );
    const gcPage = page('p-gc', 'with attachments', 1000, { images: [legacy], files: [chunked] });
    await on(A, () => A.local.savePage('j-gc', gcPage, key, true));
    await on(A, () => A.engine.sync('j-gc', key));
    const legacyRemote = A.remote.buildRemotePath('j-gc', legacy.path.split('/').pop()!);
    const generation = chunked.content!.generation!;
    expect(await on(A, () => A.remote.downloadAttachment(legacyRemote))).toBeTruthy();
    expect(
      await on(A, () => A.remote.downloadAttachmentChunk('j-gc', 'att-chunk', generation, 0)),
    ).toBeTruthy();

    await on(A, () =>
      A.local.savePage('j-gc', { ...gcPage, deleted: true, modified: 5000 }, key, true),
    );
    const gcResult = await on(A, () => A.engine.sync('j-gc', key, undefined, salt));
    expect(gcResult.deleted).toContain('p-gc');
    expect(await on(A, () => A.remote.downloadAttachment(legacyRemote))).toBeNull();
    expect(
      await on(A, () => A.remote.downloadAttachmentChunk('j-gc', 'att-chunk', generation, 0)),
    ).toBeNull();

    // --- Web ledger: exhausted renderer still syncs text-only pages -------
    const up = journal('j-ledger-up', salt, true, []);
    await on(A, () => A.local.saveJournal(up, key));
    const upAtt: Attachment = {
      id: 'att-up',
      path: '',
      name: 'up.bin',
      type: 'file',
      encrypted: false,
      size: 3,
      deleted: false,
      content: chunkedContentForByteLength(3),
    };
    upAtt.path = await on(A, () =>
      A.local.saveAttachmentStream!(
        'j-ledger-up',
        'p-att',
        upAtt,
        bytes(new Uint8Array([7, 8, 9])),
      ),
    );
    await on(A, () =>
      A.local.savePage(
        'j-ledger-up',
        page('p-att', 'attachment page', 1000, { files: [upAtt] }),
        key,
        true,
      ),
    );
    await on(A, () =>
      A.local.savePage('j-ledger-up', page('p-text', 'text only', 1000), key, true),
    );
    const spent = new RendererWorkLedger({ storage: null });
    spent.requireFreshRenderer();
    const upResult = await on(A, () =>
      A.engine.sync('j-ledger-up', key, undefined, undefined, undefined, {
        rendererWorkLedger: spent,
      }),
    );
    expect(upResult.checkpointed).toBe(true);
    expect(upResult.uploaded).toContain('p-text');
    expect(upResult.uploaded).not.toContain('p-att');

    // --- Web ledger: downloads reserve chunk work and defer when spent ----
    const down = journal('j-ledger-down', salt, true, []);
    await on(A, () => A.local.saveJournal(down, key));
    const downAtt: Attachment = {
      id: 'att-down',
      path: '',
      name: 'down.bin',
      type: 'file',
      encrypted: false,
      size: 4,
      deleted: false,
      content: chunkedContentForByteLength(4),
    };
    downAtt.path = await on(A, () =>
      A.local.saveAttachmentStream!(
        'j-ledger-down',
        'p-dl',
        downAtt,
        bytes(new Uint8Array([1, 1, 2, 3])),
      ),
    );
    await on(A, () =>
      A.local.savePage(
        'j-ledger-down',
        page('p-dl', 'download me', 1000, { files: [downAtt] }),
        key,
        true,
      ),
    );
    await on(A, () => A.engine.sync('j-ledger-down', key));

    const C = await device('/m11-c');
    await on(C, () => C.local.saveJournal(down, key));
    const spentDown = new RendererWorkLedger({ storage: null });
    spentDown.requireFreshRenderer();
    const deferred = await on(C, () =>
      C.engine.sync('j-ledger-down', key, undefined, salt, undefined, {
        rendererWorkLedger: spentDown,
      }),
    );
    expect(deferred.checkpointed).toBe(true);
    expect(deferred.downloaded).not.toContain('p-dl');
    expect(await on(C, () => C.local.getPage('j-ledger-down', 'p-dl', key))).toBeNull();

    await on(B, () => B.local.saveJournal(down, key));
    const fresh = new RendererWorkLedger({ storage: null });
    const downloaded = await on(B, () =>
      B.engine.sync('j-ledger-down', key, undefined, salt, undefined, {
        rendererWorkLedger: fresh,
      }),
    );
    expect(downloaded.downloaded).toContain('p-dl');
    expect(fresh.snapshot.plaintextBytes).toBe(4);
  });
});
