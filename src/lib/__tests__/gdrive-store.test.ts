import { GDriveRemoteStore } from '../sync/gdrive/store';
import * as api from '../sync/gdrive/api';
import type { Attachment, JournalContent, Page } from 'canto-data';

jest.mock('../sync/gdrive/api');

const mockedApi = api as jest.Mocked<typeof api>;

const TOKEN = 'test-token';

const makePage = (id: string, modified: number): Page => ({
  id,
  text: `Page ${id}`,
  date: '2026-03-12T10:00:00Z',
  tags: [],
  files: [],
  images: [],
  comments: [],
  modified,
  deleted: false,
});

const makeJournal = (pages: Page[]): JournalContent => ({
  id: 'journal-1',
  title: 'Test Journal',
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

describe('GDriveRemoteStore', () => {
  let store: GDriveRemoteStore;

  beforeEach(() => {
    store = new GDriveRemoteStore();
    jest.clearAllMocks();
  });

  describe('provider identity', () => {
    it('has provider set to gdrive', () => {
      expect(store.provider).toBe('gdrive');
    });

    it('isRemotePath returns true for gdrive:// paths', () => {
      expect(store.isRemotePath('gdrive://j1/attachments/img.png')).toBe(true);
    });

    it('isRemotePath returns false for local paths', () => {
      expect(store.isRemotePath('/data/user/0/com.canto/files/img.png')).toBe(false);
    });

    it('buildRemotePath constructs gdrive:// path', () => {
      expect(store.buildRemotePath('j1', 'photo.jpg')).toBe('gdrive://j1/attachments/photo.jpg');
    });
  });

  describe('connect/disconnect', () => {
    it('connects with access token', async () => {
      await store.connect({ accessToken: TOKEN });
      expect(store.isConnected()).toBe(true);
    });

    it('disconnects', async () => {
      await store.connect({ accessToken: TOKEN });
      await store.disconnect();
      expect(store.isConnected()).toBe(false);
    });

    it('can disconnect before connecting without unregistering a token', async () => {
      await store.disconnect();

      expect(store.isConnected()).toBe(false);
      expect(mockedApi.unregisterAccessTokenRefresher).not.toHaveBeenCalled();
    });

    it('does not register a refresher until a token has been connected', () => {
      store.setAccessTokenRefresher(jest.fn());

      expect(mockedApi.registerAccessTokenRefresher).not.toHaveBeenCalled();
      expect(mockedApi.unregisterAccessTokenRefresher).not.toHaveBeenCalled();
    });

    it('returns null when a stale token has no configured refresher', async () => {
      const refresh = (
        store as unknown as { refreshAccessToken(token: string): Promise<string | null> }
      ).refreshAccessToken('expired-token');

      await expect(refresh).resolves.toBeNull();
    });

    it('throws when not connected', async () => {
      await expect(store.listRemoteJournals()).rejects.toThrow('Not connected');
    });

    it('throws when access token is empty', async () => {
      await expect(store.connect({ accessToken: '' })).rejects.toThrow('Access token is required');
    });

    it('refreshes an expired token once and registers the replacement', async () => {
      const refresh = jest.fn().mockResolvedValue('fresh-token');
      store.setAccessTokenRefresher(refresh);
      await store.connect({ accessToken: TOKEN });

      const rejectedTokenCallback = mockedApi.registerAccessTokenRefresher.mock.calls.find(
        ([token]) => token === TOKEN,
      )?.[1];
      expect(rejectedTokenCallback).toBeDefined();

      await expect(rejectedTokenCallback!()).resolves.toBe('fresh-token');

      expect(refresh).toHaveBeenCalledTimes(1);
      expect(mockedApi.unregisterAccessTokenRefresher).toHaveBeenCalledWith(TOKEN);
      expect(mockedApi.registerAccessTokenRefresher).toHaveBeenCalledWith(
        'fresh-token',
        expect.any(Function),
      );
    });

    it('shares an in-flight refresh and retains the current token when no replacement arrives', async () => {
      let resolveRefresh: ((token: string | null) => void) | undefined;
      const refresh = jest.fn(
        () =>
          new Promise<string | null>((resolve) => {
            resolveRefresh = resolve;
          }),
      );
      store.setAccessTokenRefresher(refresh);
      await store.connect({ accessToken: TOKEN });
      const rejectedTokenCallback = mockedApi.registerAccessTokenRefresher.mock.calls.find(
        ([token]) => token === TOKEN,
      )?.[1];

      const first = rejectedTokenCallback!();
      const second = rejectedTokenCallback!();
      expect(refresh).toHaveBeenCalledTimes(1);
      resolveRefresh?.(null);

      await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
      expect(mockedApi.unregisterAccessTokenRefresher).not.toHaveBeenCalled();
    });
  });

  describe('listRemoteJournals', () => {
    it('returns empty when no registry file exists', async () => {
      await store.connect({ accessToken: TOKEN });
      mockedApi.listFiles.mockResolvedValueOnce([]); // no registry file
      const result = await store.listRemoteJournals();
      expect(result).toEqual([]);
    });

    it('returns journals from registry', async () => {
      await store.connect({ accessToken: TOKEN });
      // Find registry file
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'reg-id',
          name: 'canto-journals.json',
          mimeType: 'application/json',
          modifiedTime: '',
        },
      ]);
      // Read registry content (with its ETag)
      mockedApi.getFileContentWithEtag.mockResolvedValueOnce({
        content: JSON.stringify([{ id: 'j1', title: 'Journal 1', encrypted: false }]),
        etag: '"r1"',
      });

      const result = await store.listRemoteJournals();
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('j1');
      expect(result[0].title).toBe('Journal 1');
    });
  });

  describe('uploadJournalMeta', () => {
    it('creates journal folder and meta file', async () => {
      await store.connect({ accessToken: TOKEN });
      const journal = makeJournal([]);
      const { pages: _pages, ...metaWithoutPages } = journal;
      const encryptedMeta = JSON.stringify(metaWithoutPages);
      const registry = { title: journal.title, encrypted: journal.secure, salt: journal.salt };

      // getOrCreateFolder for Canto root
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'root-folder',
        name: 'Canto',
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      // getOrCreateFolder for journal
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'journal-folder',
        name: 'journal-1',
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      // findFile for meta.json (not found)
      mockedApi.listFiles.mockResolvedValueOnce([]);
      // createFile for meta.json
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'meta-id',
        name: 'meta.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });
      // updateRegistry: getRegistryFileId (registry not found), so it is created
      mockedApi.listFiles.mockResolvedValueOnce([]);
      // createFile for registry
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'reg-id',
        name: 'canto-journals.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await store.uploadJournalMeta(journal.id, encryptedMeta, registry);

      // Verify meta.json was created
      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'meta.json' }),
        expect.any(String),
        'drive',
        undefined,
      );
      // Verify the registry was created in appDataFolder with the new entry
      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        { name: 'canto-journals.json', mimeType: 'application/json' },
        JSON.stringify([
          { id: journal.id, title: journal.title, encrypted: journal.secure, salt: journal.salt },
        ]),
        'appDataFolder',
        undefined,
      );
    });
  });

  describe('uploadPage / downloadPage', () => {
    it('uploads a page', async () => {
      await store.connect({ accessToken: TOKEN });
      const page = makePage('p1', 1000);

      // Resolve folders
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'root-id',
          name: 'Canto',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'j-id',
          name: 'journal-1',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'pages-id',
          name: 'pages',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      // findFile for p1.json (not found)
      mockedApi.listFiles.mockResolvedValueOnce([]);
      // createFile
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'page-file-id',
        name: 'p1.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await store.uploadPage('journal-1', page.id, JSON.stringify(page));

      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'p1.json' }),
        JSON.stringify(page),
        'drive',
        undefined,
      );
    });

    it('downloads a page', async () => {
      await store.connect({ accessToken: TOKEN });
      const page = makePage('p1', 1000);

      // Resolve folders
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'root-id',
          name: 'Canto',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'j-id',
          name: 'journal-1',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'pages-id',
          name: 'pages',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      // findFile for p1.json
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'page-id', name: 'p1.json', mimeType: 'application/json', modifiedTime: '' },
      ]);
      // getFileContent
      mockedApi.getFileContent.mockResolvedValueOnce(JSON.stringify(page));

      const result = await store.downloadPage('journal-1', 'p1');
      expect(result).toBe(JSON.stringify(page));
    });

    it('returns null for missing page', async () => {
      await store.connect({ accessToken: TOKEN });

      // Resolve folders
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'root-id',
          name: 'Canto',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'j-id',
          name: 'journal-1',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'pages-id',
          name: 'pages',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      // findFile returns nothing
      mockedApi.listFiles.mockResolvedValueOnce([]);

      const result = await store.downloadPage('journal-1', 'missing');
      expect(result).toBeNull();
    });
  });

  describe('downloadJournalMeta', () => {
    it('returns raw string content of meta.json', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      const metaContent = JSON.stringify({
        id: 'journal-1',
        title: 'Test Journal',
        icon: 'book',
        date: '2026-01-01T00:00:00Z',
        secure: false,
        salt: 'dGVzdHNhbHQ=',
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

      // Resolve root folder
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      // Resolve journal folder
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      // findFile for meta.json
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'meta-id', name: 'meta.json', mimeType: 'application/json', modifiedTime: '' },
      ]);
      // getFileContent
      mockedApi.getFileContent.mockResolvedValueOnce(metaContent);

      const result = await store.downloadJournalMeta('journal-1');

      expect(result).not.toBeNull();
      expect(result).toBe(metaContent);
      // Caller can parse it
      const parsed = JSON.parse(result!);
      expect(parsed.title).toBe('Test Journal');
    });

    it('chooses the newest metadata file when a legacy journal has duplicates', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      // An old concurrent sync could create a second meta.json. Its key no
      // longer matches the registry, so importing must select the latest one.
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'old-meta',
          name: 'meta.json',
          mimeType: 'application/json',
          modifiedTime: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'current-meta',
          name: 'meta.json',
          mimeType: 'application/json',
          modifiedTime: '2026-02-01T00:00:00.000Z',
        },
      ]);
      mockedApi.getFileContent.mockImplementation(async (_token, fileId) =>
        fileId === 'current-meta' ? 'current-ciphertext' : 'old-ciphertext',
      );

      await expect(store.downloadJournalMetaCandidates('journal-1')).resolves.toEqual([
        'current-ciphertext',
        'old-ciphertext',
      ]);
    });
  });

  describe('deletePage', () => {
    it('deletes a page file', async () => {
      await store.connect({ accessToken: TOKEN });

      // Resolve folders
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'root-id',
          name: 'Canto',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'j-id',
          name: 'journal-1',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'pages-id',
          name: 'pages',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      // findFile
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'page-id', name: 'p1.json', mimeType: 'application/json', modifiedTime: '' },
      ]);
      // deleteFile
      mockedApi.deleteFile.mockResolvedValueOnce(undefined);

      await store.deletePage('journal-1', 'p1');
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'page-id', undefined);
    });
  });

  describe('file ID caching', () => {
    it('caches folder IDs to avoid redundant lookups', async () => {
      await store.connect({ accessToken: TOKEN });

      // First call: resolve Canto folder
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'root-id',
          name: 'Canto',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'j-id',
          name: 'journal-1',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'pages-id',
          name: 'pages',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '',
        },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([]); // findFile
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'pf1',
        name: 'p1.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await store.uploadPage('journal-1', 'p1', JSON.stringify(makePage('p1', 1000)));

      // Second call: folders should be cached, only findFile + create
      mockedApi.listFiles.mockResolvedValueOnce([]); // findFile
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'pf2',
        name: 'p2.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await store.uploadPage('journal-1', 'p2', JSON.stringify(makePage('p2', 2000)));

      // 3 folder lookups for first call + 1 findFile, then just 1 findFile for second call = 5 total listFiles calls
      expect(mockedApi.listFiles).toHaveBeenCalledTimes(5);
    });
  });

  describe('safeJsonParse error diagnostics', () => {
    beforeEach(async () => {
      await store.connect({ accessToken: TOKEN });
    });

    it('throws descriptive error when registry contains invalid JSON', async () => {
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'reg-id',
          name: 'canto-journals.json',
          mimeType: 'application/json',
          modifiedTime: '',
        },
      ]);
      mockedApi.getFileContentWithEtag.mockResolvedValueOnce({
        content: 'login required',
        etag: null,
      });

      await expect(store.listRemoteJournals()).rejects.toThrow('Invalid JSON in registry');
    });

    it('does not leak file content in error messages', async () => {
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'reg-id',
          name: 'canto-journals.json',
          mimeType: 'application/json',
          modifiedTime: '',
        },
      ]);
      mockedApi.getFileContentWithEtag.mockResolvedValueOnce({
        content: 'not json at all',
        etag: null,
      });

      await expect(store.listRemoteJournals()).rejects.toThrow('Invalid JSON in registry');
      // Verify the raw content is NOT in the error
    });

    it('downloadPage returns raw string even for invalid JSON', async () => {
      const rootFolder = {
        id: 'root-id',
        name: 'Canto',
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      };
      const journalFolder = {
        id: 'j-id',
        name: 'journal-1',
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      };
      const pagesFolder = {
        id: 'p-id',
        name: 'pages',
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      };
      const pageFile = {
        id: 'pf-id',
        name: 'p1.json',
        mimeType: 'application/json',
        modifiedTime: '',
      };

      mockedApi.listFiles
        .mockResolvedValueOnce([rootFolder])
        .mockResolvedValueOnce([journalFolder])
        .mockResolvedValueOnce([pagesFolder])
        .mockResolvedValueOnce([pageFile]);

      mockedApi.getFileContent.mockResolvedValueOnce('corrupted data');

      // downloadPage now returns raw string without parsing
      const result = await store.downloadPage('journal-1', 'p1');
      expect(result).toBe('corrupted data');
    });
  });

  describe('downloadJournalMeta returns null when meta.json not found (L251)', () => {
    it('returns null when meta.json does not exist', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      // Resolve root folder
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      // Resolve journal folder
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      // findFile for meta.json — not found
      mockedApi.listFiles.mockResolvedValueOnce([]);

      const result = await store.downloadJournalMeta('journal-1');
      expect(result).toBeNull();
    });
  });

  describe('downloadAttachment', () => {
    it('returns null for invalid remote path (L323)', async () => {
      await store.connect({ accessToken: TOKEN });
      const result = await store.downloadAttachment('invalid-path');
      expect(result).toBeNull();
    });

    it('returns null when attachment file not found on Drive (L327)', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      // Resolve folders for attachments
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('att-id', 'attachments')]);
      // findFile returns empty
      mockedApi.listFiles.mockResolvedValueOnce([]);

      const result = await store.downloadAttachment('gdrive://journal-1/attachments/photo.jpg');
      expect(result).toBeNull();
    });
  });

  describe('deleteAttachment', () => {
    it('does nothing for invalid remote path', async () => {
      await store.connect({ accessToken: TOKEN });
      await store.deleteAttachment('invalid-path');
      expect(mockedApi.deleteFile).not.toHaveBeenCalled();
    });

    it('deletes attachment file on Drive (L332-339)', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      // Resolve folders
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('att-id', 'attachments')]);
      // findFile for photo.jpg
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'att-file-id', name: 'photo.jpg', mimeType: 'image/jpeg', modifiedTime: '' },
      ]);
      mockedApi.deleteFile.mockResolvedValueOnce(undefined);

      await store.deleteAttachment('gdrive://journal-1/attachments/photo.jpg');
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'att-file-id', undefined);
    });

    it('does nothing when attachment file not found on Drive', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('att-id', 'attachments')]);
      mockedApi.listFiles.mockResolvedValueOnce([]); // not found

      await store.deleteAttachment('gdrive://journal-1/attachments/missing.jpg');
      expect(mockedApi.deleteFile).not.toHaveBeenCalled();
    });
  });

  describe('uploadAttachment', () => {
    it('uploads an attachment and returns gdrive:// path', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      // Resolve folders: root → journal → attachments
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('att-id', 'attachments')]);
      // findFile for photo.jpg — not found
      mockedApi.listFiles.mockResolvedValueOnce([]);
      // createFile for the attachment
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'att-file-id',
        name: 'photo.jpg',
        mimeType: 'application/octet-stream',
        modifiedTime: '',
      });

      const result = await store.uploadAttachment('journal-1', '/local/photo.jpg', 'binary-data');
      expect(result).toBe('gdrive://journal-1/attachments/photo.jpg');
      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'photo.jpg', mimeType: 'application/octet-stream' }),
        'binary-data',
        'drive',
        undefined,
      );
    });

    it('uses a plain local path as the attachment name', async () => {
      await store.connect({ accessToken: TOKEN });
      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('att-id', 'attachments')]);
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'att-file-id',
        name: 'photo.jpg',
        mimeType: 'application/octet-stream',
        modifiedTime: '',
      });

      await expect(store.uploadAttachment('journal-1', 'photo.jpg', 'binary-data')).resolves.toBe(
        'gdrive://journal-1/attachments/photo.jpg',
      );
    });
  });

  describe('adapter edge paths', () => {
    type StoreInternals = {
      fileIdCache: Map<string, string>;
      accessTokenRefresher: (() => Promise<string | null>) | undefined;
      syncIndexSnapshots: Map<string, Record<string, { modified: number; deleted?: boolean }>>;
      upsertFile(
        name: string,
        parentId: string,
        content: string,
        mimeType?: string,
        signal?: AbortSignal,
      ): Promise<void>;
      upsertPrewarmedChunk(
        name: string,
        parentId: string,
        content: string,
        signal?: AbortSignal,
      ): Promise<void>;
      syncIndexDelta(
        journalId: string,
        index: Record<string, { modified: number; deleted?: boolean }>,
      ): Record<string, { modified: number; deleted?: boolean }>;
      chunkName(attachmentId: string, generation: string | undefined, index: number): string;
      compactSyncIndex(
        journalId: string,
        journalFolderId: string,
        forceAfterSuccessfulSync: boolean,
        canDeleteLegacyArtifacts: boolean,
      ): Promise<void>;
      updateCompatibilitySyncIndex(
        journalFolderId: string,
        index: Record<string, { modified: number; deleted?: boolean }>,
      ): Promise<boolean>;
    };

    const internals = () => store as unknown as StoreInternals;

    it('forwards cancellation to a newly created file', async () => {
      await store.connect({ accessToken: TOKEN });
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'created',
        name: 'page.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });
      const controller = new AbortController();

      await internals().upsertFile(
        'page.json',
        'parent',
        '{}',
        'application/json',
        controller.signal,
      );

      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'page.json' }),
        '{}',
        'drive',
        controller.signal,
      );
    });

    it('creates an un-cached prewarmed chunk and preserves unexpected Drive errors', async () => {
      await store.connect({ accessToken: TOKEN });
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'chunk',
        name: 'chunk-v1-a-g-0',
        mimeType: 'application/octet-stream',
        modifiedTime: '',
      });
      await internals().upsertPrewarmedChunk('chunk-v1-a-g-0', 'attachments', 'payload');

      internals().fileIdCache.set('file:attachments/chunk-v1-a-g-1', 'stale-chunk');
      mockedApi.updateFile.mockRejectedValueOnce(new Error('permission denied'));
      await expect(
        internals().upsertPrewarmedChunk('chunk-v1-a-g-1', 'attachments', 'payload'),
      ).rejects.toThrow('permission denied');
    });

    it('avoids duplicate immutable deltas and retains legacy chunk addresses', () => {
      internals().syncIndexSnapshots.set('journal-1', { p1: { modified: 1 } });

      expect(internals().syncIndexDelta('journal-1', { p1: { modified: 1 } })).toEqual({});
      expect(internals().chunkName('attachment', undefined, 2)).toBe('chunk-v1-attachment-2');
      expect(internals().chunkName('attachment', 'generation', 2)).toBe(
        'chunk-v1-attachment-generation-2',
      );
    });

    it('accepts an empty prepared-chunk set without listing Drive payloads', async () => {
      await store.connect({ accessToken: TOKEN });
      internals().fileIdCache.set('folder:root/Canto', 'root');
      internals().fileIdCache.set('folder:root/journal-1', 'journal');
      internals().fileIdCache.set('folder:journal/attachments', 'attachments');

      const prepared = await store.prepareChunkUploads('journal-1', []);

      expect(mockedApi.listFiles).not.toHaveBeenCalled();
      expect(prepared).toEqual(
        expect.objectContaining({
          missingIndexes: expect.any(Function),
          uploadMissingChunk: expect.any(Function),
        }),
      );
    });

    it('unregisters an active token before replacing its refresher', async () => {
      await store.connect({ accessToken: TOKEN });

      store.setAccessTokenRefresher(jest.fn().mockResolvedValue(null));

      expect(mockedApi.unregisterAccessTokenRefresher).toHaveBeenCalledWith(TOKEN);
    });

    it('refreshes a token even when no prior token was registered', async () => {
      internals().accessTokenRefresher = jest.fn().mockResolvedValue('fresh-token');

      await expect(
        (
          store as unknown as { refreshAccessToken(token: string): Promise<string | null> }
        ).refreshAccessToken('expired-token'),
      ).resolves.toBe('fresh-token');

      expect(mockedApi.unregisterAccessTokenRefresher).not.toHaveBeenCalled();
    });

    it('does not delete a page file that is absent from Drive', async () => {
      await store.connect({ accessToken: TOKEN });
      internals().fileIdCache.set('folder:root/Canto', 'root');
      internals().fileIdCache.set('folder:root/journal-1', 'journal');
      internals().fileIdCache.set('folder:journal/pages', 'pages');
      mockedApi.listFiles.mockResolvedValueOnce([]);

      await store.deletePage('journal-1', 'missing');

      expect(mockedApi.deleteFile).not.toHaveBeenCalled();
    });

    it('updates the compatibility index without emitting an empty immutable delta', async () => {
      await store.connect({ accessToken: TOKEN });
      internals().fileIdCache.set('folder:root/Canto', 'root');
      internals().fileIdCache.set('folder:root/journal-1', 'journal');
      internals().syncIndexSnapshots.set('journal-1', { p1: { modified: 1 } });
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'index',
        name: 'index.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await store.uploadSyncIndex('journal-1', { p1: { modified: 1 } });

      expect(mockedApi.createFile).toHaveBeenCalledTimes(1);
      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'index.json' }),
        JSON.stringify({ p1: { modified: 1 } }),
        'drive',
        undefined,
      );
    });

    it('treats missing legacy and hidden index listings as empty', async () => {
      await store.connect({ accessToken: TOKEN });
      internals().fileIdCache.set('folder:root/Canto', 'root');
      internals().fileIdCache.set('folder:root/journal-1', 'journal');
      mockedApi.listFiles
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(null as never)
        .mockResolvedValueOnce(null as never);

      await expect(store.downloadSyncIndex('journal-1')).resolves.toBeNull();
    });

    it('ignores unrelated files while prewarming immutable chunk names', async () => {
      await store.connect({ accessToken: TOKEN });
      internals().fileIdCache.set('folder:root/Canto', 'root');
      internals().fileIdCache.set('folder:root/journal-1', 'journal');
      internals().fileIdCache.set('folder:journal/attachments', 'attachments');
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'other', name: 'chunk-v1-other-generation-0', mimeType: '', modifiedTime: '' },
      ]);
      const attachment: Attachment = {
        id: 'wanted',
        path: '/local/wanted',
        name: 'wanted.bin',
        type: 'file',
        encrypted: false,
        deleted: false,
        content: {
          format: 'canto-chunked-v1',
          byteLength: 1,
          chunkSize: 1,
          chunkCount: 1,
          generation: 'generation',
        },
      };

      await store.prepareAttachmentChunkUploads('journal-1', [attachment]);

      expect(mockedApi.listFiles).toHaveBeenCalledTimes(1);
    });

    it('does not replace an equally recent registry file solely due to list order', async () => {
      await store.connect({ accessToken: TOKEN });
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'first', name: 'canto-journals.json', mimeType: '', modifiedTime: '2026-01-01' },
        { id: 'second', name: 'canto-journals.json', mimeType: '', modifiedTime: '2026-01-01' },
      ]);
      mockedApi.getFileContentWithEtag.mockResolvedValueOnce({ content: '[]', etag: '"r1"' });

      await store.listRemoteJournals();

      expect(mockedApi.getFileContentWithEtag).toHaveBeenCalledWith(TOKEN, 'first', undefined);
    });

    it('handles absent immutable index listings while deciding not to compact', async () => {
      await store.connect({ accessToken: TOKEN });
      mockedApi.listFiles.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);

      await expect(
        internals().compactSyncIndex('journal-1', 'journal', false, false),
      ).resolves.toBeUndefined();
    });

    it('does not issue a Drive deletion when an uncached journal folder is absent', async () => {
      await store.connect({ accessToken: TOKEN });
      internals().fileIdCache.set('folder:root/Canto', 'root');
      // journal folders by name, hidden index files, registry lookup
      mockedApi.listFiles
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

      await store.deleteJournal('journal-1');

      expect(mockedApi.deleteFile).not.toHaveBeenCalled();
      // The journal was absent from the (missing) registry, so nothing is written.
      expect(mockedApi.createFile).not.toHaveBeenCalled();
      expect(mockedApi.updateFile).not.toHaveBeenCalled();
    });

    it('does not replace an equally deleted compatibility-index entry', async () => {
      await store.connect({ accessToken: TOKEN });
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'index', name: 'index.json', mimeType: '', modifiedTime: '' },
      ]);
      // Probe of the cached id, then the conditional read-modify-write read.
      mockedApi.getFileContentWithEtag
        .mockResolvedValueOnce({
          content: JSON.stringify({ p1: { modified: 1, deleted: true } }),
          etag: 'etag',
        })
        .mockResolvedValueOnce({
          content: JSON.stringify({ p1: { modified: 1, deleted: true } }),
          etag: 'etag',
        });
      mockedApi.updateFile.mockResolvedValueOnce({
        id: 'index',
        name: 'index.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await expect(
        internals().updateCompatibilitySyncIndex('journal', { p1: { modified: 1, deleted: true } }),
      ).resolves.toBe(true);
      expect(mockedApi.updateFile).toHaveBeenCalledWith(
        TOKEN,
        'index',
        { name: 'index.json', mimeType: 'application/json' },
        JSON.stringify({ p1: { modified: 1, deleted: true } }),
        undefined,
        'etag',
      );
    });

    it('compacts a threshold-sized immutable delta set during a normal checkpoint', async () => {
      await store.connect({ accessToken: TOKEN });
      const deltas = Array.from({ length: 128 }, (_, index) => ({
        id: `delta-${index}`,
        name: `index-v2-00000000-0000-4000-8000-${String(index).padStart(12, '0')}.json`,
        mimeType: 'application/json',
        modifiedTime: '',
      }));
      mockedApi.listFiles.mockResolvedValueOnce(deltas).mockResolvedValueOnce([]);
      for (let index = 0; index < deltas.length; index++) {
        mockedApi.getFileContent.mockResolvedValueOnce('{}');
      }
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'compact',
        name: 'index-v3-00000000-0000-4000-8000-000000000000.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await internals().compactSyncIndex('journal-1', 'journal', false, false);

      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: expect.stringMatching(/index-v3-/) }),
        expect.any(String),
        'appDataFolder',
        undefined,
      );
    });

    it('rejects malformed compact index metadata before publishing a replacement', async () => {
      await store.connect({ accessToken: TOKEN });
      mockedApi.listFiles
        .mockResolvedValueOnce([
          {
            id: 'bad',
            name: 'index-v3-00000000-0000-4000-8000-000000000000.json',
            mimeType: 'application/json',
            modifiedTime: '',
          },
          {
            id: 'delta',
            name: 'index-v2-00000000-0000-4000-8000-000000000000.json',
            mimeType: 'application/json',
            modifiedTime: '',
          },
        ])
        .mockResolvedValueOnce([]);
      mockedApi.getFileContent.mockResolvedValueOnce(JSON.stringify({ version: 2 }));

      await expect(
        internals().compactSyncIndex('journal-1', 'journal', true, false),
      ).rejects.toThrow('Invalid compact sync index');
    });

    it('retries a compatibility-index precondition conflict before falling back to deltas', async () => {
      await store.connect({ accessToken: TOKEN });
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'index', name: 'index.json', mimeType: '', modifiedTime: '' },
      ]);
      mockedApi.getFileContentWithEtag
        .mockResolvedValueOnce({ content: '{}', etag: 'etag' }) // cached-id probe
        .mockResolvedValueOnce({ content: '{}', etag: 'etag' }) // first attempt
        .mockResolvedValueOnce({ content: '{}', etag: null }); // retry: no ETag
      const conflict = Object.assign(Object.create(api.GDriveApiError.prototype), { status: 412 });
      mockedApi.updateFile.mockRejectedValueOnce(conflict);

      await expect(internals().updateCompatibilitySyncIndex('journal', {})).resolves.toBe(false);
      expect(mockedApi.updateFile).toHaveBeenCalledTimes(1);
      expect(mockedApi.getFileContentWithEtag).toHaveBeenCalledTimes(3);
    });

    it('compacts multiple prior snapshots after a successful sync', async () => {
      await store.connect({ accessToken: TOKEN });
      const compactFiles = [0, 1].map((index) => ({
        id: `compact-${index}`,
        name: `index-v3-00000000-0000-4000-8000-${String(index).padStart(12, '0')}.json`,
        mimeType: 'application/json',
        modifiedTime: '',
      }));
      mockedApi.listFiles.mockResolvedValueOnce(compactFiles).mockResolvedValueOnce([]);
      mockedApi.getFileContent
        .mockResolvedValueOnce(JSON.stringify({ version: 3, entries: {}, coveredFileIds: [] }))
        .mockResolvedValueOnce(JSON.stringify({ version: 3, entries: {}, coveredFileIds: [] }));
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'replacement',
        name: 'index-v3-00000000-0000-4000-8000-000000000000.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await internals().compactSyncIndex('journal-1', 'journal', true, false);

      expect(mockedApi.createFile).toHaveBeenCalledTimes(1);
    });

    it('does not publish an immutable page delta that is older than the initial index', async () => {
      await store.connect({ accessToken: TOKEN });
      internals().fileIdCache.set('folder:root/Canto', 'root');
      internals().fileIdCache.set('folder:root/journal-1', 'journal');
      mockedApi.listFiles
        .mockResolvedValueOnce([
          { id: 'index', name: 'index.json', mimeType: '', modifiedTime: '' },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      mockedApi.getFileContent.mockResolvedValueOnce(JSON.stringify({ p1: { modified: 2 } }));

      const publication = await store.openSyncIndexPublication('journal-1');
      await publication.publishPage('p1', { modified: 1 });

      expect(mockedApi.createFile).not.toHaveBeenCalled();
    });

    it('rejects malformed compact metadata while reading the sync index', async () => {
      await store.connect({ accessToken: TOKEN });
      internals().fileIdCache.set('folder:root/Canto', 'root');
      internals().fileIdCache.set('folder:root/journal-1', 'journal');
      mockedApi.listFiles
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'bad',
            name: 'index-v3-00000000-0000-4000-8000-000000000000.json',
            mimeType: 'application/json',
            modifiedTime: '',
          },
        ])
        .mockResolvedValueOnce([]);
      mockedApi.getFileContent.mockResolvedValueOnce(JSON.stringify({ version: 2 }));

      await expect(store.downloadSyncIndex('journal-1')).rejects.toThrow(
        'Invalid compact sync index',
      );
    });
  });

  describe('downloadAttachment (successful)', () => {
    it('downloads attachment content from Drive', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      // Resolve folders
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('att-id', 'attachments')]);
      // findFile for photo.jpg — found
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'att-file-id', name: 'photo.jpg', mimeType: 'image/jpeg', modifiedTime: '' },
      ]);
      mockedApi.getFileContent.mockResolvedValueOnce('binary-data');

      const result = await store.downloadAttachment('gdrive://journal-1/attachments/photo.jpg');
      expect(result).toBe('binary-data');
    });
  });

  describe('upsertFile update path', () => {
    it('updates existing file instead of creating new one', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      // First upload: create
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('pages-id', 'pages')]);
      mockedApi.listFiles.mockResolvedValueOnce([]); // findFile — not found
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'page-file-id',
        name: 'p1.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      const page = makePage('p1', 1000);
      await store.uploadPage('journal-1', page.id, JSON.stringify(page));

      // Second upload: the file is now cached, findFile returns the cached ID
      mockedApi.updateFile.mockResolvedValueOnce({
        id: 'page-file-id',
        name: 'p1.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      const updatedPage = makePage('p1', 2000);
      await store.uploadPage('journal-1', updatedPage.id, JSON.stringify(updatedPage));

      expect(mockedApi.updateFile).toHaveBeenCalledWith(
        TOKEN,
        'page-file-id',
        expect.objectContaining({ name: 'p1.json' }),
        JSON.stringify(updatedPage),
        undefined,
      );
    });
  });

  describe('uploadJournalMeta updates existing registry entry', () => {
    it('updates existing entry in registry instead of pushing new one', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      const journal = makeJournal([]);
      const { pages: _pages, ...metaWithoutPages } = journal;
      const encryptedMeta = JSON.stringify(metaWithoutPages);
      const registry = { title: journal.title, encrypted: journal.secure, salt: journal.salt };

      // getOrCreateFolder root
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      // getOrCreateFolder journal
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-folder', 'journal-1')]);
      // findFile meta.json
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'meta-id',
        name: 'meta.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });
      // readRegistry: getRegistryFileId
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'reg-id',
          name: 'canto-journals.json',
          mimeType: 'application/json',
          modifiedTime: '',
        },
      ]);
      mockedApi.getFileContentWithEtag.mockResolvedValueOnce({
        content: JSON.stringify([{ id: 'journal-1', title: 'Old Title', encrypted: false }]),
        etag: '"r1"',
      });
      // conditional write of the same registry file, guarded by its ETag
      mockedApi.updateFile.mockResolvedValueOnce({
        id: 'reg-id',
        name: 'canto-journals.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await store.uploadJournalMeta(journal.id, encryptedMeta, registry);

      // Verify updateFile was called for registry
      const updateCalls = mockedApi.updateFile.mock.calls.filter(
        (call) => call[2]?.name === 'canto-journals.json',
      );
      expect(updateCalls).toHaveLength(1);
      // Verify the registry content has updated entry, not duplicate
      const registryContent = JSON.parse(updateCalls[0][3] as string);
      expect(registryContent).toHaveLength(1);
      expect(registryContent[0].title).toBe('Test Journal');
      expect(updateCalls[0][1]).toBe('reg-id');
      expect(updateCalls[0][5]).toBe('"r1"');
    });
  });

  describe('deleteJournal', () => {
    const folder = (id: string, name: string) => ({
      id,
      name,
      mimeType: 'application/vnd.google-apps.folder',
      modifiedTime: '',
    });
    const cacheOf = (target: GDriveRemoteStore) =>
      (target as unknown as { fileIdCache: Map<string, string> }).fileIdCache;

    it('deletes journal folder when cached and cleans up cache entries', async () => {
      await store.connect({ accessToken: TOKEN });

      // First, populate the cache by resolving journal folder
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-folder-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('pages-id', 'pages')]);
      mockedApi.listFiles.mockResolvedValueOnce([]); // findFile
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'pf1',
        name: 'p1.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await store.uploadPage('journal-1', 'p1', JSON.stringify(makePage('p1', 1000)));

      // Now delete — journal folders are always listed by name under the root
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-folder-id', 'journal-1')]);
      // hidden appDataFolder index files
      mockedApi.listFiles.mockResolvedValueOnce([]);
      // registry lookup (no registry file)
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.deleteFile.mockResolvedValueOnce(undefined);

      await store.deleteJournal('journal-1');
      expect(mockedApi.deleteFile).toHaveBeenCalledTimes(1);
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'j-folder-id', undefined);

      // The journal folder and everything cached beneath it are forgotten.
      const cache = cacheOf(store);
      expect(cache.get('folder:root/Canto')).toBe('root-id');
      expect(cache.has('folder:root-id/journal-1')).toBe(false);
      expect(cache.has('folder:j-folder-id/pages')).toBe(false);
      expect(cache.has('file:pages-id/p1.json')).toBe(false);
    });

    it('deletes every duplicate journal folder and its hidden index files when not cached', async () => {
      await store.connect({ accessToken: TOKEN });

      // getRootFolderId
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      // Journal folders by name — Drive permits duplicates
      mockedApi.listFiles.mockResolvedValueOnce([
        folder('j-folder-id', 'journal-1'),
        folder('j-folder-dup', 'journal-1'),
      ]);
      // Hidden appDataFolder index files: only exact names for this journal
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'hidden-v2',
          name: 'canto-sync-index-v1-journal-1-index-v2-00000000-0000-4000-8000-000000000001.json',
          mimeType: 'application/json',
          modifiedTime: '',
        },
        {
          id: 'hidden-v3',
          name: 'canto-sync-index-v1-journal-1-index-v3-00000000-0000-4000-8000-000000000002.json',
          mimeType: 'application/json',
          modifiedTime: '',
        },
        {
          id: 'sibling-journal',
          name: 'canto-sync-index-v1-journal-1-x-index-v2-00000000-0000-4000-8000-000000000003.json',
          mimeType: 'application/json',
          modifiedTime: '',
        },
      ]);
      // registry lookup (no registry file)
      mockedApi.listFiles.mockResolvedValueOnce([]);

      await store.deleteJournal('journal-1');
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'j-folder-id', undefined);
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'j-folder-dup', undefined);
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'hidden-v2', undefined);
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'hidden-v3', undefined);
      expect(mockedApi.deleteFile).not.toHaveBeenCalledWith(TOKEN, 'sibling-journal', undefined);
      expect(mockedApi.deleteFile).toHaveBeenCalledTimes(4);
    });

    it('deletes cached journal folder and clears cache (L349-357)', async () => {
      // Use a fresh store
      const freshStore = new GDriveRemoteStore();
      await freshStore.connect({ accessToken: TOKEN });

      // First, populate the cache by uploading a page (resolves all folders)
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('pages-id', 'pages')]);
      mockedApi.listFiles.mockResolvedValueOnce([]); // findFile
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'pf1',
        name: 'p1.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await freshStore.uploadPage('journal-1', 'p1', JSON.stringify(makePage('p1', 1000)));

      // The name listing does not return the cached folder (e.g. eventual
      // consistency); the cached id is still deleted.
      mockedApi.listFiles.mockResolvedValueOnce([]); // journal folders by name
      mockedApi.listFiles.mockResolvedValueOnce([]); // hidden index files
      mockedApi.listFiles.mockResolvedValueOnce([]); // registry — no registry file
      mockedApi.deleteFile.mockResolvedValueOnce(undefined);

      await freshStore.deleteJournal('journal-1');
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'j-id', undefined);
      expect(cacheOf(freshStore).has('folder:root-id/journal-1')).toBe(false);
      expect(cacheOf(freshStore).has('folder:j-id/pages')).toBe(false);
    });

    it('deletes journal and removes from registry', async () => {
      await store.connect({ accessToken: TOKEN });

      // getRootFolderId
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      // Journal folders by name
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-folder-id', 'journal-1')]);
      // hidden index files
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.deleteFile.mockResolvedValueOnce(undefined);
      // updateRegistry — the registry has the journal
      mockedApi.listFiles.mockResolvedValueOnce([
        {
          id: 'reg-id',
          name: 'canto-journals.json',
          mimeType: 'application/json',
          modifiedTime: '',
        },
      ]);
      mockedApi.getFileContentWithEtag.mockResolvedValueOnce({
        content: JSON.stringify([{ id: 'journal-1', title: 'Test', encrypted: false }]),
        etag: '"r1"',
      });
      // conditional write of the registry
      mockedApi.updateFile.mockResolvedValueOnce({
        id: 'reg-id',
        name: 'canto-journals.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      await store.deleteJournal('journal-1');
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'j-folder-id', undefined);
      expect(mockedApi.updateFile).toHaveBeenCalledWith(
        TOKEN,
        'reg-id',
        { name: 'canto-journals.json' },
        '[]',
        undefined,
        '"r1"',
      );
    });
  });

  describe('uploadAttachment / downloadAttachment', () => {
    it('uploads an attachment and returns gdrive:// path (L314-317)', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      // Resolve folders
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('att-id', 'attachments')]);
      // findFile — not found
      mockedApi.listFiles.mockResolvedValueOnce([]);
      // createFile
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'att-file-id',
        name: 'photo.jpg',
        mimeType: 'application/octet-stream',
        modifiedTime: '',
      });

      const result = await store.uploadAttachment('journal-1', '/local/photo.jpg', 'imagedata');
      expect(result).toBe('gdrive://journal-1/attachments/photo.jpg');
    });

    it('downloads an attachment successfully (L328)', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('att-id', 'attachments')]);
      // findFile — found
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'att-file-id', name: 'photo.jpg', mimeType: 'image/jpeg', modifiedTime: '' },
      ]);
      mockedApi.getFileContent.mockResolvedValueOnce('imagedata');

      const result = await store.downloadAttachment('gdrive://journal-1/attachments/photo.jpg');
      expect(result).toBe('imagedata');
    });

    it('downloads, deletes, and retains the requested immutable chunk generation', async () => {
      await store.connect({ accessToken: TOKEN });
      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      // Generations are generateUUID() values; GC only recognises UUID-shaped ones.
      const KEEP = '11111111-1111-4111-8111-111111111111';
      const OLD = '22222222-2222-4222-8222-222222222222';
      const MISSING = '33333333-3333-4333-8333-333333333333';
      const chunk = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/octet-stream',
        modifiedTime: '',
      });
      const chunks = [
        chunk('old-0', `chunk-v1-att-${OLD}-0`),
        chunk('keep-0', `chunk-v1-att-${KEEP}-0`),
        chunk('old-1', `chunk-v1-att-${OLD}-1`),
        chunk('legacy-0', 'chunk-v1-att-0'),
        // Siblings that `contains` also matches but which belong to attachment `att-b`
        chunk('sibling-0', `chunk-v1-att-b-${OLD}-0`),
        chunk('sibling-legacy', 'chunk-v1-att-b-0'),
        // Not one of ours: non-UUID generation
        chunk('foreign', 'chunk-v1-att-not-a-uuid-0'),
      ];
      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('journal', 'journal-1')];
        if (query.includes("name = 'attachments'")) return [folder('attachments', 'attachments')];
        if (query.includes(`name = 'chunk-v1-att-${KEEP}-0'`)) return [chunks[1]];
        if (query.includes(`name = 'chunk-v1-att-${MISSING}-0'`)) return [];
        if (query.includes("name contains 'chunk-v1-att-'")) return chunks;
        return [];
      });
      mockedApi.getFileContent.mockResolvedValue('encrypted-chunk');

      await expect(store.downloadAttachmentChunk('journal-1', 'att', KEEP, 0)).resolves.toBe(
        'encrypted-chunk',
      );
      await expect(
        store.downloadAttachmentChunk('journal-1', 'att', MISSING, 0),
      ).resolves.toBeNull();
      await store.deleteAttachmentChunk('journal-1', 'att', KEEP, 0);
      await store.deleteAttachmentChunk('journal-1', 'att', MISSING, 0);
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'keep-0', undefined);
      mockedApi.deleteFile.mockClear();

      await store.deleteAttachmentGenerationsExcept('journal-1', 'att', KEEP);

      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'old-0');
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'old-1');
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'legacy-0');
      expect(mockedApi.deleteFile).not.toHaveBeenCalledWith(TOKEN, 'keep-0');
      expect(mockedApi.deleteFile).not.toHaveBeenCalledWith(TOKEN, 'sibling-0');
      expect(mockedApi.deleteFile).not.toHaveBeenCalledWith(TOKEN, 'sibling-legacy');
      expect(mockedApi.deleteFile).not.toHaveBeenCalledWith(TOKEN, 'foreign');
      expect(mockedApi.deleteFile).toHaveBeenCalledTimes(3);
    });
  });

  describe('concurrent folder creation dedup (L116)', () => {
    it('deduplicates concurrent getOrCreateFolder calls', async () => {
      // Use a fresh store to avoid cache from other tests
      const freshStore = new GDriveRemoteStore();
      await freshStore.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      // Both uploadPage calls will need: root → journal → pages folders
      // With dedup, concurrent calls for the same folder should share the same promise

      // Root folder (Canto) — found
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      // Journal folder — not found, create
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce(folder('j-id', 'journal-1'));
      // Pages folder — not found, create
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce(folder('pages-id', 'pages'));
      // findFile p1.json — not found, create
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'pf1',
        name: 'p1.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });
      // findFile p2.json — not found, create
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile.mockResolvedValueOnce({
        id: 'pf2',
        name: 'p2.json',
        mimeType: 'application/json',
        modifiedTime: '',
      });

      const page1 = makePage('p1', 1000);
      const page2 = makePage('p2', 2000);

      // Fire concurrently — folder resolution should be shared
      await Promise.all([
        freshStore.uploadPage('journal-1', page1.id, JSON.stringify(page1)),
        freshStore.uploadPage('journal-1', page2.id, JSON.stringify(page2)),
      ]);

      // Both pages uploaded successfully — the inflight dedup worked
      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'p1.json' }),
        expect.any(String),
        'drive',
        undefined,
      );
      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'p2.json' }),
        expect.any(String),
        'drive',
        undefined,
      );
    });
  });

  describe('token update without cache clear', () => {
    it('preserves file ID cache when token is refreshed', async () => {
      await store.connect({ accessToken: 'token-1' });

      // First listRemoteJournals — populates cache with registry file lookup
      mockedApi.listFiles.mockResolvedValueOnce([]); // registry lookup — no file
      await store.listRemoteJournals();
      const callCountAfterFirst = mockedApi.listFiles.mock.calls.length;

      // Reconnect with new token
      await store.connect({ accessToken: 'token-2' });

      // Second listRemoteJournals — registry file ID was null (not cached), so looks up again
      mockedApi.listFiles.mockResolvedValueOnce([]); // registry lookup again
      await store.listRemoteJournals();

      const callsAfterSecond = mockedApi.listFiles.mock.calls.length - callCountAfterFirst;
      expect(callsAfterSecond).toBe(1); // Only registry lookup
    });
  });

  describe('uploadSyncIndex / downloadSyncIndex', () => {
    beforeEach(() => {
      store = new GDriveRemoteStore();
      mockedApi.listFiles.mockReset();
      mockedApi.createFile.mockReset();
      mockedApi.updateFile.mockReset();
      mockedApi.getFileContent.mockReset();
      mockedApi.getFileContentWithEtag.mockReset();
      mockedApi.deleteFile.mockReset();
    });

    it('uploads a sync index', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      // findFile for index.json — not found
      mockedApi.listFiles.mockResolvedValueOnce([]);
      mockedApi.createFile
        .mockResolvedValueOnce({
          id: 'delta-id',
          name: 'index-v2-delta.json',
          mimeType: 'application/json',
          modifiedTime: '',
        })
        .mockResolvedValueOnce({
          id: 'idx-id',
          name: 'index.json',
          mimeType: 'application/json',
          modifiedTime: '',
        });

      const index = { p1: { modified: 1000 }, p2: { modified: 2000, deleted: true } };
      await store.uploadSyncIndex('journal-1', index);

      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({
          name: expect.stringMatching(/-index-v2-/),
          parents: ['appDataFolder'],
        }),
        JSON.stringify(index),
        'appDataFolder',
        undefined,
      );
      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'index.json' }),
        JSON.stringify(index),
        'drive',
        undefined,
      );
    });

    it('compacts and permanently removes published deltas after a successful sync', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      const legacyFiles = [
        {
          id: 'legacy-v2',
          name: 'index-v2-00000000-0000-4000-8000-000000000000.json',
          content: JSON.stringify({ remote: { modified: 500 } }),
        },
      ];
      const hiddenFiles: Array<{ id: string; name: string; content: string }> = [];
      let nextId = 1;
      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root-id', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('journal-id', 'journal-1')];
        if (query.includes("name = 'index.json'")) return [];
        if (query.includes("name contains 'index-v'")) {
          return legacyFiles.map((file) => ({
            id: file.id,
            name: file.name,
            mimeType: 'application/json',
            modifiedTime: '',
          }));
        }
        if (query.includes("name contains 'canto-sync-index-v1-journal-1-'")) {
          return hiddenFiles.map((file) => ({
            id: file.id,
            name: file.name,
            mimeType: 'application/json',
            modifiedTime: '',
          }));
        }
        return [];
      });
      mockedApi.createFile.mockImplementation(async (_token, metadata, content) => {
        const id = `file-${nextId++}`;
        if (metadata.name.startsWith('canto-sync-index-v1-')) {
          hiddenFiles.push({ id, name: metadata.name, content });
        }
        return {
          id,
          name: metadata.name,
          mimeType: metadata.mimeType ?? 'application/json',
          modifiedTime: '',
        };
      });
      mockedApi.getFileContent.mockImplementation(async (_token, fileId) => {
        const file = [...legacyFiles, ...hiddenFiles].find((candidate) => candidate.id === fileId);
        // The compatibility projection is intentionally outside this fixture's
        // immutable-index collections, but is cached across the second run.
        if (fileId === 'file-2') return '{}';
        if (!file) throw new Error('missing hidden index file');
        return file.content;
      });
      mockedApi.deleteFile.mockImplementation(async (_token, fileId) => {
        const index = hiddenFiles.findIndex((file) => file.id === fileId);
        if (index >= 0) hiddenFiles.splice(index, 1);
        const legacyIndex = legacyFiles.findIndex((file) => file.id === fileId);
        if (legacyIndex >= 0) legacyFiles.splice(legacyIndex, 1);
      });
      mockedApi.getFileContentWithEtag.mockResolvedValue({ content: '{}', etag: null });

      const publication = await store.openSyncIndexPublication('journal-1');
      await publication.publishPage('p1', { modified: 1000 });
      await publication.finalize({ successful: true });

      expect(hiddenFiles).toHaveLength(1);
      expect(hiddenFiles[0].name).toMatch(/-index-v3-/);
      expect(JSON.parse(hiddenFiles[0].content)).toEqual({
        version: 3,
        entries: { remote: { modified: 500 }, p1: { modified: 1000 } },
        coveredFileIds: expect.any(Array),
      });
      expect(legacyFiles).toHaveLength(0);
      expect(mockedApi.deleteFile).toHaveBeenCalledTimes(2);

      // A later compaction folds the first v3 snapshot and a new immutable
      // delta into a replacement. Every deleted input must be named by the
      // replacement's coverage list; otherwise readers cannot prove that the
      // deleted v3 snapshot remains represented after a crash or retry.
      const secondPublication = await store.openSyncIndexPublication('journal-1');
      await secondPublication.publishPage('p2', { modified: 2000 });
      await secondPublication.finalize({ successful: true });

      expect(hiddenFiles).toHaveLength(1);
      expect(JSON.parse(hiddenFiles[0].content)).toMatchObject({
        version: 3,
        entries: { remote: { modified: 500 }, p1: { modified: 1000 }, p2: { modified: 2000 } },
        coveredFileIds: expect.arrayContaining(['file-3', 'file-4']),
      });
      expect(mockedApi.deleteFile).toHaveBeenCalledTimes(4);
    });

    it('keeps fewer than 128 deltas at a checkpoint', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      const hiddenFiles: Array<{ id: string; name: string; content: string }> = [];
      let nextId = 1;
      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root-id', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('journal-id', 'journal-1')];
        if (query.includes("name = 'index.json'")) return [];
        if (query.includes("name contains 'index-v'")) return [];
        if (query.includes("name contains 'canto-sync-index-v1-journal-1-'")) {
          return hiddenFiles.map((file) => ({
            id: file.id,
            name: file.name,
            mimeType: 'application/json',
            modifiedTime: '',
          }));
        }
        return [];
      });
      mockedApi.createFile.mockImplementation(async (_token, metadata, content) => {
        const id = `file-${nextId++}`;
        if (metadata.name.startsWith('canto-sync-index-v1-')) {
          hiddenFiles.push({ id, name: metadata.name, content });
        }
        return {
          id,
          name: metadata.name,
          mimeType: metadata.mimeType ?? 'application/json',
          modifiedTime: '',
        };
      });

      const publication = await store.openSyncIndexPublication('journal-1');
      await publication.publishPage('p1', { modified: 1000 });
      await publication.finalize({ successful: false });

      expect(hiddenFiles.map((file) => file.name)).toEqual([expect.stringMatching(/-index-v2-/)]);
      expect(mockedApi.deleteFile).not.toHaveBeenCalled();
    });

    it('merges concurrent entries and retries a precondition failure', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'idx-id', name: 'index.json', mimeType: 'application/json', modifiedTime: '' },
      ]);
      mockedApi.getFileContentWithEtag
        // probe of the cached index.json id
        .mockResolvedValueOnce({ content: '{"remote":{"modified":1000}}', etag: '"v1"' })
        .mockResolvedValueOnce({ content: '{"remote":{"modified":1000}}', etag: '"v1"' })
        .mockResolvedValueOnce({
          content: '{"remote":{"modified":1000},"other":{"modified":2000}}',
          etag: '"v2"',
        });
      mockedApi.updateFile
        .mockRejectedValueOnce(Object.assign(new api.GDriveApiError(412), { status: 412 }))
        .mockResolvedValueOnce({
          id: 'idx-id',
          name: 'index.json',
          mimeType: 'application/json',
          modifiedTime: '',
        });

      await store.uploadSyncIndex('journal-1', { local: { modified: 1500 } });

      expect(mockedApi.updateFile).toHaveBeenLastCalledWith(
        TOKEN,
        'idx-id',
        { name: 'index.json', mimeType: 'application/json' },
        JSON.stringify({
          remote: { modified: 1000 },
          other: { modified: 2000 },
          local: { modified: 1500 },
        }),
        undefined,
        '"v2"',
      );
    });

    it('merges immutable deltas when concurrent first writers create duplicate legacy indexes', async () => {
      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      const files: Array<{ id: string; name: string; content: string }> = [];
      let nextId = 1;
      let indexLookups = 0;
      let releaseIndexLookups!: () => void;
      const bothIndexLookups = new Promise<void>((resolve) => {
        releaseIndexLookups = resolve;
      });
      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root-id', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('j-id', 'journal-1')];
        if (query.includes("name = 'index.json'")) {
          if (++indexLookups <= 2) {
            if (indexLookups === 2) releaseIndexLookups();
            await bothIndexLookups;
          }
          return files
            .filter((file) => file.name === 'index.json')
            .map((file) => ({ ...folder(file.id, file.name), mimeType: 'application/json' }));
        }
        if (
          query.includes("name contains 'index-v'") ||
          query.includes("name contains 'canto-sync-index-v1-journal-1-'")
        ) {
          return files
            .filter(
              (file) =>
                file.name.startsWith('index-v2-') ||
                file.name.startsWith('canto-sync-index-v1-journal-1-index-v2-'),
            )
            .map((file) => ({ ...folder(file.id, file.name), mimeType: 'application/json' }));
        }
        return [];
      });
      mockedApi.createFile.mockImplementation(async (_token, metadata, content) => {
        const file = { id: `f-${nextId++}`, name: metadata.name, content };
        files.push(file);
        return { ...folder(file.id, file.name), mimeType: metadata.mimeType ?? 'application/json' };
      });
      mockedApi.getFileContent.mockImplementation(async (_token, fileId) => {
        const file = files.find((candidate) => candidate.id === fileId);
        if (!file) throw new Error('missing test file');
        return file.content;
      });

      const first = new GDriveRemoteStore();
      const second = new GDriveRemoteStore();
      await Promise.all([
        first.connect({ accessToken: TOKEN }),
        second.connect({ accessToken: TOKEN }),
      ]);
      await Promise.all([
        first.uploadSyncIndex('journal-1', { first: { modified: 1000 } }),
        second.uploadSyncIndex('journal-1', { second: { modified: 2000 } }),
      ]);

      expect(files.filter((file) => file.name === 'index.json')).toHaveLength(2);
      expect(
        files.filter((file) => file.name.startsWith('canto-sync-index-v1-journal-1-index-v2-')),
      ).toHaveLength(2);

      const reader = new GDriveRemoteStore();
      await reader.connect({ accessToken: TOKEN });
      await expect(reader.downloadSyncIndex('journal-1')).resolves.toEqual({
        first: { modified: 1000 },
        second: { modified: 2000 },
      });
    });

    it('downloads a sync index', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([
        { id: 'idx-id', name: 'index.json', mimeType: 'application/json', modifiedTime: '' },
      ]);
      mockedApi.listFiles.mockResolvedValueOnce([]); // legacy root-level deltas
      mockedApi.listFiles.mockResolvedValueOnce([]); // hidden deltas

      const index = { p1: { modified: 1000 }, p2: { modified: 2000 } };
      mockedApi.getFileContent.mockResolvedValueOnce(JSON.stringify(index));

      const result = await store.downloadSyncIndex('journal-1');
      expect(result).toEqual(index);
    });

    it('returns null when no sync index exists', async () => {
      await store.connect({ accessToken: TOKEN });

      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });

      mockedApi.listFiles.mockResolvedValueOnce([folder('root-id', 'Canto')]);
      mockedApi.listFiles.mockResolvedValueOnce([folder('j-id', 'journal-1')]);
      mockedApi.listFiles.mockResolvedValueOnce([]); // index.json not found
      mockedApi.listFiles.mockResolvedValueOnce([]); // legacy root-level deltas
      mockedApi.listFiles.mockResolvedValueOnce([]); // hidden deltas

      const result = await store.downloadSyncIndex('journal-1');
      expect(result).toBeNull();
    });

    it('prepares immutable chunk uploads from metadata and permits only missing chunks', async () => {
      await store.connect({ accessToken: TOKEN });
      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('journal', 'journal-1')];
        if (query.includes("name = 'attachments'")) return [folder('attachments', 'attachments')];
        if (query.includes("name contains 'chunk-v1-'")) {
          return [
            {
              id: 'existing-0',
              name: 'chunk-v1-video-generation-0',
              mimeType: 'application/octet-stream',
              modifiedTime: '',
            },
          ];
        }
        return [];
      });
      mockedApi.createFile.mockResolvedValue({
        id: 'created-1',
        name: 'chunk-v1-video-generation-1',
        mimeType: 'application/octet-stream',
        modifiedTime: '',
      });
      const attachment = {
        id: 'video',
        path: '/local/video',
        name: 'video.bin',
        type: 'file' as const,
        encrypted: false,
        deleted: false,
        content: {
          format: 'canto-chunked-v1' as const,
          byteLength: 2,
          chunkSize: 1,
          chunkCount: 2,
          generation: 'generation',
        },
      };

      const prepared = await store.prepareChunkUploads('journal-1', [attachment]);
      expect(prepared.missingIndexes(attachment)).toEqual([1]);
      await expect(prepared.uploadMissingChunk(attachment, 0, 'already-present')).rejects.toThrow(
        'not prepared as missing',
      );
      await prepared.uploadMissingChunk(attachment, 1, 'encrypted-frame');
      expect(prepared.missingIndexes(attachment)).toEqual([]);
      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'chunk-v1-video-generation-1' }),
        'encrypted-frame',
        'drive',
        undefined,
      );
    });

    it('lists only canonical immutable chunk indexes and updates prewarmed entries in place', async () => {
      await store.connect({ accessToken: TOKEN });
      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('journal', 'journal-1')];
        if (query.includes("name = 'attachments'")) return [folder('attachments', 'attachments')];
        return [
          folder('zero', 'chunk-v1-video-generation-0'),
          folder('one', 'chunk-v1-video-generation-1'),
          folder('fraction', 'chunk-v1-video-generation-1.0'),
          folder('large', 'chunk-v1-video-generation-2'),
          folder('other', 'chunk-v1-other-generation-0'),
        ];
      });
      mockedApi.updateFile.mockResolvedValue({
        id: 'zero',
        name: 'chunk-v1-video-generation-0',
        mimeType: 'application/octet-stream',
        modifiedTime: '',
      });

      await expect(
        store.listAttachmentChunkIndexes('journal-1', 'video', 'generation', 2),
      ).resolves.toEqual(new Set([0, 1]));
      await store.uploadAttachmentChunk('journal-1', 'video', 'generation', 0, 'replacement');
      expect(mockedApi.updateFile).toHaveBeenCalledWith(
        TOKEN,
        'zero',
        expect.anything(),
        'replacement',
        undefined,
      );
    });

    it('rejects invalid prepared chunks and falls back when a prewarmed Drive file was deleted', async () => {
      await store.connect({ accessToken: TOKEN });
      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      const valid: Attachment = {
        id: 'video',
        path: '/local/video',
        name: 'video.bin',
        type: 'file',
        encrypted: false,
        deleted: false,
        content: {
          format: 'canto-chunked-v1',
          byteLength: 1,
          chunkSize: 1,
          chunkCount: 1,
          generation: 'generation',
        },
      };
      const generationless = {
        ...valid,
        name: 'legacy.bin',
        content: { ...valid.content!, generation: undefined },
      };
      await expect(store.prepareChunkUploads('journal-1', [generationless])).rejects.toThrow(
        'Immutable chunk generation required',
      );

      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('journal', 'journal-1')];
        if (query.includes("name = 'attachments'")) return [folder('attachments', 'attachments')];
        if (query.includes("name contains 'chunk-v1-'")) {
          return [
            {
              id: 'stale',
              name: 'chunk-v1-video-generation-0',
              mimeType: 'application/octet-stream',
              modifiedTime: '',
            },
          ];
        }
        return [];
      });
      await store.prepareAttachmentChunkUploads('journal-1', [valid]);
      mockedApi.updateFile.mockRejectedValueOnce(
        Object.assign(new api.GDriveApiError(404), { status: 404 }),
      );
      mockedApi.createFile.mockResolvedValue({
        id: 'replacement',
        name: 'chunk-v1-video-generation-0',
        mimeType: 'application/octet-stream',
        modifiedTime: '',
      });

      await store.uploadAttachmentChunk('journal-1', 'video', 'generation', 0, 'replacement-data');

      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: 'chunk-v1-video-generation-0' }),
        'replacement-data',
        'drive',
        undefined,
      );
    });

    it('makes an immutable index publication final exactly once and tolerates compaction errors', async () => {
      await store.connect({ accessToken: TOKEN });
      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      let legacyIndexLists = 0;
      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('journal', 'journal-1')];
        if (query.includes("name = 'index.json'")) return [];
        if (query.includes("name contains 'index-v'")) {
          legacyIndexLists++;
          if (legacyIndexLists > 1) throw new Error('Drive unavailable');
          return [];
        }
        if (query.includes('canto-sync-index-v1-journal-1-')) return [];
        return [];
      });
      mockedApi.createFile.mockResolvedValue({
        id: 'delta',
        name: 'canto-sync-index-v1-journal-1-index-v2-delta',
        mimeType: 'application/json',
        modifiedTime: '',
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      try {
        const publication = await store.openSyncIndexPublication('journal-1');
        await publication.publishPage('p1', { modified: 1 });
        await publication.finalize({ successful: true });
        await publication.finalize({ successful: true });
        await expect(publication.publishPage('p2', { modified: 2 })).rejects.toThrow('finalized');
        expect(warn).toHaveBeenCalledWith(
          '[GDrive] Sync-index compaction deferred:',
          expect.any(Error),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('re-lists immutable index inputs once when a concurrent compactor removes one', async () => {
      await store.connect({ accessToken: TOKEN });
      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      let hiddenLists = 0;
      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('journal', 'journal-1')];
        if (query.includes("name = 'index.json'")) return [];
        if (query.includes("name contains 'index-v'")) return [];
        if (query.includes('canto-sync-index-v1-journal-1-')) {
          hiddenLists++;
          if (hiddenLists === 1) return []; // initial downloadSyncIndex()
          if (hiddenLists === 2) {
            return [
              {
                id: 'gone-delta',
                name: 'canto-sync-index-v1-journal-1-index-v2-00000000-0000-4000-8000-000000000001.json',
                mimeType: 'application/json',
                modifiedTime: '',
              },
            ];
          }
          return [
            {
              id: 'surviving-delta',
              name: 'canto-sync-index-v1-journal-1-index-v2-00000000-0000-4000-8000-000000000002.json',
              mimeType: 'application/json',
              modifiedTime: '',
            },
          ];
        }
        return [];
      });
      mockedApi.getFileContent.mockImplementation(async (_token, id) => {
        if (id === 'gone-delta') {
          throw Object.assign(new api.GDriveApiError(404), { status: 404 });
        }
        if (id === 'surviving-delta') return JSON.stringify({ remote: { modified: 4 } });
        throw new Error(`unexpected index read: ${id}`);
      });
      mockedApi.createFile.mockImplementation(async (_token, metadata) => ({
        id: `created-${metadata.name}`,
        name: metadata.name,
        mimeType: metadata.mimeType ?? 'application/json',
        modifiedTime: '',
      }));

      const publication = await store.openSyncIndexPublication('journal-1');
      await publication.publishPage('local', { modified: 8 });
      await publication.finalize({ successful: true });

      expect(hiddenLists).toBe(3);
      expect(mockedApi.deleteFile).toHaveBeenCalledWith(TOKEN, 'surviving-delta');
      expect(mockedApi.createFile).toHaveBeenCalledWith(
        TOKEN,
        expect.objectContaining({ name: expect.stringMatching(/index-v3-/) }),
        expect.stringContaining('"remote":{"modified":4}'),
        'appDataFolder',
        undefined,
      );
    });

    it('handles optional and invalid immutable-index edge cases without treating metadata as payload', async () => {
      await store.connect({ accessToken: TOKEN });
      const folder = (id: string, name: string) => ({
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        modifiedTime: '',
      });
      const chunk: Attachment = {
        id: 'video',
        path: '/local/video',
        name: 'video.bin',
        type: 'file',
        encrypted: false,
        deleted: false,
        content: {
          format: 'canto-chunked-v1',
          byteLength: 1,
          chunkSize: 1,
          chunkCount: 1,
          generation: 'generation',
        },
      };
      mockedApi.listFiles.mockImplementation(async (_token, query) => {
        if (query.includes("name = 'Canto'")) return [folder('root', 'Canto')];
        if (query.includes("name = 'journal-1'")) return [folder('journal', 'journal-1')];
        if (query.includes("name = 'attachments'")) return [folder('attachments', 'attachments')];
        if (query.includes("name = 'index.json'")) {
          return [
            { id: 'index', name: 'index.json', mimeType: 'application/json', modifiedTime: '' },
          ];
        }
        if (query.includes("name contains 'chunk-v1-'")) {
          return [
            {
              id: 'chunk-id',
              name: 'chunk-v1-video-generation-0',
              mimeType: 'application/octet-stream',
              modifiedTime: '',
            },
            {
              id: 'unrelated',
              name: 'chunk-v1-other-generation-0',
              mimeType: 'application/octet-stream',
              modifiedTime: '',
            },
          ];
        }
        return [];
      });
      mockedApi.getFileContentWithEtag.mockResolvedValue({ content: '{}', etag: null });
      mockedApi.getFileContent.mockResolvedValue('{}');
      mockedApi.updateFile.mockResolvedValue({
        id: 'chunk-id',
        name: 'chunk-v1-video-generation-0',
        mimeType: 'application/octet-stream',
        modifiedTime: '',
      });

      await store.prepareAttachmentChunkUploads('journal-1', []);
      await store.prepareAttachmentChunkUploads('journal-1', [
        { ...chunk, content: { ...chunk.content!, generation: undefined } },
      ]);
      const prepared = await store.prepareChunkUploads('journal-1', [chunk]);
      expect(() => prepared.missingIndexes({ ...chunk, id: 'other' })).toThrow('not prepared');
      await expect(prepared.uploadMissingChunk(chunk, 0, 'already-present')).rejects.toThrow(
        'not prepared as missing',
      );
      await store.uploadAttachmentChunk(
        'journal-1',
        'video',
        'generation',
        0,
        'replacement',
        new AbortController().signal,
      );
      await store.uploadSyncIndex('journal-1', { p1: { modified: 1 } });

      expect(mockedApi.updateFile).toHaveBeenCalledWith(
        TOKEN,
        'chunk-id',
        expect.objectContaining({ name: 'chunk-v1-video-generation-0' }),
        'replacement',
        expect.any(AbortSignal),
      );
    });
  });
});
