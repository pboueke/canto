/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.3 (Batch 3) — Real-layer E2E tests for export cache hygiene,
 * ZIP bomb bounds (JSZip native + web + Kotlin), Android native import
 * secure-flag parity, page validation + thumbnail cap on import, unencrypted
 * binary disk estimate, and single-`=` web thumbnail padding.
 *
 * Covers: E2E-3.1 (H8), E2E-3.2 (H8), E2E-3.3 (H10, M8, M9).
 */
import JSZip from 'jszip';
import type { JournalContent, Page } from 'canto-data';

const mockFs: Record<string, string | Uint8Array> = {};
const mockWriteCalls: { uri: string; content: unknown; opts?: unknown }[] = [];

function mockNormPath(raw: string): string {
  const parts = raw.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' && out.length === 0) out.push('');
    else if (part === '' || part === '.') continue;
    else if (part === '..') {
      if (out.length > 1) out.pop();
    } else out.push(part);
  }
  return out.join('/') || '/';
}

jest.mock('expo-file-system', () => {
  class MockFile {
    uri: string;
    constructor(...parts: any[]) {
      const joined = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
      this.uri = mockNormPath(joined);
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
    write(content: string | Uint8Array, opts?: unknown) {
      mockWriteCalls.push({ uri: this.uri, content, opts });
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
  }
  class MockDirectory {
    uri: string;
    constructor(...parts: any[]) {
      const joined = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
      this.uri = mockNormPath(joined);
    }
    get name() {
      return this.uri.split('/').pop() ?? '';
    }
    get exists() {
      return Object.keys(mockFs).some((k) => k === this.uri || k.startsWith(`${this.uri}/`));
    }
    create() {}
    list() {
      const prefix = `${this.uri}/`;
      const entries: any[] = [];
      const seen = new Set<string>();
      for (const k of Object.keys(mockFs)) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest.includes('/')) {
          entries.push(new MockFile(k));
        } else {
          const dir = prefix + rest.split('/')[0];
          if (!seen.has(dir)) {
            seen.add(dir);
            entries.push(new MockDirectory(dir));
          }
        }
      }
      return entries;
    }
    delete() {
      for (const k of Object.keys(mockFs)) {
        if (k === this.uri || k.startsWith(`${this.uri}/`)) delete mockFs[k];
      }
    }
  }
  return {
    Paths: { document: { uri: '/mock-docs' }, cache: { uri: '/mock-cache' } },
    File: MockFile,
    Directory: MockDirectory,
  };
});

const mockShareAsync = jest.fn(async () => {});
jest.mock('expo-sharing', () => ({
  shareAsync: (...args: any[]) => (mockShareAsync as any)(...args),
}));

const mockSavedJournals: { journal: JournalContent; key?: Uint8Array }[] = [];
const mockStore = {
  getAttachment: jest.fn(async () => Buffer.from('hello').toString('base64')),
  saveJournal: jest.fn(async (journal: JournalContent, key?: Uint8Array) => {
    mockSavedJournals.push({ journal, key });
  }),
  getJournal: jest.fn(async (id: string) => {
    return mockSavedJournals.find((s) => s.journal.id === id)?.journal ?? null;
  }),
  getJournalOverview: jest.fn(async (id: string) => {
    const found = mockSavedJournals.find((s) => s.journal.id === id)?.journal;
    if (!found) return null;
    const { pages, ...metadata } = found;
    return {
      metadata,
      pages: pages.map((p) => ({ id: p.id, date: p.date, modified: p.modified, tags: p.tags })),
    };
  }),
  getPage: jest.fn(async (jId: string, pId: string) => {
    const found = mockSavedJournals.find((s) => s.journal.id === jId)?.journal;
    return found?.pages.find((p) => p.id === pId) ?? null;
  }),
  saveAttachment: jest.fn(async () => '/mock-docs/canto/j/attachments/att'),
  saveAttachmentStream: jest.fn(async () => '/mock-docs/canto/j/attachments/chunk-att'),
  beginJournalImport: jest.fn(async () => {}),
  updateJournalImport: jest.fn(async () => {}),
  completeJournalImport: jest.fn(async () => {}),
  abortJournalImport: jest.fn(async () => {}),
};

jest.mock('@/hooks/useStorage', () => ({
  getLocalStore: jest.fn(async () => mockStore),
}));

