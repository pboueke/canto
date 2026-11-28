/**
 * Encryption-focused sync tests.
 *
 * Unlike other sync tests that mock aesGcmEncrypt/Decrypt as passthrough,
 * these tests use a deterministic but REAL transformation to verify that:
 *   - Data on GDrive is actually encrypted (not plain JSON)
 *   - Decryption with the correct key recovers original data
 *   - Wrong key fails decryption
 *   - The sync index is stored unencrypted
 *   - Attachments are encrypted
 *   - Non-secure journals (salt-only key) are still encrypted
 */
import type { Page } from 'canto-data';
import { SyncEngine, SyncPasswordChangedElsewhereError } from '../sync/engine';
import { GDriveRemoteStore } from '../sync/gdrive/store';
import * as api from '../sync/gdrive/api';
import { InMemoryDrive } from './helpers/in-memory-drive';
import {
  makePage,
  makeAttachment,
  makeJournal,
  createMockLocalStore,
} from './helpers/sync-test-helpers';

jest.mock('../sync/gdrive/api');

// Use the shared key-aware mock so wrong-key decryption fails (matches real AES-GCM behavior).
jest.mock('../encryption/utils', () => ({
  ...jest.requireActual('../encryption/utils'),
  ...require('./helpers/key-aware-crypto').keyAwareCryptoMock(),
}));
import { keyTag } from './helpers/key-aware-crypto';

const mockedApi = api as jest.Mocked<typeof api>;

const SYNC_KEY = new Uint8Array(32).fill(1);
const WRONG_KEY = new Uint8Array(32).fill(99);

