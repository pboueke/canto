/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.4 (Batch 4) — Google Drive request layer & remote store E2E tests.
 *
 * The request layer is exercised through the real `api.ts` over a mocked
 * `fetch`; the store is exercised through the real `GDriveRemoteStore` over an
 * in-memory Drive that rejects stale ids with 404 exactly like Drive.
 *
 * Covers:
 * - E2E-4.4 (H13, M10): refreshed-header retries, Retry-After/backoff, rate-limit 403,
 *   non-idempotent POST, abort handling, URL-encoded file ids
 * - E2E-4.5 (H13, M10, M11): registry lost updates, 404 cache eviction, deleteJournal
 *   cleanup, index 404 retry, refresher leak, prefix-safe generation GC
 */
jest.mock('../sync/gdrive/api');

import * as mockedApiModule from '../sync/gdrive/api';
import { InMemoryDrive } from './helpers/in-memory-drive';
import { GDriveRemoteStore } from '../sync/gdrive/store';

const realApi = jest.requireActual('../sync/gdrive/api') as typeof mockedApiModule;
const mockedApi = mockedApiModule as jest.Mocked<typeof mockedApiModule>;

function response(status: number, body = '', headers: Record<string, string> = {}): Response {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
    text: () => Promise.resolve(body),
    clone() {
      return response(status, body, headers);
    },
  } as unknown as Response;
}

function authOf(call: unknown[]): string | null {
  return new Headers((call[1] as RequestInit | undefined)?.headers).get('Authorization');
}