const mockNativeArchive = {
  supportsNativeArchive: jest.fn(() => false),
  openNativeArchive: jest.fn(),
  closeNativeArchive: jest.fn(async () => {}),
  readNativeArchiveText: jest.fn(),
  extractNativeArchiveEntry: jest.fn(),
  nativeArchiveAvailableBytes: jest.fn(async () => 1024 * 1024 * 1024),
};
jest.mock('@/lib/backup/native-archive', () => ({
  supportsNativeArchive: () => mockNativeArchive.supportsNativeArchive(),
  openNativeArchive: (...args: any[]) => mockNativeArchive.openNativeArchive(...args),
  closeNativeArchive: (...args: any[]) => (mockNativeArchive.closeNativeArchive as any)(...args),
  readNativeArchiveText: (...args: any[]) => mockNativeArchive.readNativeArchiveText(...args),
  extractNativeArchiveEntry: (...args: any[]) =>
    mockNativeArchive.extractNativeArchiveEntry(...args),
  nativeArchiveAvailableBytes: () => mockNativeArchive.nativeArchiveAvailableBytes(),
}));

import * as backupExport from '@/lib/backup/export';
import { inspectBackup, importJournal } from '@/lib/backup/import';
import { importNativeJournal } from '@/lib/backup/native-importer';
import { estimateNativeImportDiskUse } from '@/lib/backup/native-import-estimate';
import { aesGcmEncryptBytes, uint8ToBase64 } from '@/lib/encryption/utils';
import { IMPORT_THUMBNAIL_MAX_BYTES } from '@/lib/backup/import-thumbnail';

function makeJournal(pages: Page[] = []): JournalContent {
  return {
    id: 'j-exp',
    title: 'My Private Diary',
    icon: 'book',
    date: '2026-05-01T00:00:00.000Z',
    secure: false,
    salt: uint8ToBase64(new Uint8Array(16).fill(1)),
    pages,
    settings: {
      use24h: false,
      previewTags: true,
      previewThumbnail: true,
      previewIcons: true,
      filterBar: true,
      sort: 'descending',
      autoLocation: false,
      remoteSync: false,
      autoSync: false,
    },
    version: 1,
  };
}

