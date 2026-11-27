/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.1 (Batch 1) — Real-layer E2E tests for backup import attachment.path
 * containment, LocalStore path boundary enforcement, and native
 * downloadAttachment path traversal & temp-file cleanup.
 *
 * Covers: E2E-6 (C4), E2E-7 (H8 download slice).
 */
import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import type { Attachment, JournalContent, Page } from 'canto-data';

const mockFs: Record<string, string | Uint8Array> = {};

function mockNormalizePath(raw: string): string {
  const parts = raw.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === '' && resolved.length === 0) {
      resolved.push('');
    } else if (part === '' || part === '.') {
      continue;
    } else if (part === '..') {
      if (resolved.length > 1) resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.join('/') || '/';
}

jest.mock('expo-file-system', () => {
  class MockFile {
    uri: string;
    constructor(...parts: any[]) {
      const joined = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
      this.uri = mockNormalizePath(joined);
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
      if (typeof val === 'string') return Promise.resolve(val);
      if (val instanceof Uint8Array) return Promise.resolve(Buffer.from(val).toString('utf8'));
      return Promise.resolve('');
    }
    bytes() {
      const val = mockFs[this.uri];
      if (val instanceof Uint8Array) return Promise.resolve(new Uint8Array(val));
      if (typeof val === 'string') return Promise.resolve(new Uint8Array(Buffer.from(val, 'utf8')));
      return Promise.resolve(new Uint8Array(0));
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
      const joined = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
      this.uri = mockNormalizePath(joined);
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
      document: { uri: '/mock-docs' },
      cache: { uri: '/mock-cache' },
      availableDiskSpace: 500 * 1024 * 1024,
    },
    File: MockFile,
    Directory: MockDirectory,
  };
});

const mockShareAsync = jest.fn(async (..._args: any[]) => {});
jest.mock('expo-sharing', () => ({
  shareAsync: (...args: any[]) => mockShareAsync(...args),
}));

// Mock native archive bridge so importNativeJournal can inspect our crafted archive
const mockNativeArchiveEntries: Record<string, string> = {};
jest.mock('@/lib/backup/native-archive', () => ({
  supportsNativeArchive: () => false,
  nativeArchiveAvailableBytes: jest.fn(async () => 500 * 1024 * 1024),
  openNativeArchive: jest.fn(async () => ({
    id: 'mock-archive',
    entries: Object.entries(mockNativeArchiveEntries).map(([name, content]) => ({
      name,
      size: Buffer.byteLength(content, 'utf8'),
      compressedSize: Buffer.byteLength(content, 'utf8'),
      method: 0,
      crc: 0,
      directory: false,
    })),
  })),
  readNativeArchiveText: jest.fn(async (_archive: any, name: string) => {
    if (!(name in mockNativeArchiveEntries)) throw new Error(`Missing entry: ${name}`);
    return mockNativeArchiveEntries[name];
  }),
  extractNativeArchiveEntry: jest.fn(async () => {}),
  closeNativeArchive: jest.fn(async () => {}),
}));

import { getEncryptionService } from '@/hooks/useStorage';
import { createLocalStore as createNativeLocalStore } from '@/lib/storage/local';
import { createLocalStore as createWebLocalStore } from '@/lib/storage/local.web';
import { importJournal as importJournalNativeJsZip } from '@/lib/backup/import';
import { importJournal as importJournalWeb } from '@/lib/backup/import.web';
import { importNativeJournal } from '@/lib/backup/native-importer';
import { downloadAttachment } from '@/lib/downloadAttachment';
import { uint8ToBase64 } from '@/lib/encryption/utils';
import * as useStorage from '@/hooks/useStorage';
import type { LocalStore } from '@/lib/storage/types';

function clearMockFs() {
  for (const key of Object.keys(mockFs)) delete mockFs[key];
}

function makeSettings() {
  return {
    use24h: false,
    previewTags: true,
    previewThumbnail: true,
    previewIcons: true,
    filterBar: true,
    sort: 'descending' as const,
    autoLocation: false,
    remoteSync: false,
    autoSync: false,
  };
}

async function seedVictimJournal(store: LocalStore) {
  const victimPage: Page = {
    id: 'victim-p1',
    text: 'TOP SECRET VICTIM DATA',
    date: '2026-05-01T12:00:00.000Z',
    tags: [],
    files: [],
    images: [],
    comments: [],
    modified: 1000,
    deleted: false,
  };
  const victim: JournalContent = {
    id: 'journal-victim',
    title: 'Victim Journal',
    icon: 'lock',
    date: '2026-05-01T00:00:00.000Z',
    secure: false,
    salt: uint8ToBase64(new Uint8Array(16).fill(1)),
    pages: [victimPage],
    settings: makeSettings(),
    version: 1,
  };
  await store.saveJournal(victim);
  return victim;
}