describe('Plan 21.4 Batch 4 — Drive API & Remote Store E2E', () => {
  let fetchMock: jest.Mock;
  let delays: number[];

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    delays = [];
    realApi._setDriveRetryDelayForTests(async (ms) => {
      delays.push(ms);
    });
  });

  afterEach(() => {
    realApi._setDriveRetryDelayForTests(undefined);
    realApi.unregisterAccessTokenRefresher('stale');
    realApi.unregisterAccessTokenRefresher('tok');
    jest.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // E2E-4.4 (H13, M10)
  // -------------------------------------------------------------------------
  it('E2E-4.4 (H13, M10): retries use refreshed credentials, a bounded backoff policy, and never blindly replay POST', async () => {
    // 401 → refresh → 503 → success: every replay carries the refreshed token.
    realApi.registerAccessTokenRefresher('stale', async () => 'fresh');
    fetchMock
      .mockResolvedValueOnce(response(401))
      .mockResolvedValueOnce(response(503))
      .mockResolvedValueOnce(response(200, '{"files":[]}'));
    await expect(realApi.listFiles('stale', "name = 'x'")).resolves.toEqual([]);
    expect(fetchMock.mock.calls.map(authOf)).toEqual([
      'Bearer stale',
      'Bearer fresh',
      'Bearer fresh',
    ]);

    // Missing Retry-After never means "retry immediately"; delays back off.
    fetchMock.mockReset();
    delays = [];
    fetchMock
      .mockResolvedValueOnce(response(503))
      .mockResolvedValueOnce(response(500))
      .mockResolvedValueOnce(response(200, '{"files":[]}'));
    await realApi.listFiles('tok', "name = 'x'");
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThanOrEqual(500);
    expect(delays[1]).toBeGreaterThan(delays[0]);

    // Retry-After is honoured in seconds or as an HTTP date, clamped to 30 s.
    fetchMock.mockReset();
    delays = [];
    fetchMock
      .mockResolvedValueOnce(response(429, '', { 'Retry-After': '120' }))
      .mockResolvedValueOnce(
        response(503, '', { 'Retry-After': new Date(Date.now() + 2_000).toUTCString() }),
      )
      .mockResolvedValueOnce(response(503, '', { 'Retry-After': 'garbage' }))
      .mockResolvedValueOnce(response(200, '{"files":[]}'));
    await realApi.listFiles('tok', "name = 'x'");
    expect(delays[0]).toBe(30_000);
    expect(delays[1]).toBeGreaterThan(0);
    expect(delays[1]).toBeLessThanOrEqual(2_000);
    expect(delays[2]).toBeGreaterThan(0);

    // Retries are bounded; the final transient response surfaces as an error.
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(response(503));
    await expect(realApi.listFiles('tok', "name = 'x'")).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Drive's per-user rate limit is reported as 403 and is retryable.
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        response(403, JSON.stringify({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } })),
      )
      .mockResolvedValueOnce(response(200, '{"files":[]}'));
    await expect(realApi.listFiles('tok', "name = 'x'")).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A permission 403 is not.
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      response(403, JSON.stringify({ error: { errors: [{ reason: 'insufficientPermissions' }] } })),
    );
    await expect(realApi.listFiles('tok', "name = 'x'")).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A create may have reached Drive: never replay it after a network error or 5xx...
    fetchMock.mockReset();
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    await expect(realApi.createFile('tok', { name: 'a.json' }, '{}')).rejects.toThrow(
      'Network request failed',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(response(502));
    await expect(realApi.createFile('tok', { name: 'a.json' }, '{}')).rejects.toMatchObject({
      status: 502,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // ...but a rejected (429) create is safe to retry.
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(response(429))
      .mockResolvedValueOnce(response(200, '{"id":"new","name":"a.json"}'));
    await expect(realApi.createFile('tok', { name: 'a.json' }, '{}')).resolves.toMatchObject({
      id: 'new',
    });

    // A pre-aborted signal never reaches the network.
    fetchMock.mockReset();
    const aborted = new AbortController();
    aborted.abort();
    await expect(realApi.listFiles('tok', "name = 'x'", 'drive', aborted.signal)).rejects.toThrow(
      /cancel|abort/i,
    );
    expect(fetchMock).not.toHaveBeenCalled();

    // The real delay removes its abort listener once the timer fires.
    realApi._setDriveRetryDelayForTests(undefined);
    jest.useFakeTimers();
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(response(503, '', { 'Retry-After': '1' }))
      .mockResolvedValueOnce(response(200, '{"files":[]}'));
    const listeners = new AbortController();
    const removeSpy = jest.spyOn(listeners.signal, 'removeEventListener');
    const pending = realApi.listFiles('tok', "name = 'x'", 'drive', listeners.signal);
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toEqual([]);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    jest.useRealTimers();

    // File ids are URL path segments.
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(response(200, 'content'));
    await realApi.getFileContent('tok', 'a/b?c#d');
    expect(fetchMock.mock.calls[0][0]).toContain('/files/a%2Fb%3Fc%23d?alt=media');
    fetchMock.mockResolvedValueOnce(response(204));
    await realApi.deleteFile('tok', '../x', aborted.signal).catch(() => undefined);
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(response(204));
    await realApi.deleteFile('tok', '../x');
    expect(fetchMock.mock.calls[0][0]).toContain('/files/..%2Fx');
  });

  it('E2E-4.4 (M10): edge cases — malformed rate-limit bodies, cancellation during a wait, and appData parents', async () => {
    // 403 bodies without Drive's error list are permission failures.
    fetchMock.mockResolvedValueOnce(response(403, '{}'));
    await expect(realApi.listFiles('tok', "name = 'x'")).rejects.toMatchObject({ status: 403 });
    fetchMock.mockResolvedValueOnce(response(403, JSON.stringify({ error: { errors: [{}] } })));
    await expect(realApi.listFiles('tok', "name = 'x'")).rejects.toMatchObject({ status: 403 });

    // Cancellation that lands while a retry is pending rejects the wait.
    realApi._setDriveRetryDelayForTests(undefined);
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(async () => {
      controller.abort();
      return response(503, '', { 'Retry-After': '1' });
    });
    await expect(
      realApi.listFiles('tok', "name = 'x'", 'drive', controller.signal),
    ).rejects.toThrow('Sync cancelled');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // App-data creates default their parent to the hidden appDataFolder.
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(response(200, '{"id":"hidden","name":"h.json"}'));
    await realApi.createFile('tok', { name: 'h.json' }, '{}', 'appDataFolder');
    expect(String((fetchMock.mock.calls[0][1] as RequestInit).body)).toContain(
      '"parents":["appDataFolder"]',
    );
  });

  // -------------------------------------------------------------------------
  // E2E-4.5 (H13, M10, M11)
  // -------------------------------------------------------------------------
  describe('remote store', () => {
    const drive = new InMemoryDrive(mockedApi);

    beforeEach(() => {
      jest.clearAllMocks();
      drive.setup({ strictNotFound: true });
    });

    it('E2E-4.5 (H13, M10, M11): registry updates merge, stale ids are evicted, deletions clean hidden metadata, and GC is prefix-safe', async () => {
      const deviceA = new GDriveRemoteStore();
      const deviceB = new GDriveRemoteStore();
      await deviceA.connect({ accessToken: 'tok' });
      await deviceB.connect({ accessToken: 'tok' });
      const reg = (id: string) => ({ title: id, encrypted: false, salt: `salt-${id}` });

      // --- Registry: concurrent writers on two devices and in one process ---
      await deviceA.uploadJournalMeta('j-seed', 'meta', reg('j-seed'));
      await Promise.all([
        deviceA.uploadJournalMeta('j-a', 'meta', reg('j-a')),
        deviceB.uploadJournalMeta('j-b', 'meta', reg('j-b')),
        deviceA.uploadJournalMeta('j-a2', 'meta', reg('j-a2')),
      ]);
      const ids = (await deviceA.listRemoteJournals()).map((j) => j.id).sort();
      expect(ids).toEqual(['j-a', 'j-a2', 'j-b', 'j-seed']);
      expect(
        mockedApi.updateFile.mock.calls.every(
          (call) => call[2]?.name !== 'canto-journals.json' || !!call[5],
        ),
      ).toBe(true);

      // --- Stale fileIdCache entries are evicted on 404 -------------------
      await deviceA.uploadPage('j-a', 'p1', 'v1');
      await deviceB.deletePage('j-a', 'p1');
      await expect(deviceA.downloadPage('j-a', 'p1')).resolves.toBeNull();
      await deviceA.uploadPage('j-a', 'p1', 'v2');
      await deviceB.deletePage('j-a', 'p1');
      await deviceA.uploadPage('j-a', 'p1', 'v3');
      await expect(deviceB.downloadPage('j-a', 'p1')).resolves.toBe('v3');
      await deviceA.uploadAttachment('j-a', '/x/att.bin', 'blob-1');
      await deviceB.deleteAttachment('gdrive://j-a/attachments/att.bin');
      await expect(
        deviceA.downloadAttachment('gdrive://j-a/attachments/att.bin'),
      ).resolves.toBeNull();
      await deviceA.uploadAttachmentChunk('j-a', 'att', 'gen', 0, 'chunk');
      await deviceB.deleteAttachmentChunk('j-a', 'att', 'gen', 0);
      await expect(deviceA.downloadAttachmentChunk('j-a', 'att', 'gen', 0)).resolves.toBeNull();

      // --- downloadSyncIndex retries once when compaction races a read ----
      await deviceA.uploadSyncIndex('j-a', { p1: { modified: 1 } });
      await deviceA.uploadSyncIndex('j-a', { p1: { modified: 1 }, p2: { modified: 2 } });
      const realRead = mockedApi.getFileContent.getMockImplementation()!;
      let raced = false;
      mockedApi.getFileContent.mockImplementation(async (token, fileId, signal) => {
        if (!raced && fileId !== undefined) {
          const content = await realRead(token, fileId, signal);
          if (content.includes('"p2"') && !content.includes('"p1"')) {
            raced = true;
            throw Object.assign(new Error('gone'), { status: 404 });
          }
          return content;
        }
        return realRead(token, fileId, signal);
      });
      await expect(deviceB.downloadSyncIndex('j-a')).resolves.toEqual({
        p1: { modified: 1 },
        p2: { modified: 2 },
      });
      expect(raced).toBe(true);
      mockedApi.getFileContent.mockImplementation(realRead);

      // --- deleteJournal removes hidden index files, snapshots, and caches ---
      await deviceA.uploadPage('j-del', 'p1', 'x');
      await deviceA.uploadAttachmentChunk('j-del', 'att', 'gen', 0, 'chunk');
      await deviceA.uploadSyncIndex('j-del', { p1: { modified: 1 } });
      await deviceA.uploadSyncIndex('j-del-x', { p9: { modified: 9 } });
      await deviceA.uploadJournalMeta('j-del', 'meta', reg('j-del'));
      await deviceA.deleteJournal('j-del');
      const remaining = drive.dump().map((file) => file.name);
      expect(remaining.some((name) => name.startsWith('canto-sync-index-v1-j-del-index'))).toBe(
        false,
      );
      expect(remaining.some((name) => name.startsWith('canto-sync-index-v1-j-del-x-'))).toBe(true);
      expect(remaining).toContain('canto-journals.json');
      expect((deviceA as any).syncIndexSnapshots.has('j-del')).toBe(false);
      const cachedValues = [...(deviceA as any).fileIdCache.values()] as string[];
      const deletedIds = drive
        .dumpAll()
        .filter((file) => file.trashed)
        .map((file) => file.id);
      expect(cachedValues.filter((id) => deletedIds.includes(id))).toEqual([]);
      expect((await deviceA.listRemoteJournals()).some((j) => j.id === 'j-del')).toBe(false);
      await expect(deviceB.downloadSyncIndex('j-del-x')).resolves.toEqual({ p9: { modified: 9 } });

      // --- Reconnecting with a new token releases the old refresher -------
      deviceA.setAccessTokenRefresher(async () => 'tok-2');
      mockedApi.unregisterAccessTokenRefresher.mockClear();
      await deviceA.connect({ accessToken: 'tok-2' });
      expect(mockedApi.unregisterAccessTokenRefresher).toHaveBeenCalledWith('tok');

      // --- Generation GC never touches an attachment sharing an id prefix --
      const gen0 = '00000000-0000-4000-8000-000000000000';
      const gen1 = '11111111-1111-4111-8111-111111111111';
      const gen9 = '99999999-9999-4999-8999-999999999999';
      await deviceA.uploadAttachmentChunk('j-gc', 'a', gen0, 0, 'old');
      await deviceA.uploadAttachmentChunk('j-gc', 'a', gen1, 0, 'current');
      await deviceA.uploadAttachmentChunk('j-gc', 'a-b', gen9, 0, 'sibling');
      await deviceA.deleteAttachmentGenerationsExcept('j-gc', 'a', gen1);
      await expect(deviceB.downloadAttachmentChunk('j-gc', 'a', gen0, 0)).resolves.toBeNull();
      await expect(deviceB.downloadAttachmentChunk('j-gc', 'a', gen1, 0)).resolves.toBe('current');
      await expect(deviceB.downloadAttachmentChunk('j-gc', 'a-b', gen9, 0)).resolves.toBe(
        'sibling',
      );
    });

    it('E2E-4.5 (H13, M10): edge cases — registry conflicts and stale ids, replacement files, metadata-only registry writes, and listing races', async () => {
      const deviceA = new GDriveRemoteStore();
      const deviceB = new GDriveRemoteStore();
      await deviceA.connect({ accessToken: 'tok' });
      await deviceB.connect({ accessToken: 'tok' });
      const reg = (id: string) => ({ title: id, encrypted: false, salt: `salt-${id}` });
      const registryIds = async () =>
        (await deviceB.listRemoteJournals()).map((journal) => journal.id).sort();
      await deviceA.uploadJournalMeta('j-1', 'meta', reg('j-1'));

      // A 412 re-reads and re-applies; a 404 re-resolves the registry id.
      const realUpdate = mockedApi.updateFile.getMockImplementation()!;
      mockedApi.updateFile.mockImplementationOnce(async () => {
        throw Object.assign(new Error('precondition'), { status: 412 });
      });
      await deviceA.uploadJournalMeta('j-2', null, reg('j-2'));
      mockedApi.updateFile.mockImplementationOnce(async () => {
        throw Object.assign(new Error('gone'), { status: 404 });
      });
      await deviceA.uploadJournalMeta('j-3', null, reg('j-3'));
      expect(await registryIds()).toEqual(['j-1', 'j-2', 'j-3']);
      // `null` metadata leaves meta.json untouched.
      expect(drive.dump().filter((file) => file.name === 'meta.json')).toHaveLength(1);

      // Persistent conflicts and unrelated failures surface.
      mockedApi.updateFile.mockImplementation(async () => {
        throw Object.assign(new Error('precondition'), { status: 412 });
      });
      await expect(deviceA.uploadJournalMeta('j-4', null, reg('j-4'))).rejects.toThrow(
        /changed concurrently/,
      );
      mockedApi.updateFile.mockImplementation(async () => {
        throw 'opaque failure';
      });
      await expect(deviceA.uploadJournalMeta('j-4', null, reg('j-4'))).rejects.toBe(
        'opaque failure',
      );
      mockedApi.updateFile.mockImplementation(realUpdate);
      // The queue recovers after a failed writer.
      await deviceA.uploadJournalMeta('j-4', null, reg('j-4'));
      expect(await registryIds()).toEqual(['j-1', 'j-2', 'j-3', 'j-4']);

      // A registry that keeps 404ing after re-resolution is an error.
      const realEtagRead = mockedApi.getFileContentWithEtag.getMockImplementation()!;
      mockedApi.getFileContentWithEtag.mockImplementation(async () => {
        throw Object.assign(new Error('gone'), { status: 404 });
      });
      await expect(deviceB.listRemoteJournals()).rejects.toMatchObject({ status: 404 });
      mockedApi.getFileContentWithEtag.mockImplementation(realEtagRead);

      // A stale id replaced by another device's file updates that replacement.
      await deviceA.uploadPage('j-1', 'p1', 'v1');
      await deviceB.deletePage('j-1', 'p1');
      await deviceB.uploadPage('j-1', 'p1', 'from B');
      await deviceA.uploadPage('j-1', 'p1', 'from A');
      await expect(deviceB.downloadPage('j-1', 'p1')).resolves.toBe('from A');
      expect(drive.dump().filter((file) => file.name === 'p1.json')).toHaveLength(1);
      // Non-404 update failures are not retried as creates.
      mockedApi.updateFile.mockImplementationOnce(async () => {
        throw Object.assign(new Error('server'), { status: 500 });
      });
      await expect(deviceA.uploadPage('j-1', 'p1', 'v3')).rejects.toMatchObject({ status: 500 });
      // A read that still 404s after re-resolution is surfaced.
      const realRead = mockedApi.getFileContent.getMockImplementation()!;
      mockedApi.getFileContent.mockImplementation(async () => {
        throw Object.assign(new Error('gone'), { status: 404 });
      });
      await expect(deviceA.downloadPage('j-1', 'p1')).rejects.toMatchObject({ status: 404 });

      // Metadata candidates deleted between list and read are skipped;
      // other read failures are not.
      await deviceA.uploadJournalMeta('j-1', 'meta-2', reg('j-1'));
      await expect(deviceA.downloadJournalMetaCandidates('j-1')).resolves.toEqual([]);
      mockedApi.getFileContent.mockImplementation(async () => {
        throw Object.assign(new Error('server'), { status: 500 });
      });
      await expect(deviceA.downloadJournalMetaCandidates('j-1')).rejects.toMatchObject({
        status: 500,
      });
      mockedApi.getFileContent.mockImplementation(realRead);

      // A compatibility index deleted elsewhere is recreated; other probe
      // failures are surfaced.
      await deviceA.uploadSyncIndex('j-1', { p1: { modified: 1 } });
      const index = drive.dump().find((file) => file.name === 'index.json')!;
      await mockedApi.deleteFile('tok', index.id);
      await deviceA.uploadSyncIndex('j-1', { p1: { modified: 2 } });
      await expect(deviceB.downloadSyncIndex('j-1')).resolves.toEqual({ p1: { modified: 2 } });
      mockedApi.getFileContentWithEtag.mockImplementationOnce(async () => {
        throw Object.assign(new Error('server'), { status: 500 });
      });
      await expect(deviceA.uploadSyncIndex('j-1', { p1: { modified: 3 } })).rejects.toMatchObject({
        status: 500,
      });

      // Generation GC ignores unrelated and malformed names in the folder.
      const gen = '11111111-1111-4111-8111-111111111111';
      await deviceA.uploadAttachmentChunk('j-1', 'a', gen, 0, 'current');
      await deviceA.uploadAttachmentChunk('j-1', 'a', undefined, 0, 'legacy');
      await deviceA.uploadAttachment('j-1', '/x/photo.png', 'not a chunk');
      await deviceA.uploadAttachment('j-1', '/x/chunk-v1-a-malformed', 'not a chunk');
      await deviceA.deleteAttachmentGenerationsExcept('j-1', 'a', gen);
      const names = drive.dump().map((file) => file.name);
      expect(names).toEqual(
        expect.arrayContaining(['photo.png', 'chunk-v1-a-malformed', `chunk-v1-a-${gen}-0`]),
      );
      expect(names).not.toContain('chunk-v1-a-0');

      // Prewarmed chunk keys under a deleted journal are dropped; others stay.
      await deviceA.listAttachmentChunkIndexes('j-1', 'a', gen, 1);
      await deviceA.uploadAttachmentChunk('j-keep', 'k', gen, 0, 'keep');
      await deviceA.listAttachmentChunkIndexes('j-keep', 'k', gen, 1);
      await deviceA.deleteJournal('j-1');
      const prewarmed = [...(deviceA as any).prewarmedChunkKeys] as string[];
      expect(prewarmed.some((key) => key.endsWith(`chunk-v1-a-${gen}-0`))).toBe(false);
      expect(prewarmed.some((key) => key.endsWith(`chunk-v1-k-${gen}-0`))).toBe(true);
    });
  });
});
