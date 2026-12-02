/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.1 (Batch 1) — Real-layer Sync & Cloud Import E2E tests.
 *
 * Covers:
 * - E2E-8 (C3): Removing password on Device A rotates salt & prevents stale Device B rollback
 * - E2E-9 (C6): Sync & Cloud Import succeed for journals containing legacy encrypted attachments
 */
import 'fake-indexeddb/auto';
import type { Attachment, JournalContent, Page } from 'canto-data';

// Isolate two independent mock filesystems for Device A / B / C by swapping root URI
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
import { downloadCloudPageAttachments } from '../sync/cloud-attachment-import';
import { createLocalStore as createNativeLocalStore } from '../storage/local';
import { createLocalStore as createWebLocalStore } from '../storage/local.web';
import { createEncryptionService } from '../encryption';
import { deriveKey } from '../encryption/password';
import { aesGcmDecrypt, aesGcmEncrypt, base64ToUint8, uint8ToBase64 } from '../encryption/utils';

const mockedApi = api as jest.Mocked<typeof api>;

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

describe('Plan 21.1 Batch 1 — Sync & Cloud Import E2E', () => {
  const drive = new InMemoryDrive(mockedApi);

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(mockFs)) delete mockFs[k];
    (globalThis as any).__secureStoreClear?.();
    (globalThis as any).__asyncStoreClear?.();
    drive.setup();
  });

  // -------------------------------------------------------------------------
  // E2E-8 (C3): Password removal rotates salt & engine detects encrypted mismatch
  // -------------------------------------------------------------------------
  it('E2E-8 (C3): detects password removal across devices even when salt matches and prevents stale device rollback', async () => {
    const encryption = createEncryptionService();
    const salt1 = uint8ToBase64(new Uint8Array(16).fill(11));
    const key1 = await deriveKey('pwd-1', base64ToUint8(salt1), 1000);

    const p1: Page = {
      id: 'p1',
      text: 'Initial secret page',
      date: '2026-05-01T12:00:00.000Z',
      tags: [],
      images: [],
      files: [],
      comments: [],
      modified: 1000,
      deleted: false,
    };
    const journalA: JournalContent = {
      id: 'j-c3',
      title: 'Shared Diary',
      icon: 'book',
      date: '2026-05-01T00:00:00.000Z',
      secure: true,
      salt: salt1,
      kdfIterations: 1000,
      pages: [p1],
      settings: makeSettings(),
      version: 1,
    };

    // Device A creates and syncs the password-protected journal
    mockActiveDocRoot = '/device-a-docs';
    const localA = createNativeLocalStore(encryption);
    await localA.initialize();
    await localA.saveJournal(journalA, key1);

    const remoteA = new GDriveRemoteStore();
    await remoteA.connect({ accessToken: 'tok' });
    const engineA = new SyncEngine(localA, remoteA);
    await engineA.sync('j-c3', key1);

    // Device B has the same journal + pwd-1 and synced previously
    mockActiveDocRoot = '/device-b-docs';
    const localB = createNativeLocalStore(encryption);
    await localB.initialize();
    await localB.saveJournal(journalA, key1);
    const remoteB = new GDriveRemoteStore();
    await remoteB.connect({ accessToken: 'tok' });
    const engineB = new SyncEngine(localB, remoteB);
    await engineB.sync('j-c3', key1, undefined, salt1);

    // Device A removes password (even in the edge case where salt were unchanged,
    // engine must detect encrypted flag flip; and with salt rotation too!).
    // First verify engine detects encrypted mismatch WITHOUT salt change:
    mockActiveDocRoot = '/device-a-docs';
    const noPwdKeySameSalt = await deriveKey('', base64ToUint8(salt1), 1000);
    const updatedP1 = { ...p1, text: 'Device A edited after removing password', modified: 5000 };
    const loadedA = await localA.getJournal('j-c3', key1);
    await localA.reencryptJournal(
      { ...loadedA!, secure: false, salt: salt1, kdfIterations: 1000 },
      key1,
      undefined,
    );
    await localA.savePage('j-c3', updatedP1, undefined, true);
    await engineA.sync('j-c3', noPwdKeySameSalt, undefined, salt1);

    // Device B still holds pwd-1 and stale p1 — MUST abort with SyncPasswordChangedElsewhereError
    // and MUST NOT overwrite remote!
    mockActiveDocRoot = '/device-b-docs';
    await expect(engineB.sync('j-c3', key1, undefined, salt1)).rejects.toBeInstanceOf(
      SyncPasswordChangedElsewhereError,
    );

    // Verify remote still has Device A's passwordless metadata & updated page (not clobbered by B)
    const remoteList = await remoteA.listRemoteJournals();
    const remoteEntry = remoteList.find((j) => j.id === 'j-c3')!;
    expect(remoteEntry.encrypted).toBe(false);
    const remotePageCt = await remoteA.downloadPage('j-c3', 'p1');
    const remotePagePlain = JSON.parse(
      await aesGcmDecrypt(remotePageCt!, noPwdKeySameSalt),
    ) as Page;
    expect(remotePagePlain.text).toBe('Device A edited after removing password');
  });

  // -------------------------------------------------------------------------
  // E2E-9 (C6): Legacy encrypted attachments survive Sync & Cloud Import (Native + Web)
  // -------------------------------------------------------------------------
  it.each(['native', 'web'] as const)(
    'E2E-9 (C6): Sync and Cloud Import succeed for legacy encrypted attachments without double-encryption (%s)',
    async (platform) => {
      const encryption = createEncryptionService();
      const salt = uint8ToBase64(new Uint8Array(16).fill(22));
      const key = await deriveKey('secret-pwd', base64ToUint8(salt), 1000);
      const rawImageBase64 = uint8ToBase64(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 42]));

      // Device A saves a legacy encrypted attachment (no chunk descriptor) and syncs to Drive
      mockActiveDocRoot = `/device-a-c6-${platform}`;
      const localA = createNativeLocalStore(encryption);
      await localA.initialize();
      const legacyAtt: Attachment = {
        id: 'att-legacy-1',
        path: '',
        name: 'legacy-photo.png',
        type: 'image',
        encrypted: true,
        size: 9,
        deleted: false,
      };
      const journalA: JournalContent = {
        id: 'j-c6',
        title: 'Legacy Attachments',
        icon: 'image',
        date: '2026-05-01T00:00:00.000Z',
        secure: true,
        salt,
        kdfIterations: 1000,
        pages: [],
        settings: makeSettings(),
        version: 1,
      };
      await localA.saveJournal(journalA, key);
      const savedPathA = await localA.saveAttachment('j-c6', 'p1', legacyAtt, rawImageBase64, key);
      legacyAtt.path = savedPathA;
      const pageA: Page = {
        id: 'p1',
        text: 'Page with legacy encrypted image',
        date: '2026-05-01T12:00:00.000Z',
        tags: [],
        images: [legacyAtt],
        files: [],
        comments: [],
        modified: 2000,
        deleted: false,
      };
      journalA.pages = [pageA];
      await localA.savePage('j-c6', pageA, key, true);

      const remoteA = new GDriveRemoteStore();
      await remoteA.connect({ accessToken: 'tok' });
      const engineA = new SyncEngine(localA, remoteA);
      const syncA = await engineA.sync('j-c6', key);
      expect(syncA.uploaded).toContain('p1');

      // Verify single-layer encryption on Drive (decrypting once yields rawImageBase64)
      const remoteFilename = legacyAtt.path.split('/').pop()!;
      const driveBlob = await remoteA.downloadAttachment(
        `gdrive://j-c6/attachments/${remoteFilename}`,
      );
      expect(driveBlob).toBeTruthy();
      expect(await aesGcmDecrypt(driveBlob!, key)).toBe(rawImageBase64);

      // Device B: Cloud Import via downloadCloudPageAttachments
      const makeTargetStore = async (suffix: string) => {
        if (platform === 'native') {
          mockActiveDocRoot = `/device-${suffix}-c6`;
          const s = createNativeLocalStore(encryption);
          await s.initialize();
          return s;
        }
        const s = createWebLocalStore(encryption);
        await s.initialize();
        await new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('canto', 1);
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction('files', 'readwrite');
            tx.objectStore('files').clear();
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error);
            };
          };
          open.onerror = () => reject(open.error);
        });
        return s;
      };

      const localB = await makeTargetStore('b');
      const remoteB = new GDriveRemoteStore();
      await remoteB.connect({ accessToken: 'tok' });
      const encPageB = await remoteB.downloadPage('j-c6', 'p1');
      const pageB = JSON.parse(await aesGcmDecrypt(encPageB!, key)) as Page;
      const warnings = await downloadCloudPageAttachments({
        journalId: 'j-c6',
        page: pageB,
        syncKey: key,
        localStore: localB,
        remoteStore: remoteB,
      });
      expect(warnings).toHaveLength(0);
      expect(await localB.getAttachment(pageB.images[0].path, key)).toBe(rawImageBase64);
      expect(await localB.getAttachment(pageB.images[0].path, undefined)).not.toBe(rawImageBase64);

      // Device C: Incremental SyncEngine.sync
      const localC = await makeTargetStore('c');
      await localC.saveJournal({ ...journalA, pages: [] }, key);
      const remoteC = new GDriveRemoteStore();
      await remoteC.connect({ accessToken: 'tok' });
      const engineC = new SyncEngine(localC, remoteC);
      const syncC = await engineC.sync('j-c6', key);
      expect(syncC.downloaded).toContain('p1');
      const pageC = await localC.getPage('j-c6', 'p1', key);
      expect(pageC).not.toBeNull();
      expect(await localC.getAttachment(pageC!.images[0].path, key)).toBe(rawImageBase64);
      expect(await localC.getAttachment(pageC!.images[0].path, undefined)).not.toBe(rawImageBase64);

      // Backward compatibility: a legacy double-encrypted Drive blob (<= v0.21.0)
      // must also download cleanly into single-layer local storage!
      const doubleWrapped = await aesGcmEncrypt(await aesGcmEncrypt(rawImageBase64, key), key);
      await remoteA.uploadAttachment('j-c6', legacyAtt.path, doubleWrapped);
      const localD = await makeTargetStore('d');
      const pageD = JSON.parse(await aesGcmDecrypt(encPageB!, key)) as Page;
      const warningsD = await downloadCloudPageAttachments({
        journalId: 'j-c6',
        page: pageD,
        syncKey: key,
        localStore: localD,
        remoteStore: remoteB,
      });
      expect(warningsD).toHaveLength(0);
      expect(await localD.getAttachment(pageD.images[0].path, key)).toBe(rawImageBase64);
      expect(await localD.getAttachment(pageD.images[0].path, undefined)).not.toBe(rawImageBase64);
    },
  );

  // -------------------------------------------------------------------------
  // 0.21.8: pages store absolute attachment paths. When the app's documents
  // folder moves (iOS reinstall/restore), old paths fall outside the current
  // base. Sync must report them missing (as before 21.2), not fail every run.
  // -------------------------------------------------------------------------
  it.each(['native', 'web'] as const)(
    'syncs a page whose attachment path is from an old app container (%s)',
    async (platform) => {
      const encryption = createEncryptionService();
      const salt = uint8ToBase64(new Uint8Array(16).fill(31));
      const key = await deriveKey('secret-pwd', base64ToUint8(salt), 1000);
      mockActiveDocRoot = `/device-empty-path-${platform}`;
      if (platform === 'web') {
        // Earlier web cases leave records in the shared fake IndexedDB.
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.deleteDatabase('canto');
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        });
      }
      const local =
        platform === 'native'
          ? createNativeLocalStore(encryption)
          : createWebLocalStore(encryption);
      await local.initialize();
      const journalId = `j-empty-path-${platform}`;
      const journal: JournalContent = {
        id: journalId,
        title: 'Imported',
        icon: 'book',
        date: '2026-05-01T00:00:00.000Z',
        secure: true,
        salt,
        kdfIterations: 1000,
        pages: [],
        settings: makeSettings(),
        version: 1,
      };
      await local.saveJournal(journal, key);
      const lost: Attachment = {
        id: 'att-lost',
        path:
          platform === 'native'
            ? `/old-container/canto/${journalId}/attachments/lost`
            : `old-base/canto/${journalId}/attachments/lost`,
        name: 'lost.png',
        type: 'image',
        encrypted: true,
        size: 9,
        deleted: false,
      };
      const page: Page = {
        id: 'p-lost',
        text: 'Page whose image lived in the old container',
        date: '2026-05-01T12:00:00.000Z',
        tags: [],
        images: [lost],
        files: [],
        comments: [],
        modified: 3000,
        deleted: false,
      };
      await local.savePage(journalId, page, key, true);

      const remote = new GDriveRemoteStore();
      await remote.connect({ accessToken: 'tok' });
      const result = await new SyncEngine(local, remote).sync(journalId, key);
      expect(result.uploaded).toContain('p-lost');
      expect(result.errors ?? []).toEqual([]);
    },
  );
});