function buildCraftedArchiveFiles(wipePath: string, readPath: string) {
  const manifest = {
    version: 1,
    appVersion: '0.21.0',
    exportDate: '2026-05-02T00:00:00.000Z',
    encrypted: false,
    journalTitle: 'Evil Import',
  };
  const journalMeta = {
    id: 'evil-origin',
    title: 'Evil Import',
    icon: 'book',
    date: '2026-05-02T00:00:00.000Z',
    secure: false,
    salt: uint8ToBase64(new Uint8Array(16).fill(2)),
    version: 1,
  };
  const wipeAtt: Attachment = {
    id: 'att-wipe',
    path: wipePath,
    name: 'wipe.jpg',
    type: 'image',
    encrypted: false,
    content: {
      format: 'canto-chunked-v1',
      generation: 'gen-1',
      chunkCount: 1,
      chunkSize: 1024,
      byteLength: 10,
    },
    deleted: false,
  };
  const readAtt: Attachment = {
    id: 'att-read',
    path: readPath,
    name: 'steal.txt',
    type: 'file',
    encrypted: false,
    size: 100,
    deleted: false,
  };
  const evilPage: Page = {
    id: 'evil-p1',
    text: 'Malicious page',
    date: '2026-05-02T12:00:00.000Z',
    tags: [],
    images: [wipeAtt],
    files: [readAtt],
    comments: [],
    modified: 2000,
    deleted: false,
  };
  return {
    'manifest.json': JSON.stringify(manifest),
    'journal.json': JSON.stringify(journalMeta),
    'settings.json': JSON.stringify(makeSettings()),
    'pages/evil-p1.json': JSON.stringify(evilPage),
  };
}

async function buildCraftedZipBytes(wipePath: string, readPath: string): Promise<Uint8Array> {
  const zip = new JSZip();
  const files = buildCraftedArchiveFiles(wipePath, readPath);
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  return zip.generateAsync({ type: 'uint8array' });
}