describe('Plan 21.3 Batch 3 — Backup, Export, Archive Bounds & Native Import E2E', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(mockFs)) delete mockFs[k];
    mockWriteCalls.length = 0;
    mockSavedJournals.length = 0;
    mockNativeArchive.supportsNativeArchive.mockReturnValue(false);
  });

  // -------------------------------------------------------------------------
  // E2E-3.1 (H8): Native export writes raw Uint8Array without base64 encoding,
  // deletes exported .canto.zip after share (even on share error), and
  // scavengeBackupCacheFiles cleans stale exports/temp files
  // -------------------------------------------------------------------------
  it('E2E-3.1 (H8): native exportJournal writes raw Uint8Array, cleans up after share, and scavengeBackupCacheFiles removes leftovers', async () => {
    await backupExport.exportJournal(makeJournal(), false);

    // Must write Uint8Array WITHOUT { encoding: 'base64' }
    expect(mockWriteCalls.length).toBeGreaterThan(0);
    const zipWrite = mockWriteCalls[mockWriteCalls.length - 1];
    expect(zipWrite.content).toBeInstanceOf(Uint8Array);
    expect(zipWrite.opts).toBeUndefined();

    // Must delete exported .canto.zip after Sharing.shareAsync completes
    expect(mockFs['/mock-cache/exports/My_Private_Diary.canto.zip']).toBeUndefined();

    // Must ALSO delete exported .canto.zip if Sharing.shareAsync throws
    mockShareAsync.mockRejectedValueOnce(new Error('Share dismissed'));
    await expect(backupExport.exportJournal(makeJournal(), false)).rejects.toThrow();
    expect(mockFs['/mock-cache/exports/My_Private_Diary.canto.zip']).toBeUndefined();

    // Share targets that consume (move) the file leave nothing to clean up
    (mockShareAsync as jest.Mock).mockImplementationOnce(async (uri: string) => {
      delete mockFs[uri];
    });
    await expect(backupExport.exportJournal(makeJournal(), false)).resolves.toBeUndefined();
    expect(mockFs['/mock-cache/exports/My_Private_Diary.canto.zip']).toBeUndefined();

    // Startup cache scavenger removes stale exports, temp imports, and legacy thumbs
    mockFs['/mock-cache/exports/stale.canto.zip'] = new Uint8Array([1, 2, 3]);
    mockFs['/mock-cache/canto-import-abc'] = 'temp';
    mockFs['/mock-cache/canto-encrypted-import-def'] = 'temp';
    mockFs['/mock-cache/thumb-src-ghi'] = 'temp';
    mockFs['/mock-cache/thumb-p1.jpg'] = 'temp';
    mockFs['/mock-cache/unrelated.txt'] = 'keep';

    expect(typeof (backupExport as any).scavengeBackupCacheFiles).toBe('function');
    (backupExport as any).scavengeBackupCacheFiles();

    expect(mockFs['/mock-cache/exports/stale.canto.zip']).toBeUndefined();
    expect(mockFs['/mock-cache/canto-import-abc']).toBeUndefined();
    expect(mockFs['/mock-cache/canto-encrypted-import-def']).toBeUndefined();
    expect(mockFs['/mock-cache/thumb-src-ghi']).toBeUndefined();
    expect(mockFs['/mock-cache/thumb-p1.jpg']).toBeUndefined();
    expect(mockFs['/mock-cache/unrelated.txt']).toBe('keep');

    // Calling scavengeBackupCacheFiles when cache directory is empty/absent is safe
    delete mockFs['/mock-cache/unrelated.txt'];
    expect(() => (backupExport as any).scavengeBackupCacheFiles()).not.toThrow();
  });

  // -------------------------------------------------------------------------
  // E2E-3.2 (H8): JSZip inspectBackup / importJournal enforce ZIP bomb bounds
  // (compression ratio > 200, JSON entry > 4 MiB, legacy encrypted attachment > 32 MiB)
  // -------------------------------------------------------------------------
  it('E2E-3.2 (H8): JSZip inspectBackup & importJournal reject high-ratio ZIP bombs and oversized entries', async () => {
    // High compression ratio bomb: 500 KiB of zeroes compresses to ~500 bytes (ratio ~1000x > 200x)
    const bombZip = new JSZip();
    bombZip.file(
      'manifest.json',
      JSON.stringify({
        version: 1,
        appVersion: '0.21.0',
        exportDate: '2026-05-01T00:00:00.000Z',
        encrypted: false,
        journalTitle: 'Bomb',
      }),
    );
    bombZip.file('attachments/file-f1.bin', new Uint8Array(512 * 1024), {
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
    });
    const bombBytes = await bombZip.generateAsync({ type: 'uint8array' });
    mockFs['/mock-cache/bomb.canto.zip'] = bombBytes;

    await expect(inspectBackup('/mock-cache/bomb.canto.zip')).rejects.toThrow(
      /ratio|bomb|limit|exceeds/i,
    );

    // Oversized JSON entry (> 4 MiB) must be rejected before parsing
    const bigJsonZip = new JSZip();
    bigJsonZip.file(
      'manifest.json',
      JSON.stringify({
        version: 1,
        appVersion: '0.21.0',
        exportDate: '2026-05-01T00:00:00.000Z',
        encrypted: false,
        journalTitle: 'Huge',
      }),
    );
    bigJsonZip.file('journal.json', ' '.repeat(5 * 1024 * 1024), { compression: 'STORE' });
    mockFs['/mock-cache/big-json.canto.zip'] = await bigJsonZip.generateAsync({
      type: 'uint8array',
    });
    await expect(importJournal('/mock-cache/big-json.canto.zip', 'Huge')).rejects.toThrow(
      /limit|exceeds|large/i,
    );
  });

  // -------------------------------------------------------------------------
  // E2E-3.3 (H10, M8, M9): Native import preserves secure=true when
  // manifest.encrypted=true, validates imported pages + caps thumbnails,
  // and native-import-estimate uses 1.0x for unencrypted raw binary entries
  // -------------------------------------------------------------------------
  it('E2E-3.3 (H10, M8, M9): importNativeJournal preserves secure flag on encrypted manifest, validates pages & caps pre-populated thumbnails, and estimates unencrypted binary attachments at 1.0x', async () => {
    const key = new Uint8Array(32).fill(11);
    const salt = uint8ToBase64(new Uint8Array(16).fill(2));
    const manifestJson = JSON.stringify({
      version: 1,
      appVersion: '0.21.0',
      exportDate: '2026-05-01T00:00:00.000Z',
      encrypted: true,
      journalTitle: 'Encrypted Backup',
      salt,
      kdfIterations: 50_000,
    });
    // journalData.secure is FALSE even though manifest.encrypted is TRUE (H10)!
    const journalJson = JSON.stringify({
      id: 'old-j',
      title: 'Encrypted Backup',
      icon: 'lock',
      date: '2026-05-01T00:00:00.000Z',
      secure: false,
      salt,
      kdfIterations: 50_000,
      version: 1,
    });
    const oversizedThumb = Buffer.alloc(IMPORT_THUMBNAIL_MAX_BYTES + 4096, 0x41).toString('base64');
    const pageJson = JSON.stringify({
      id: 'p1',
      text: 'Hello',
      date: '2026-05-01T12:00:00.000Z',
      tags: [],
      files: [],
      images: [],
      comments: [],
      modified: 1_700_000_000_000,
      deleted: false,
      thumbnail: oversizedThumb,
    });

    const encJournal = await aesGcmEncryptBytes(journalJson, key);
    const encPage = await aesGcmEncryptBytes(pageJson, key);

    mockNativeArchive.openNativeArchive.mockResolvedValue({
      id: 'arch-1',
      sourceFingerprint: 'fp-1',
      entries: [
        {
          name: 'manifest.json',
          size: manifestJson.length,
          compressedSize: manifestJson.length,
          method: 0,
          crc: 0,
          directory: false,
        },
        {
          name: 'journal.json',
          size: encJournal.byteLength,
          compressedSize: encJournal.byteLength,
          method: 0,
          crc: 0,
          directory: false,
        },
        {
          name: 'pages/p1.json',
          size: encPage.byteLength,
          compressedSize: encPage.byteLength,
          method: 0,
          crc: 0,
          directory: false,
        },
      ],
    });
    mockNativeArchive.readNativeArchiveText.mockImplementation(async (_arch: any, name: string) => {
      if (name === 'manifest.json') return manifestJson;
      throw new Error(`Unexpected readText: ${name}`);
    });
    mockNativeArchive.extractNativeArchiveEntry.mockImplementation(
      async (_arch: any, name: string, destUri: string) => {
        const bytes = name === 'journal.json' ? encJournal : encPage;
        mockFs[mockNormPath(destUri)] = bytes;
        return { uri: destUri, size: bytes.byteLength };
      },
    );

    const res = await importNativeJournal('/mock-cache/in.canto.zip', 'Encrypted Backup', key);
    const saved = mockSavedJournals.find((s) => s.journal.id === res.journalId);
    expect(saved).toBeDefined();
    // H10: MUST be secure: true and saved WITH key when manifest.encrypted is true!
    expect(saved!.journal.secure).toBe(true);
    expect(saved!.key).toBeDefined();
    // M8: Oversized pre-populated thumbnail MUST be stripped!
    expect(saved!.journal.pages[0].thumbnail).toBeUndefined();

    // M9: Unencrypted native-import-estimate must use 1.0x raw binary size, not 0.75x base64 decode
    const oneMiB = 1024 * 1024;
    const entries = [
      {
        name: 'attachments/image-1.jpg',
        size: oneMiB,
        compressedSize: oneMiB,
        method: 0,
        crc: 0,
        directory: false,
      },
    ];
    const copies = new Map([['attachments/image-1.jpg', 1]]);
    const unencEst = (estimateNativeImportDiskUse as any)(entries, copies, 512 * 1024, false);
    const encEst = (estimateNativeImportDiskUse as any)(entries, copies, 512 * 1024, true);
    expect(unencEst.localStorageBytes).toBeGreaterThan(encEst.localStorageBytes);

    // M8: validateZipArchiveBounds & assertEncryptedAttachmentCanBeRead edge cases
    const {
      validateZipArchiveBounds,
      assertEncryptedAttachmentCanBeRead,
      MAX_ZIP_ENTRIES,
      MAX_ZIP_UNCOMPRESSED_BYTES,
      MAX_LEGACY_ENCRYPTED_ATTACHMENT_BYTES,
    } = require('@/lib/backup/zip-attachment-stream');
    expect(() =>
      validateZipArchiveBounds({ files: { '../evil.txt': { name: '../evil.txt', dir: false } } }),
    ).toThrow(/Unsafe ZIP entry name/);
    expect(() =>
      validateZipArchiveBounds({ files: { '/abs.txt': { name: '/abs.txt', dir: false } } }),
    ).toThrow(/Unsafe ZIP entry name/);
    expect(() =>
      validateZipArchiveBounds({
        files: {
          'a.bin': {
            name: 'a.bin',
            dir: false,
            _data: { uncompressedSize: 100, compressedSize: 0 },
          },
        },
      }),
    ).toThrow(/ratio/);
    expect(() =>
      validateZipArchiveBounds({
        files: {
          'a.bin': {
            name: 'a.bin',
            dir: false,
            _data: {
              uncompressedSize: MAX_ZIP_UNCOMPRESSED_BYTES + 1,
              compressedSize: 10_000_000_000,
            },
          },
        },
      }),
    ).toThrow(/uncompressed size exceeds limit/);
    expect(() =>
      validateZipArchiveBounds({
        files: {
          'a.bin': {
            name: 'a.bin',
            dir: false,
            _data: { uncompressedSize: -1, compressedSize: 1 },
          },
        },
      }),
    ).toThrow(/invalid uncompressed size/);
    expect(() =>
      validateZipArchiveBounds({
        files: {
          'a.bin': {
            name: 'a.bin',
            dir: false,
            _data: { uncompressedSize: 1, compressedSize: -1 },
          },
        },
      }),
    ).toThrow(/invalid compressed size/);
    // Entries whose central directory omits the uncompressed size skip ratio/total checks
    expect(() =>
      validateZipArchiveBounds({
        files: { 'a.bin': { name: 'a.bin', dir: false, _data: { compressedSize: 5 } } },
      }),
    ).not.toThrow();
    const tooMany: Record<string, any> = {};
    for (let i = 0; i <= MAX_ZIP_ENTRIES; i++) tooMany[`f${i}`] = { name: `f${i}`, dir: false };
    expect(() => validateZipArchiveBounds({ files: tooMany })).toThrow(/too many entries/);
    expect(() =>
      validateZipArchiveBounds({
        files: {
          'pages/': { name: 'pages/', dir: true },
          'nodata.json': { name: 'nodata.json', dir: false },
        },
      }),
    ).not.toThrow();
    expect(() =>
      assertEncryptedAttachmentCanBeRead({
        name: 'attachments/file-1.bin',
        _data: { uncompressedSize: MAX_LEGACY_ENCRYPTED_ATTACHMENT_BYTES + 1 },
      }),
    ).toThrow(/too large/);

    // M8: JSZip native + web importers sanitize oversized pre-populated page thumbnails & reject invalid pages
    const thumbZip = new JSZip();
    thumbZip.file(
      'manifest.json',
      JSON.stringify({
        version: 1,
        appVersion: '0.21.0',
        exportDate: '2026-05-01T00:00:00.000Z',
        encrypted: false,
        journalTitle: 'Thumb Cap',
      }),
    );
    thumbZip.file(
      'journal.json',
      JSON.stringify({
        id: 'old-j2',
        title: 'Thumb Cap',
        icon: 'book',
        date: '2026-05-01T00:00:00.000Z',
        secure: false,
        version: 1,
      }),
    );
    thumbZip.file(
      'pages/p1.json',
      JSON.stringify({
        id: 'p1',
        text: 'OK',
        date: '2026-05-01T12:00:00.000Z',
        tags: [],
        files: [],
        images: [],
        comments: [],
        modified: 1_700_000_000_000,
        deleted: false,
        thumbnail: oversizedThumb,
      }),
    );
    const thumbBytes = await thumbZip.generateAsync({ type: 'uint8array' });
    mockFs['/mock-cache/thumb-cap.canto.zip'] = thumbBytes;
    const importedThumb = await importJournal('/mock-cache/thumb-cap.canto.zip', 'Thumb Cap');
    const savedThumb = mockSavedJournals.find((s) => s.journal.id === importedThumb.journalId);
    expect(savedThumb?.journal.pages[0].thumbnail).toBeUndefined();

    // Web importer also validates pages & caps pre-populated thumbnails
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = jest.fn(async () => ({
      arrayBuffer: async () => thumbBytes.slice().buffer,
    }));
    try {
      const webImport = require('@/lib/backup/import.web');
      const webRes = await webImport.importJournal('blob:thumb-cap', 'Web Thumb Cap');
      const savedWeb = mockSavedJournals.find((s) => s.journal.id === webRes.journalId);
      expect(savedWeb?.journal.pages[0].thumbnail).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