describe('GDrive sync encryption', () => {
  const drive = new InMemoryDrive(mockedApi);
  let store: GDriveRemoteStore;

  beforeEach(async () => {
    drive.setup();
    store = new GDriveRemoteStore();
    await store.connect({ accessToken: 'test-token' });
  });

  it('pages uploaded to GDrive are encrypted (not plain JSON)', async () => {
    const page = makePage('p1', 1000, false, [], 'My secret diary entry');
    const journal = makeJournal([page]);
    const local = createMockLocalStore(journal);

    const engine = new SyncEngine(local, store);
    await engine.sync('j1', SYNC_KEY);

    // Find the page file in the drive
    const files = drive.dump().filter((f) => f.name === 'p1.json');
    expect(files).toHaveLength(1);

    const storedContent = files[0].content;
    // Stored content should NOT be parseable as JSON (it's encrypted)
    expect(() => JSON.parse(storedContent)).toThrow();
    // It should start with our encrypt prefix
    expect(storedContent).toMatch(/^ENC:01010101:/);
    // The plaintext should NOT appear in the stored content
    expect(storedContent).not.toContain('My secret diary entry');
  });

  it('journal metadata uploaded to GDrive is encrypted', async () => {
    const journal = makeJournal([], false, undefined, { title: 'Secret Journal' });
    const local = createMockLocalStore(journal);

    const engine = new SyncEngine(local, store);
    await engine.sync('j1', SYNC_KEY);

    // meta.json should be encrypted
    const metaFiles = drive.dump().filter((f) => f.name === 'meta.json');
    expect(metaFiles).toHaveLength(1);
    expect(metaFiles[0].content).toMatch(/^ENC:01010101:/);
    expect(metaFiles[0].content).not.toContain('Secret Journal');
  });

  it('sync index is stored unencrypted (plain JSON)', async () => {
    const page = makePage('p1', 1000);
    const journal = makeJournal([page]);
    const local = createMockLocalStore(journal);

    const engine = new SyncEngine(local, store);
    await engine.sync('j1', SYNC_KEY);

    // index.json should be plain JSON, not encrypted
    const indexFiles = drive.dump().filter((f) => f.name === 'index.json');
    expect(indexFiles).toHaveLength(1);
    const index = JSON.parse(indexFiles[0].content);
    expect(index).toHaveProperty('p1');
    expect(index.p1.modified).toBe(1000);
  });

  it('sync index contains correct timestamps and deleted flags', async () => {
    const p1 = makePage('p1', 1000);
    const p2 = makePage('p2', 2000);
    const p3 = makePage('p3', 3000, true); // deleted
    const journal = makeJournal([p1, p2, p3]);
    const local = createMockLocalStore(journal);

    const engine = new SyncEngine(local, store);
    await engine.sync('j1', SYNC_KEY);

    const indexFiles = drive.dump().filter((f) => f.name === 'index.json');
    const index = JSON.parse(indexFiles[0].content);
    expect(index.p1).toEqual({ modified: 1000 });
    expect(index.p2).toEqual({ modified: 2000 });
    expect(index.p3).toEqual({ modified: 3000, deleted: true });
  });

  it('registry stays unencrypted with journal title and salt', async () => {
    const journal = makeJournal([], true, 'c2VjcmV0c2FsdA==', { title: 'My Diary' });
    const local = createMockLocalStore(journal);

    const engine = new SyncEngine(local, store);
    await engine.sync('j1', SYNC_KEY);

    const registryFiles = drive.dump().filter((f) => f.name === 'canto-journals.json');
    expect(registryFiles).toHaveLength(1);
    const registry = JSON.parse(registryFiles[0].content);
    expect(registry).toHaveLength(1);
    expect(registry[0].title).toBe('My Diary');
    expect(registry[0].salt).toBe('c2VjcmV0c2FsdA==');
    expect(registry[0].encrypted).toBe(true);
  });

  it('encrypted round-trip: upload then download recovers original data', async () => {
    const page = makePage('p1', 1000, false, [], 'Round-trip content 🎉');
    const journal = makeJournal([page]);
    const localA = createMockLocalStore(journal);

    // Device A syncs up
    const engineA = new SyncEngine(localA, store);
    await engineA.sync('j1', SYNC_KEY);

    // Device B syncs down
    const store2 = new GDriveRemoteStore();
    await store2.connect({ accessToken: 'test-token' });
    const localB = createMockLocalStore(makeJournal([]));
    const engineB = new SyncEngine(localB, store2);
    const result = await engineB.sync('j1', SYNC_KEY);

    expect(result.downloaded).toContain('p1');
    // Verify local.savePage was called with the decrypted page
    expect(localB.savePage).toHaveBeenCalledWith(
      'j1',
      expect.objectContaining({
        id: 'p1',
        text: 'Round-trip content 🎉',
        modified: 1000,
      }),
      undefined, // non-secure: device-only local layer (M11)
      true,
    );
  });

  it('wrong key fails to decrypt remote pages (gracefully skipped)', async () => {
    const page = makePage('p1', 1000, false, [], 'Secret');
    const journal = makeJournal([page]);
    const local = createMockLocalStore(journal);

    // Upload with correct key
    const engine = new SyncEngine(local, store);
    await engine.sync('j1', SYNC_KEY);

    // Try to download with wrong key
    const store2 = new GDriveRemoteStore();
    await store2.connect({ accessToken: 'test-token' });
    const localWrong = createMockLocalStore(makeJournal([]));
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation();

    const engineWrong = new SyncEngine(localWrong, store2);
    // Page download fails (wrong key can't decrypt) and is surfaced (H14)
    await expect(engineWrong.sync('j1', WRONG_KEY)).rejects.toMatchObject({
      name: 'SyncIncompleteError',
    });
    expect(localWrong.savePage).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to download page p1'),
      expect.any(String),
    );
    consoleSpy.mockRestore();
  });

  it('non-secure journal still gets encrypted on GDrive', async () => {
    const page = makePage('p1', 1000, false, [], 'Not password-protected but still encrypted');
    const journal = makeJournal([page], false); // secure=false
    const local = createMockLocalStore(journal);

    const engine = new SyncEngine(local, store);
    await engine.sync('j1', SYNC_KEY);

    // Page should still be encrypted on GDrive
    const pageFiles = drive.dump().filter((f) => f.name === 'p1.json');
    expect(pageFiles[0].content).toMatch(/^ENC:01010101:/);
    expect(pageFiles[0].content).not.toContain('Not password-protected');
  });

  it('attachments are encrypted before upload', async () => {
    const att = makeAttachment('img1', '/local/files/img1.png');
    const page = makePage('p1', 1000, false, [att]);
    const journal = makeJournal([page]);
    const local = createMockLocalStore(journal);

    const engine = new SyncEngine(local, store);
    await engine.sync('j1', SYNC_KEY);

    // Find the attachment file in the drive
    const attFiles = drive.dump().filter((f) => f.name === 'img1.png');
    expect(attFiles).toHaveLength(1);
    // Attachment data should be encrypted
    expect(attFiles[0].content).toMatch(/^ENC:01010101:/);
    expect(attFiles[0].content).not.toBe('base64imagedata');
  });

  it('attachments are decrypted after download', async () => {
    const att = makeAttachment('img1', '/local/files/img1.png');
    const page = makePage('p1', 1000, false, [att]);
    const journal = makeJournal([page]);
    const localA = createMockLocalStore(journal);

    // Upload
    const engineA = new SyncEngine(localA, store);
    await engineA.sync('j1', SYNC_KEY);

    // Download on device B
    const store2 = new GDriveRemoteStore();
    await store2.connect({ accessToken: 'test-token' });
    const localB = createMockLocalStore(makeJournal([]));
    const engineB = new SyncEngine(localB, store2);
    await engineB.sync('j1', SYNC_KEY);

    // saveAttachment should have been called with the DECRYPTED data
    expect(localB.saveAttachment).toHaveBeenCalledWith(
      'j1',
      'p1',
      expect.objectContaining({ id: 'img1' }),
      'base64imagedata', // original unencrypted data
    );
  });

  it('engine only downloads pages that differ from sync index (no unnecessary fetches)', async () => {
    const p1 = makePage('p1', 1000);
    const p2 = makePage('p2', 2000);
    const journal = makeJournal([p1, p2]);
    const local = createMockLocalStore(journal);

    // First sync: uploads both pages
    const engine1 = new SyncEngine(local, store);
    await engine1.sync('j1', SYNC_KEY);

    // Second sync: nothing changed, should not call downloadPage at all
    const store2 = new GDriveRemoteStore();
    await store2.connect({ accessToken: 'test-token' });
    const downloadPageSpy = jest.spyOn(store2, 'downloadPage');

    const engine2 = new SyncEngine(local, store2);
    const result = await engine2.sync('j1', SYNC_KEY);

    expect(result.uploaded).toHaveLength(0);
    expect(result.downloaded).toHaveLength(0);
    expect(downloadPageSpy).not.toHaveBeenCalled();
  });

  it('re-uploads all pages when sync key changes (password change)', async () => {
    const p1 = makePage('p1', 1000, false, [], 'Secret entry 1');
    const p2 = makePage('p2', 2000, false, [], 'Secret entry 2');
    const journal = makeJournal([p1, p2], true, 'b2xkc2FsdA==');
    const local = createMockLocalStore(journal);

    // First sync with old key
    const OLD_KEY = new Uint8Array(32).fill(10);
    const engine1 = new SyncEngine(local, store);
    await engine1.sync('j1', OLD_KEY);

    // Verify pages encrypted with old key
    let pageFiles = drive.dump().filter((f) => f.name === 'p1.json' || f.name === 'p2.json');
    expect(pageFiles).toHaveLength(2);
    const oldKeyTag = Array.from(OLD_KEY.slice(0, 4), (b: number) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
    for (const f of pageFiles) {
      expect(f.content).toMatch(new RegExp(`^ENC:${oldKeyTag}:`));
    }

    // Simulate password change: new salt, new key, same pages (timestamps unchanged)
    const NEW_KEY = new Uint8Array(32).fill(20);
    const updatedJournal = makeJournal([p1, p2], true, 'bmV3c2FsdA==');
    const localAfterChange = createMockLocalStore(updatedJournal);

    // Second sync with new key — pages should be force re-uploaded
    const engine2 = new SyncEngine(localAfterChange, store);
    // SyncManager passes the remote salt recorded by this device's last sync.
    const result = await engine2.sync('j1', NEW_KEY, undefined, 'b2xkc2FsdA==');

    // Both pages should be re-uploaded even though timestamps haven't changed
    expect(result.uploaded).toContain('p1');
    expect(result.uploaded).toContain('p2');

    // Verify pages are now encrypted with new key
    pageFiles = drive.dump().filter((f) => f.name === 'p1.json' || f.name === 'p2.json');
    const newKeyTag = Array.from(NEW_KEY.slice(0, 4), (b: number) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
    for (const f of pageFiles) {
      expect(f.content).toMatch(new RegExp(`^ENC:${newKeyTag}:`));
    }

    // Verify registry updated with new salt
    const registryFiles = drive.dump().filter((f) => f.name === 'canto-journals.json');
    const registry = JSON.parse(registryFiles[0].content);
    expect(registry[0].salt).toBe('bmV3c2FsdA==');
  });

  it('interrupted sync after key change recovers on retry (registry updated last)', async () => {
    // Verify partial-sync recovery: if sync is interrupted between page
    // re-uploads and the registry update, the next sync should detect the
    // key change again and complete the re-upload.
    const p1 = makePage('p1', 1000, false, [], 'Page 1');
    const p2 = makePage('p2', 2000, false, [], 'Page 2');
    const journal = makeJournal([p1, p2], true, 'b2xkc2FsdA==');
    const local = createMockLocalStore(journal);

    // Initial sync with old key
    const OLD_KEY = new Uint8Array(32).fill(10);
    const engine1 = new SyncEngine(local, store);
    await engine1.sync('j1', OLD_KEY);

    // Password change
    const NEW_KEY = new Uint8Array(32).fill(20);
    const updatedJournal = makeJournal([p1, p2], true, 'bmV3c2FsdA==');
    const localAfterChange = createMockLocalStore(updatedJournal);

    // Simulate interrupted sync: spy on uploadPage to throw on the second page
    let uploadCount = 0;
    const uploadSpy = jest
      .spyOn(store, 'uploadPage')
      .mockImplementation(async (jId, pId, content) => {
        uploadCount++;
        if (uploadCount === 2) throw new Error('simulated network failure');
        // Use the original implementation for successful uploads
        const originalUpload =
          jest.requireActual('../sync/gdrive/store').GDriveRemoteStore.prototype.uploadPage;
        return originalUpload.call(store, jId, pId, content);
      });

    const engine2 = new SyncEngine(localAfterChange, store);
    await expect(engine2.sync('j1', NEW_KEY, undefined, 'b2xkc2FsdA==')).rejects.toThrow(
      'simulated network failure',
    );

    // After interruption: registry MUST still have old salt (updated last)
    let registryFiles = drive.dump().filter((f) => f.name === 'canto-journals.json');
    let registry = JSON.parse(registryFiles[0].content);
    expect(registry[0].salt).toBe('b2xkc2FsdA==');

    // Restore upload behavior
    uploadSpy.mockRestore();

    // Retry sync — should detect key change again and complete
    const engine3 = new SyncEngine(localAfterChange, store);
    const result = await engine3.sync('j1', NEW_KEY, undefined, 'b2xkc2FsdA==');
    expect(result.uploaded).toContain('p1');
    expect(result.uploaded).toContain('p2');

    // After successful retry: registry has new salt and pages are with new key
    registryFiles = drive.dump().filter((f) => f.name === 'canto-journals.json');
    registry = JSON.parse(registryFiles[0].content);
    expect(registry[0].salt).toBe('bmV3c2FsdA==');

    const newKeyTag = Array.from(NEW_KEY.slice(0, 4), (b: number) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
    const pageFiles = drive.dump().filter((f) => f.name === 'p1.json' || f.name === 'p2.json');
    for (const f of pageFiles) {
      expect(f.content).toMatch(new RegExp(`^ENC:${newKeyTag}:`));
    }
  });

  it('cloud import succeeds after password change and re-sync', async () => {
    const p1 = makePage('p1', 1000, false, [], 'Secret diary');
    const journal = makeJournal([p1], true, 'b2xkc2FsdA==');
    const local = createMockLocalStore(journal);

    // Sync with old key
    const OLD_KEY = new Uint8Array(32).fill(10);
    const engine1 = new SyncEngine(local, store);
    await engine1.sync('j1', OLD_KEY);

    // Password change: new salt, new key
    const NEW_KEY = new Uint8Array(32).fill(20);
    const updatedJournal = makeJournal([p1], true, 'bmV3c2FsdA==');
    const localAfterChange = createMockLocalStore(updatedJournal);

    // Re-sync with new key
    const engine2 = new SyncEngine(localAfterChange, store);
    await engine2.sync('j1', NEW_KEY, undefined, 'b2xkc2FsdA==');

    // Import on a new device with the new key — should succeed
    const store3 = new GDriveRemoteStore();
    await store3.connect({ accessToken: 'test-token' });
    // Cloud import creates the local journal from the remote metadata (new salt).
    const localImport = createMockLocalStore(makeJournal([], true, 'bmV3c2FsdA=='));
    const engine3 = new SyncEngine(localImport, store3);
    const importResult = await engine3.sync('j1', NEW_KEY, undefined, 'bmV3c2FsdA==');

    expect(importResult.downloaded).toContain('p1');
    expect(localImport.savePage).toHaveBeenCalledWith(
      'j1',
      expect.objectContaining({ id: 'p1', text: 'Secret diary' }),
      NEW_KEY,
      true,
    );
  });

  it('cloud import (executeCloudImport path) succeeds after password change', async () => {
    // This test simulates the exact flow of NewJournalModal.executeCloudImport
    // after a password change + re-sync. This is the flow that users report fails.
    const { aesGcmDecrypt: mockDecrypt } = jest.requireMock('../encryption/utils') as {
      aesGcmDecrypt: jest.Mock;
    };

    const p1 = makePage('p1', 1000, false, [], 'Entry one');
    const p2 = makePage('p2', 2000, false, [], 'Entry two');
    const p3 = makePage('p3', 3000, true); // deleted page
    const journal = makeJournal([p1, p2, p3], true, 'b2xkc2FsdA==', {
      kdfIterations: 50000,
    });
    const local = createMockLocalStore(journal);

    // --- Step 1: Initial sync with old password ---
    const OLD_KEY = new Uint8Array(32).fill(10);
    const engine1 = new SyncEngine(local, store);
    await engine1.sync('j1', OLD_KEY);

    // --- Step 2: Password change (new salt, new key, same pages) ---
    const NEW_KEY = new Uint8Array(32).fill(20);
    const updatedJournal = makeJournal([p1, p2, p3], true, 'bmV3c2FsdA==', {
      kdfIterations: 100000,
    });
    const localAfterChange = createMockLocalStore(updatedJournal);

    // --- Step 3: Re-sync with new key ---
    const engine2 = new SyncEngine(localAfterChange, store);
    await engine2.sync('j1', NEW_KEY, undefined, 'b2xkc2FsdA==');

    // --- Step 4: Simulate executeCloudImport on a different device ---
    // This mirrors NewJournalModal.executeCloudImport exactly
    const importStore = new GDriveRemoteStore();
    await importStore.connect({ accessToken: 'test-token' });

    // 4a. Get remote journal list (same as handleCloudImport)
    const remoteJournals = await importStore.listRemoteJournals();
    const remote = remoteJournals.find((j) => j.id === 'j1')!;
    expect(remote).toBeDefined();
    expect(remote.salt).toBe('bmV3c2FsdA=='); // new salt in registry
    expect(remote.kdfIterations).toBe(100000); // new iterations in registry
    expect(remote.encrypted).toBe(true);

    // 4b. Derive sync key from salt + password (same as executeCloudImport line 214)
    // In the real app: syncKey = await deriveKey(password, saltBytes, iterations)
    // In this test, we use NEW_KEY directly since deriveKey is deterministic

    // 4c. Download and decrypt metadata (same as executeCloudImport lines 217-220)
    const encryptedMeta = await importStore.downloadJournalMeta('j1');
    expect(encryptedMeta).not.toBeNull();
    const metaJson = mockDecrypt(encryptedMeta!, NEW_KEY);
    expect(metaJson).resolves.toBeDefined();

    // 4d. Download sync index (same as executeCloudImport lines 224-227)
    const syncIndex = await importStore.downloadSyncIndex('j1');
    expect(syncIndex).not.toBeNull();
    const pageIds = Object.keys(syncIndex!).filter((id) => !syncIndex![id].deleted);
    expect(pageIds).toHaveLength(2); // p1, p2 (p3 is deleted)
    expect(pageIds).toContain('p1');
    expect(pageIds).toContain('p2');

    // 4e. Download and decrypt each page (same as executeCloudImport lines 237-276)
    const downloadFailures: Array<{ name: string; reason: string }> = [];
    const importedPages: Page[] = [];

    for (const pageId of pageIds) {
      try {
        const encryptedPage = await importStore.downloadPage('j1', pageId);
        if (!encryptedPage) {
          downloadFailures.push({ name: `${pageId}.json`, reason: 'Not found on remote' });
          continue;
        }
        const pageJson = await mockDecrypt(encryptedPage, NEW_KEY);
        const page = JSON.parse(pageJson) as Page;
        importedPages.push(page);
      } catch (err) {
        downloadFailures.push({
          name: `${pageId}.json`,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Assertion: no download failures
    expect(downloadFailures).toHaveLength(0);
    expect(importedPages).toHaveLength(2);
    expect(importedPages.find((p) => p.id === 'p1')!.text).toBe('Entry one');
    expect(importedPages.find((p) => p.id === 'p2')!.text).toBe('Entry two');
  });

  it('re-uploads all pages when password is removed (key changes to empty-password)', async () => {
    const p1 = makePage('p1', 1000, false, [], 'Was secure');
    const journal = makeJournal([p1], true, 'b2xkc2FsdA==');
    const local = createMockLocalStore(journal);

    // Sync with password key
    const PWD_KEY = new Uint8Array(32).fill(10);
    const engine1 = new SyncEngine(local, store);
    await engine1.sync('j1', PWD_KEY);

    // Password removed: journal becomes non-secure, new key derived from empty password
    const EMPTY_KEY = new Uint8Array(32).fill(30);
    const unsecuredJournal = makeJournal([p1], false, 'bmV3c2FsdA==');
    const localUnsecured = createMockLocalStore(unsecuredJournal);

    const engine2 = new SyncEngine(localUnsecured, store);
    const result = await engine2.sync('j1', EMPTY_KEY, undefined, 'b2xkc2FsdA==');

    // Page should be re-uploaded with new key
    expect(result.uploaded).toContain('p1');

    // Registry should reflect the change
    const registryFiles = drive.dump().filter((f) => f.name === 'canto-journals.json');
    const registry = JSON.parse(registryFiles[0].content);
    expect(registry[0].encrypted).toBe(false);
    expect(registry[0].salt).toBe('bmV3c2FsdA==');
  });

  it('missing sync index is treated as empty remote (all local pages uploaded)', async () => {
    const page = makePage('p1', 1000);
    const journal = makeJournal([page]);
    const local = createMockLocalStore(journal);

    // Manually set up remote with meta but NO index.json
    const rootId = drive.putFolder('Canto');
    const jFolderId = drive.putFolder('j1', rootId);
    drive.putFile('meta.json', jFolderId, 'ENC:' + keyTag(SYNC_KEY) + ':' + btoa('{}'));
    drive.putFile(
      'canto-journals.json',
      'appData',
      JSON.stringify([{ id: 'j1', title: 'My Journal', encrypted: false }]),
    );

    const engine = new SyncEngine(local, store);
    const result = await engine.sync('j1', SYNC_KEY);

    // With no index, engine treats remote as empty → uploads local page
    expect(result.uploaded).toContain('p1');
  });

  // ===== previousRemoteSalt semantics (cross-device password change) =====

  describe('previousRemoteSalt: distinguishes local vs remote password change', () => {
    it('aborts when remote salt changed externally (local salt == previousRemoteSalt)', async () => {
      // Setup: device A initially synced with salt S0. Then device B (out of band)
      // changed the password and synced. Now A syncs again — local still has S0,
      // previousRemoteSalt = S0, but remote registry has S1. This is the corruption
      // scenario: A would otherwise force-overwrite remote with stale data.
      const p1 = makePage('p1', 1000, false, [], 'Original');
      const journal = makeJournal([p1], false, 'UzA='); // S0
      const local = createMockLocalStore(journal);

      // Pre-populate remote with the OTHER device's state (different salt)
      const KEY_S0 = new Uint8Array(32).fill(10);
      const KEY_S1 = new Uint8Array(32).fill(20);
      const rootId = drive.putFolder('Canto');
      const jFolderId = drive.putFolder('j1', rootId);
      const pagesFolderId = drive.putFolder('pages', jFolderId);
      drive.putFile(
        'meta.json',
        jFolderId,
        'ENC:' + keyTag(KEY_S1) + ':' + btoa('{"id":"j1","title":"My Journal"}'),
      );
      drive.putFile(
        'p1.json',
        pagesFolderId,
        'ENC:' + keyTag(KEY_S1) + ':' + btoa('{"id":"p1","modified":2000}'),
      );
      drive.putFile('index.json', jFolderId, JSON.stringify({ p1: { modified: 2000 } }));
      drive.putFile(
        'canto-journals.json',
        'appData',
        JSON.stringify([{ id: 'j1', title: 'My Journal', salt: 'UzE=', encrypted: true }]), // S1
      );

      const engine = new SyncEngine(local, store);
      // previousRemoteSalt = S0 (what we last saw); localSalt = S0 (unchanged); remoteSalt = S1
      await expect(engine.sync('j1', KEY_S0, undefined, 'UzA=')).rejects.toThrow(
        /password.*changed on another device|encryption state.*changed on another device/i,
      );

      // Critical: remote must NOT have been overwritten
      const registryFiles = drive.dump().filter((f) => f.name === 'canto-journals.json');
      const registry = JSON.parse(registryFiles[0].content);
      expect(registry[0].salt).toBe('UzE='); // still S1
      expect(registry[0].encrypted).toBe(true);
    });

    it('pushes when local salt changed (previousRemoteSalt matches old remote salt)', async () => {
      // Setup: device A had synced with salt S0. User changed password locally on A,
      // so local salt is now S1, but remote still has S0. previousRemoteSalt = S0
      // (matches remote, NOT local) → A correctly pushes its change.
      const p1 = makePage('p1', 1000, false, [], 'New password');
      const journal = makeJournal([p1], true, 'UzE='); // S1 (new)
      const local = createMockLocalStore(journal);

      // First sync to populate remote with old key (S0)
      const KEY_S0 = new Uint8Array(32).fill(10);
      const oldJournal = makeJournal([p1], true, 'UzA=');
      const oldLocal = createMockLocalStore(oldJournal);
      const engine0 = new SyncEngine(oldLocal, store);
      await engine0.sync('j1', KEY_S0);

      // Now sync with new key + previousRemoteSalt = S0 (the salt we last observed)
      const KEY_S1 = new Uint8Array(32).fill(20);
      const engine = new SyncEngine(local, store);
      const result = await engine.sync('j1', KEY_S1, undefined, 'UzA=');

      // Force re-uploaded with new key
      expect(result.uploaded).toContain('p1');
      const pageFiles = drive.dump().filter((f) => f.name === 'p1.json');
      expect(pageFiles[0].content).toMatch(new RegExp(`^ENC:${keyTag(KEY_S1)}:`));
    });

    it('repairs pages left under an old key when the registry already has the new salt', async () => {
      // An interrupted older client could publish the new registry/meta before
      // re-uploading pages. Salt comparison alone then says the journal is in
      // sync even though a cloud import cannot decrypt any page.
      const pages = [makePage('p1', 1000), makePage('p2', 2000)];
      const oldJournal = makeJournal(pages, true, 'UzA=');
      const KEY_S0 = new Uint8Array(32).fill(10);
      const KEY_S1 = new Uint8Array(32).fill(20);
      await new SyncEngine(createMockLocalStore(oldJournal), store).sync('j1', KEY_S0);

      // Simulate the historical half-rotation: only the registry/meta moved
      // to S1. The page index and ciphertexts remain from S0.
      await store.uploadJournalMeta('j1', `ENC:${keyTag(KEY_S1)}:metadata`, {
        title: oldJournal.title,
        encrypted: true,
        salt: 'UzE=',
      });
      const repairedLocal = createMockLocalStore(makeJournal(pages, true, 'UzE='));

      const result = await new SyncEngine(repairedLocal, store).sync(
        'j1',
        KEY_S1,
        undefined,
        'UzE=',
      );

      expect(result.uploaded).toEqual(expect.arrayContaining(['p1', 'p2']));
      for (const pageId of ['p1', 'p2']) {
        expect(await store.downloadPage('j1', pageId)).toMatch(
          new RegExp(`^ENC:${keyTag(KEY_S1)}:`),
        );
      }
    });

    it('aborts when remote added password (encrypted=true with new salt) — user scenario', async () => {
      // The user's exact bug: device A has secure=false, salt=S0. Device B (out of band)
      // added a password — remote now has encrypted=true with a NEW salt (since adding a
      // password always rotates the salt per JournalSettings.tsx).
      const p1 = makePage('p1', 1000);
      const journal = makeJournal([p1], false, 'UzA=');
      const local = createMockLocalStore(journal);

      const KEY_S0 = new Uint8Array(32).fill(10);
      const KEY_S1 = new Uint8Array(32).fill(20);
      const rootId = drive.putFolder('Canto');
      const jFolderId = drive.putFolder('j1', rootId);
      drive.putFile(
        'meta.json',
        jFolderId,
        'ENC:' + keyTag(KEY_S1) + ':' + btoa('{"id":"j1","title":"My Journal"}'),
      );
      drive.putFile('index.json', jFolderId, JSON.stringify({}));
      drive.putFile(
        'canto-journals.json',
        'appData',
        JSON.stringify([{ id: 'j1', title: 'My Journal', salt: 'UzE=', encrypted: true }]),
      );

      const engine = new SyncEngine(local, store);
      // previousRemoteSalt = S0 (matches our local), remote now has S1 → ABORT
      await expect(engine.sync('j1', KEY_S0, undefined, 'UzA=')).rejects.toThrow(
        /changed on another device/i,
      );
    });

    it('first sync (no previousRemoteSalt) with salt mismatch — fails closed (H12)', async () => {
      // No previousRemoteSalt provided → engine cannot prove this device changed the
      // key. Re-encrypting the remote copy could destroy another device's journal.
      const p1 = makePage('p1', 1000, false, [], 'Local');
      const journal = makeJournal([p1], true, 'UzE=');
      const local = createMockLocalStore(journal);

      const KEY_S0 = new Uint8Array(32).fill(10);
      const KEY_S1 = new Uint8Array(32).fill(20);
      const rootId = drive.putFolder('Canto');
      const jFolderId = drive.putFolder('j1', rootId);
      drive.putFolder('pages', jFolderId);
      drive.putFile(
        'meta.json',
        jFolderId,
        'ENC:' + keyTag(KEY_S0) + ':' + btoa('{"id":"j1","title":"My Journal"}'),
      );
      drive.putFile('index.json', jFolderId, JSON.stringify({}));
      drive.putFile(
        'canto-journals.json',
        'appData',
        JSON.stringify([{ id: 'j1', title: 'My Journal', salt: 'UzA=', encrypted: true }]),
      );

      const engine = new SyncEngine(local, store);
      // No previousRemoteSalt → abort without touching the remote copy
      await expect(engine.sync('j1', KEY_S1)).rejects.toBeInstanceOf(
        SyncPasswordChangedElsewhereError,
      );
      expect(drive.dump().some((f) => f.name === 'p1.json')).toBe(false);
    });

    it('bidirectional change (both changed since last sync) — aborts', async () => {
      // previousRemoteSalt = S0, but neither localSalt nor remoteSalt match S0.
      // Both sides changed independently → conflict → abort.
      const p1 = makePage('p1', 1000);
      const journal = makeJournal([p1], true, 'UzI='); // S2 (local change)
      const local = createMockLocalStore(journal);

      const KEY_S1 = new Uint8Array(32).fill(20);
      const KEY_S2 = new Uint8Array(32).fill(30);
      const rootId = drive.putFolder('Canto');
      const jFolderId = drive.putFolder('j1', rootId);
      drive.putFile(
        'meta.json',
        jFolderId,
        'ENC:' + keyTag(KEY_S1) + ':' + btoa('{"id":"j1","title":"My Journal"}'),
      );
      drive.putFile('index.json', jFolderId, JSON.stringify({}));
      drive.putFile(
        'canto-journals.json',
        'appData',
        JSON.stringify([{ id: 'j1', title: 'My Journal', salt: 'UzE=', encrypted: true }]), // S1 (remote change)
      );

      const engine = new SyncEngine(local, store);
      // previousRemoteSalt = S0; localSalt = S2; remoteSalt = S1 → both diverged
      await expect(engine.sync('j1', KEY_S2, undefined, 'UzA=')).rejects.toThrow(
        /password.*changed on another device|conflict/i,
      );
    });

    it('successful sync where salts match previousRemoteSalt — no abort, no force re-upload', async () => {
      // localSalt = previousRemoteSalt = remoteSalt → no key change, normal sync.
      const p1 = makePage('p1', 1000);
      const journal = makeJournal([p1], true, 'UzA=');
      const local = createMockLocalStore(journal);

      const KEY_S0 = new Uint8Array(32).fill(10);
      const engine0 = new SyncEngine(local, store);
      await engine0.sync('j1', KEY_S0);

      // Re-sync with previousRemoteSalt = S0 (matches both local and remote)
      const engine = new SyncEngine(local, store);
      const result = await engine.sync('j1', KEY_S0, undefined, 'UzA=');

      // Page already in sync, no re-upload, no error
      expect(result.uploaded).toHaveLength(0);
      expect(result.downloaded).toHaveLength(0);
    });
  });
});