describe('Plan 21.1 Batch 1 — Import Containment & Download Safety E2E', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    clearMockFs();
    (globalThis as any).__asyncStoreClear?.();
    for (const key of Object.keys(mockNativeArchiveEntries)) delete mockNativeArchiveEntries[key];
  });

  // -------------------------------------------------------------------------
  // E2E-6 (C4): Native JSZip import + LocalStore containment
  // -------------------------------------------------------------------------
  it('E2E-6a (C4 - native import.ts): strips untrusted missing attachment paths and enforces LocalStore containment', async () => {
    const encryption = getEncryptionService();
    const store = createNativeLocalStore(encryption);
    await store.initialize();
    const getStoreSpy = jest.spyOn(useStorage, 'getLocalStore').mockResolvedValue(store);

    try {
      await seedVictimJournal(store);
      const zipBytes = await buildCraftedZipBytes(
        '/mock-docs/canto',
        '/mock-docs/canto/journals.json',
      );
      const zipUri = '/mock-cache/evil.canto.zip';
      mockFs[zipUri] = zipBytes;

      const result = await importJournalNativeJsZip(zipUri, 'Evil Import');
      const imported = await store.getJournal(result.journalId);
      expect(imported).not.toBeNull();
      const importedPage = imported!.pages[0];

      // Untrusted paths & chunk descriptors MUST be stripped
      expect(importedPage.images[0].path).toBe('');
      expect(importedPage.images[0].content).toBeUndefined();
      expect(importedPage.files[0].path).toBe('');

      // Deleting the imported page must NOT wipe victim journal
      await store.deletePage(result.journalId, importedPage.id);
      await new Promise((r) => setTimeout(r, 20));
      const victimAfter = await store.getJournal('journal-victim');
      expect(victimAfter?.pages[0].text).toBe('TOP SECRET VICTIM DATA');

      // Direct LocalStore boundary checks MUST reject out-of-bounds paths
      await expect(store.getAttachment('/mock-docs/canto/journals.json')).rejects.toThrow();
      await expect(store.deleteAttachment('/mock-docs/canto')).rejects.toThrow();
      const victimStillIntact = await store.getJournal('journal-victim');
      expect(victimStillIntact?.pages[0].text).toBe('TOP SECRET VICTIM DATA');
    } finally {
      getStoreSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // E2E-6b (C4): Web JSZip import + LocalStore containment
  // -------------------------------------------------------------------------
  it('E2E-6b (C4 - web import.web.ts): strips untrusted missing attachment paths and enforces IDB LocalStore containment', async () => {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('canto');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
    const encryption = getEncryptionService();
    const store = createWebLocalStore(encryption);
    await store.initialize();
    const getStoreSpy = jest.spyOn(useStorage, 'getLocalStore').mockResolvedValue(store);

    try {
      await seedVictimJournal(store);
      const zipBytes = await buildCraftedZipBytes('canto', 'canto/journals.json');
      const origFetch = globalThis.fetch;
      globalThis.fetch = jest.fn(async () => ({
        arrayBuffer: async () =>
          zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength),
      })) as any;
      try {
        const result = await importJournalWeb('blob:evil', 'Evil Import');
        const imported = await store.getJournal(result.journalId);
        expect(imported).not.toBeNull();
        const importedPage = imported!.pages[0];

        expect(importedPage.images[0].path).toBe('');
        expect(importedPage.images[0].content).toBeUndefined();
        expect(importedPage.files[0].path).toBe('');

        await store.deletePage(result.journalId, importedPage.id);
        await new Promise((r) => setTimeout(r, 20));
        const victimAfter = await store.getJournal('journal-victim');
        expect(victimAfter?.pages[0].text).toBe('TOP SECRET VICTIM DATA');

        await expect(store.getAttachment('canto/journals.json')).rejects.toThrow();
        await expect(store.deleteAttachment('canto')).rejects.toThrow();
        const victimStillIntact = await store.getJournal('journal-victim');
        expect(victimStillIntact?.pages[0].text).toBe('TOP SECRET VICTIM DATA');
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      getStoreSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // E2E-6c (C4): Android native-importer.ts containment
  // -------------------------------------------------------------------------
  it('E2E-6c (C4 - Android native-importer.ts): strips untrusted missing attachment paths and content descriptors', async () => {
    const encryption = getEncryptionService();
    const store = createNativeLocalStore(encryption);
    await store.initialize();
    const getStoreSpy = jest.spyOn(useStorage, 'getLocalStore').mockResolvedValue(store);

    try {
      await seedVictimJournal(store);
      const files = buildCraftedArchiveFiles('/mock-docs/canto', '/mock-docs/canto/journals.json');
      Object.assign(mockNativeArchiveEntries, files);

      const result = await importNativeJournal('/mock-cache/evil.canto.zip', 'Evil Import');
      const imported = await store.getJournal(result.journalId);
      expect(imported).not.toBeNull();
      const importedPage = imported!.pages[0];

      expect(importedPage.images[0].path).toBe('');
      expect(importedPage.images[0].content).toBeUndefined();
      expect(importedPage.files[0].path).toBe('');

      const victimAfter = await store.getJournal('journal-victim');
      expect(victimAfter?.pages[0].text).toBe('TOP SECRET VICTIM DATA');
    } finally {
      getStoreSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // E2E-7 (H8 download slice): Native downloadAttachment blocks traversal & cleans up
  // -------------------------------------------------------------------------
  it('E2E-7 (H8 download slice): blocks ../ path traversal and deletes temp share file in finally', async () => {
    // Seed a sentinel outside cache to verify traversal cannot overwrite it
    const victimFile = '/files/canto/journals.json';
    mockFs[victimFile] = 'ORIGINAL_INTACT';

    let sharedUri: string | undefined;
    mockShareAsync.mockImplementationOnce(async (uri: string) => {
      sharedUri = uri;
      // File must exist during shareAsync and live strictly under /mock-cache/canto-share/
      expect(uri.startsWith('/mock-cache/canto-share/')).toBe(true);
      expect(uri).not.toContain('..');
      expect(uri in mockFs).toBe(true);
    });

    await downloadAttachment('SGVsbG8=', '../../files/canto/journals.json');

    expect(mockFs[victimFile]).toBe('ORIGINAL_INTACT');
    expect(sharedUri).toBeDefined();
    // Temp file MUST be deleted after shareAsync resolves
    expect(sharedUri! in mockFs).toBe(false);

    // Repeat with shareAsync rejecting — temp file MUST STILL be deleted
    let failedUri: string | undefined;
    mockShareAsync.mockImplementationOnce(async (uri: string) => {
      failedUri = uri;
      expect(uri.startsWith('/mock-cache/canto-share/')).toBe(true);
      throw new Error('User cancelled share');
    });

    await expect(downloadAttachment('SGVsbG8=', '../../../etc/passwd')).rejects.toThrow(
      'User cancelled share',
    );
    expect(failedUri).toBeDefined();
    expect(failedUri! in mockFs).toBe(false);
  });
});
