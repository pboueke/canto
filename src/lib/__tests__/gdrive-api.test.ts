import {
  listFiles,
  getFile,
  getFileContent,
  getFileContentWithEtag,
  createFile,
  updateFile,
  deleteFile,
  registerAccessTokenRefresher,
  unregisterAccessTokenRefresher,
  _setDriveRetryDelayForTests,
} from '../sync/gdrive/api';

const TOKEN = 'test-access-token';

beforeEach(() => {
  (global.fetch as jest.Mock) = jest.fn();
  // Retry waits are covered by the delay-specific tests below.
  _setDriveRetryDelayForTests(async () => {});
});

afterEach(() => {
  _setDriveRetryDelayForTests(undefined);
  unregisterAccessTokenRefresher(TOKEN);
  jest.restoreAllMocks();
});

function mockFetchOk(data: unknown) {
  (global.fetch as jest.Mock).mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  });
}

function mockFetchError(status: number, body = '') {
  const response = {
    ok: false,
    status,
    text: () => Promise.resolve(body),
  };
  (global.fetch as jest.Mock).mockResolvedValueOnce(response);
  // An idempotent 5xx is retried up to three times before it surfaces.
  if (status >= 500) {
    for (let retry = 0; retry < 3; retry++) {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ...response });
    }
  }
}

describe('Google Drive API helper', () => {
  describe('listFiles', () => {
    it('returns files from Drive API', async () => {
      const files = [
        { id: 'f1', name: 'test.json', mimeType: 'application/json', modifiedTime: '2026-01-01' },
      ];
      mockFetchOk({ files });

      const result = await listFiles(TOKEN, "name = 'test.json'");

      expect(result).toEqual(files);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('drive/v3/files'),
        expect.objectContaining({ headers: { Authorization: `Bearer ${TOKEN}` } }),
      );
    });

    it('returns empty array when no files', async () => {
      mockFetchOk({ files: [] });
      const result = await listFiles(TOKEN, "name = 'missing'");
      expect(result).toEqual([]);
    });

    it('uses custom spaces parameter', async () => {
      mockFetchOk({ files: [] });
      await listFiles(TOKEN, "name = 'test'", 'appDataFolder');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('spaces=appDataFolder'),
        expect.anything(),
      );
    });

    it('paginates so prewarmed chunk listings never treat later files as absent', async () => {
      const first = [
        { id: 'f1', name: 'chunk-v1-a-0', mimeType: 'application/octet-stream', modifiedTime: '' },
      ];
      const second = [
        { id: 'f2', name: 'chunk-v1-a-1', mimeType: 'application/octet-stream', modifiedTime: '' },
      ];
      mockFetchOk({ files: first, nextPageToken: 'page-2' });
      mockFetchOk({ files: second });

      await expect(listFiles(TOKEN, "name contains 'chunk-v1-'")).resolves.toEqual([
        ...first,
        ...second,
      ]);

      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect((global.fetch as jest.Mock).mock.calls[1][0]).toContain('pageToken=page-2');
    });

    it('refuses malformed and non-Google request URLs before issuing a fetch', async () => {
      const originalURL = globalThis.URL;
      try {
        Object.defineProperty(globalThis, 'URL', {
          configurable: true,
          value: class {
            origin = 'https://example.invalid';
          },
        });
        await expect(listFiles(TOKEN, "name = 'test'")).rejects.toThrow(
          'Refusing a non-Google Drive request',
        );

        Object.defineProperty(globalThis, 'URL', {
          configurable: true,
          value: class {
            constructor() {
              throw new Error('malformed');
            }
          },
        });
        await expect(listFiles(TOKEN, "name = 'test'")).rejects.toThrow(
          'Refusing an invalid Google Drive request',
        );
        expect(global.fetch).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(globalThis, 'URL', { configurable: true, value: originalURL });
      }
    });
  });

  describe('getFile', () => {
    it('returns file metadata', async () => {
      const file = {
        id: 'f1',
        name: 'test.json',
        mimeType: 'application/json',
        modifiedTime: '2026-01-01',
      };
      mockFetchOk(file);
      const result = await getFile(TOKEN, 'f1');
      expect(result).toEqual(file);
    });

    it('throws on 404', async () => {
      mockFetchError(404, 'Not found');
      await expect(getFile(TOKEN, 'missing')).rejects.toThrow('Drive API error (404)');
    });
  });

  describe('getFileContent', () => {
    it('returns file content as text', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve('{"key": "value"}'),
      });
      const result = await getFileContent(TOKEN, 'f1');
      expect(result).toBe('{"key": "value"}');
    });

    it('throws on expired token (401)', async () => {
      mockFetchError(401, 'Unauthorized');
      await expect(getFileContent(TOKEN, 'f1')).rejects.toThrow('Drive API error (401)');
    });

    it('refreshes a rejected token once and replays the failed request', async () => {
      const refresh = jest.fn().mockResolvedValue('fresh-access-token');
      registerAccessTokenRefresher(TOKEN, refresh);
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: false,
          status: 401,
          text: () => Promise.resolve('Unauthorized'),
        })
        .mockResolvedValueOnce({ ok: true, status: 200, text: () => Promise.resolve('content') });

      await expect(getFileContent(TOKEN, 'f1')).resolves.toBe('content');
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(
        new Headers((global.fetch as jest.Mock).mock.calls[1][1].headers).get('Authorization'),
      ).toBe('Bearer fresh-access-token');
    });

    it('shares one refresh across concurrent 401 responses', async () => {
      let resolveRefresh!: (token: string) => void;
      const refresh = jest.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveRefresh = resolve;
          }),
      );
      registerAccessTokenRefresher(TOKEN, refresh);
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: false,
          status: 401,
          text: () => Promise.resolve('Unauthorized'),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 401,
          text: () => Promise.resolve('Unauthorized'),
        })
        .mockResolvedValueOnce({ ok: true, status: 200, text: () => Promise.resolve('first') })
        .mockResolvedValueOnce({ ok: true, status: 200, text: () => Promise.resolve('second') });

      const first = getFileContent(TOKEN, 'first');
      const second = getFileContent(TOKEN, 'second');
      await Promise.resolve();
      await Promise.resolve();
      expect(refresh).toHaveBeenCalledTimes(1);

      resolveRefresh('fresh-access-token');
      await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
      expect(global.fetch).toHaveBeenCalledTimes(4);
      for (const [, init] of (global.fetch as jest.Mock).mock.calls.slice(2)) {
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fresh-access-token');
      }
    });

    it('fails instead of treating an unchanged rejected token as refreshed', async () => {
      registerAccessTokenRefresher(TOKEN, jest.fn().mockResolvedValue(TOKEN));
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: () => Promise.resolve('Unauthorized'),
      });

      await expect(getFileContent(TOKEN, 'f1')).rejects.toThrow(
        'Drive authentication could not be refreshed',
      );
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('returns the ETag required for conditional updates', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () => Promise.resolve('{"p1":{"modified":1000}}'),
        headers: { get: (name: string) => (name === 'etag' ? '"index-v1"' : null) },
      });

      await expect(getFileContentWithEtag(TOKEN, 'index-id')).resolves.toEqual({
        content: '{"p1":{"modified":1000}}',
        etag: '"index-v1"',
      });
    });
  });

  describe('createFile', () => {
    it('creates a file with multipart upload', async () => {
      const created = {
        id: 'new-id',
        name: 'test.json',
        mimeType: 'application/json',
        modifiedTime: '2026-01-01',
      };
      mockFetchOk(created);

      const result = await createFile(
        TOKEN,
        { name: 'test.json', mimeType: 'application/json' },
        '{"data": true}',
      );

      expect(result).toEqual(created);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('uploadType=multipart'),
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('uses Blob multipart parts on web rather than a joined request string', async () => {
      const originalDocument = globalThis.document;
      Object.defineProperty(globalThis, 'document', { configurable: true, value: {} });
      try {
        mockFetchOk({
          id: 'f1',
          name: 'test.json',
          mimeType: 'application/json',
          modifiedTime: '2026-01-01',
        });

        await createFile(TOKEN, { name: 'test.json' }, 'attachment-data');

        const call = (global.fetch as jest.Mock).mock.calls[0][1];
        const body = call.body;
        const boundary = call.headers['Content-Type'].match(
          /boundary=(---canto-[a-f0-9]+---)/,
        )?.[1];
        expect(body).toBeInstanceOf(Blob);
        await expect((body as Blob).text()).resolves.toBe(
          `--${boundary}\r\n` +
            'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
            '{"name":"test.json"}' +
            `\r\n--${boundary}\r\n` +
            'Content-Type: application/json\r\n\r\n' +
            'attachment-data' +
            `\r\n--${boundary}--`,
        );
      } finally {
        Object.defineProperty(globalThis, 'document', {
          configurable: true,
          value: originalDocument,
        });
      }
    });

    it('uses a unique boundary per request', async () => {
      mockFetchOk({
        id: 'f1',
        name: 'a.json',
        mimeType: 'application/json',
        modifiedTime: '2026-01-01',
      });
      mockFetchOk({
        id: 'f2',
        name: 'b.json',
        mimeType: 'application/json',
        modifiedTime: '2026-01-01',
      });

      await createFile(TOKEN, { name: 'a.json' }, 'content-a');
      await createFile(TOKEN, { name: 'b.json' }, 'content-b');

      const call1 = (global.fetch as jest.Mock).mock.calls[0][1];
      const call2 = (global.fetch as jest.Mock).mock.calls[1][1];
      const boundary1 = call1.headers['Content-Type'].match(
        /boundary=(---canto-[a-f0-9]+---)/,
      )?.[1];
      const boundary2 = call2.headers['Content-Type'].match(
        /boundary=(---canto-[a-f0-9]+---)/,
      )?.[1];

      expect(boundary1).toBeDefined();
      expect(boundary2).toBeDefined();
      expect(boundary1).not.toBe(boundary2);
    });
  });

  describe('updateFile', () => {
    it('updates a file with multipart upload', async () => {
      const updated = {
        id: 'f1',
        name: 'test.json',
        mimeType: 'application/json',
        modifiedTime: '2026-01-02',
      };
      mockFetchOk(updated);

      const result = await updateFile(TOKEN, 'f1', { name: 'test.json' }, '{"data": true}');

      expect(result).toEqual(updated);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('files/f1'),
        expect.objectContaining({ method: 'PATCH' }),
      );
    });

    it('sends an If-Match ETag for a conditional update', async () => {
      mockFetchOk({ id: 'f1', name: 'index.json', mimeType: 'application/json', modifiedTime: '' });

      await updateFile(TOKEN, 'f1', { name: 'index.json' }, '{}', undefined, '"index-v1"');

      expect(global.fetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ 'If-Match': '"index-v1"' }),
        }),
      );
    });
  });

  describe('deleteFile', () => {
    it('deletes a file', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, status: 204 });
      await deleteFile(TOKEN, 'f1');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('files/f1'),
        expect.objectContaining({ method: 'DELETE' }),
      );
    });

    it('does not throw on 404', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: () => Promise.resolve(''),
      });
      await expect(deleteFile(TOKEN, 'missing')).resolves.toBeUndefined();
    });

    it('throws on other errors', async () => {
      mockFetchError(500, 'Server error');
      await expect(deleteFile(TOKEN, 'f1')).rejects.toThrow(
        'Drive API error (500): Google Drive returned no usable error details',
      );
    });

    it('identifies a body-less deletion failure', async () => {
      mockFetchError(500);
      await expect(deleteFile(TOKEN, 'f1')).rejects.toThrow(
        'Drive API error (500): Google Drive returned no usable error details',
      );
    });
  });

  describe('fetchWithRetry network error retry', () => {
    beforeEach(() => {
      _setDriveRetryDelayForTests(undefined);
    });

    it('retries a transient Drive response and honours cancellation while waiting', async () => {
      const originalSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: () => void) => originalSetTimeout(fn, 0)) as typeof setTimeout;
      try {
        (global.fetch as jest.Mock)
          .mockResolvedValueOnce({
            ok: false,
            status: 429,
            headers: { get: () => '0' },
            text: () => Promise.resolve('busy'),
          })
          .mockResolvedValueOnce({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ files: [] })),
          });

        await expect(listFiles(TOKEN, "name = 'test'")).resolves.toEqual([]);
        expect(global.fetch).toHaveBeenCalledTimes(2);

        const controller = new AbortController();
        globalThis.setTimeout = (() => 1) as unknown as typeof setTimeout;
        (global.fetch as jest.Mock).mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: { get: () => '60' },
          text: () => Promise.resolve('busy'),
        });
        const pending = listFiles(TOKEN, "name = 'test'", 'drive', controller.signal);
        await Promise.resolve();
        await Promise.resolve();
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      } finally {
        globalThis.setTimeout = originalSetTimeout;
      }
    });

    it('retries on network error (fetch throws) and succeeds', async () => {
      // Speed up the 1s retry delay
      const origSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: () => void) => origSetTimeout(fn, 0)) as typeof setTimeout;

      // First call throws (network error), second call succeeds
      (global.fetch as jest.Mock)
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ files: [] })),
        });

      const result = await listFiles(TOKEN, "name = 'test'");
      expect(result).toEqual([]);
      expect(global.fetch).toHaveBeenCalledTimes(2);

      globalThis.setTimeout = origSetTimeout;
    });
  });

  describe('error diagnostics', () => {
    it('does not leak response body in error messages', async () => {
      mockFetchError(403, 'insufficient permissions for this file');
      await expect(listFiles(TOKEN, "name = 'test'")).rejects.toThrow('Drive API error (403)');
      // Verify the sensitive body text is NOT in the error
      mockFetchError(403, 'secret-token-leaked');
      try {
        await listFiles(TOKEN, "name = 'test'");
      } catch (err) {
        expect((err as Error).message).not.toContain('secret-token-leaked');
      }
    });

    it('handles empty response body gracefully (e.g. 204-like)', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () => Promise.resolve(''),
      });

      const result = await updateFile(TOKEN, 'f1', { name: 'test.json' }, '[]');
      expect(result).toEqual({});
    });

    it('throws diagnostic error when response is OK but not valid JSON', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: 'https://www.googleapis.com/drive/v3/files',
        text: () => Promise.resolve('<!DOCTYPE html><html>login required</html>'),
      });

      await expect(listFiles(TOKEN, "name = 'test'")).rejects.toThrow('invalid JSON response');
    });

    it('does not leak response content in JSON parse errors', async () => {
      const htmlResponse = '<html>' + 'x'.repeat(300) + '</html>';
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: 'https://example.com',
        text: () => Promise.resolve(htmlResponse),
      });

      await expect(listFiles(TOKEN, "name = 'test'")).rejects.toThrow(
        expect.objectContaining({
          message: expect.not.stringContaining('<html>'),
        }),
      );
    });
  });

  it('tolerates a listing response without a files field', async () => {
    mockFetchOk({});
    await expect(listFiles(TOKEN, "name = 'test'")).resolves.toEqual([]);
  });

  it('honours explicit parents metadata on multipart create', async () => {
    mockFetchOk({ id: 'f1', name: 'test.json', mimeType: 'application/json' });

    await createFile(
      TOKEN,
      { name: 'test.json', mimeType: 'application/json', parents: ['folder-1'] },
      '{"data":true}',
    );

    const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string | Blob;
    const text = typeof body === 'string' ? body : await (body as Blob).text();
    expect(text).toContain('folder-1');
  });

  it('rejects an already-cancelled request without reaching the network', async () => {
    const controller = new AbortController();
    controller.abort();
    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Network error'));

    await expect(listFiles(TOKEN, "name = 'test'", 'drive', controller.signal)).rejects.toThrow(
      'Sync cancelled',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('propagates a network error without retrying once the request is cancelled mid-flight', async () => {
    const controller = new AbortController();
    (global.fetch as jest.Mock).mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('Network error');
    });

    await expect(listFiles(TOKEN, "name = 'test'", 'drive', controller.signal)).rejects.toThrow(
      'Network error',
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
