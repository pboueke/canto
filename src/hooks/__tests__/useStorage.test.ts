import { renderHook, act, waitFor } from '@testing-library/react-native';
import type { Attachment, JournalContent, Page, Journal } from 'canto-data';
import type { LocalStore } from '@/lib/storage';
import { DEFAULT_JOURNAL_SETTINGS } from 'canto-data';

// ---------------------------------------------------------------------------
// Mock store
// ---------------------------------------------------------------------------
const mockStore = {
  initialize: jest.fn().mockResolvedValue(undefined),
  listJournals: jest.fn().mockResolvedValue([]),
  getJournal: jest.fn().mockResolvedValue(null),
  getJournalOverview: jest.fn().mockResolvedValue(null),
  saveJournal: jest.fn().mockResolvedValue(undefined),
  saveJournalMetadata: jest.fn().mockResolvedValue(undefined),
  deleteJournal: jest.fn().mockResolvedValue(undefined),
  getPage: jest.fn().mockResolvedValue(null),
  savePage: jest.fn().mockResolvedValue(undefined),
  deletePage: jest.fn().mockResolvedValue(undefined),
  saveAttachment: jest.fn().mockResolvedValue('attachments/a1.jpg'),
  getAttachment: jest.fn().mockResolvedValue('base64data'),
  deleteAttachment: jest.fn().mockResolvedValue(undefined),
  reencryptJournal: jest.fn().mockResolvedValue(undefined),
  reencryptAll: jest.fn().mockResolvedValue(undefined),
};

const mockEncryptionService = {
  encrypt: jest.fn((d: string) => Promise.resolve(`enc:${d}`)),
  decrypt: jest.fn((d: string) => Promise.resolve(d.replace('enc:', ''))),
  encryptWithPassword: jest.fn(),
  decryptWithPassword: jest.fn(),
  generateSalt: jest.fn(() => new Uint8Array(16)),
  clearSession: jest.fn(),
};
const mockMaterializeAttachmentDisplay = jest.fn();

jest.mock('@/lib/storage', () => ({
  createLocalStore: jest.fn(() => mockStore),
}));

jest.mock('@/lib/encryption', () => ({
  createEncryptionService: jest.fn(() => mockEncryptionService),
}));

jest.mock('@/lib/attachment-display', () => ({
  materializeAttachmentDisplay: (...args: unknown[]) => mockMaterializeAttachmentDisplay(...args),
}));

const mockEnsureDeviceKeyBootstrap = jest.fn();
jest.mock('@/lib/storage/bootstrap', () => ({
  ensureDeviceKeyBootstrap: (...args: unknown[]) => mockEnsureDeviceKeyBootstrap(...args),
}));

import {
  useJournals,
  useJournalOverview,
  usePage,
  useSavePage,
  useCreateJournal,
  useCreatePage,
  useDeletePage,
  useDeleteJournal,
  useSaveJournal,
  useJournalTags,
  useAttachment,
  getEncryptionService,
  getLocalStore,
  tryLoadJournal,
  tryLoadJournalOverview,
  finalizeCompletedDeviceKeyRotationIfReady,
  invalidateJournalOverview,
  verifyJournalKey,
  saveDraft,
  getDraft,
  deleteDraft,
  listDrafts,
} from '../useStorage';

beforeEach(() => {
  jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeJournal(id = 'j1'): Journal {
  return {
    id,
    title: 'Test',
    icon: '📖',
    date: '2026-01-01T00:00:00Z',
    secure: false,
    salt: 'dGVzdHNhbHQ=',
  };
}

function makeJournalContent(id = 'j1'): JournalContent {
  return {
    ...makeJournal(id),
    pages: [],
    settings: { ...DEFAULT_JOURNAL_SETTINGS },
    version: 1,
  };
}

function makePage(id = 'p1'): Page {
  return {
    id,
    text: 'Hello',
    date: '2026-01-01T00:00:00Z',
    tags: [],
    files: [],
    images: [],
    comments: [],
    modified: Date.now(),
    deleted: false,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('getEncryptionService', () => {
  it('returns the encryption service singleton', () => {
    const svc = getEncryptionService();
    expect(svc).toBe(mockEncryptionService);
  });
});

describe('getLocalStore', () => {
  it('initializes and returns the store', async () => {
    const store = await getLocalStore();
    expect(mockStore.initialize).toHaveBeenCalled();
    expect(store).toBe(mockStore);
  });
});

describe('device-key bootstrap gate wiring', () => {
  // Fresh module registry per test: the cached initPromise from other tests
  // must not hide whether the gate ran for this initialization.
  beforeEach(() => {
    jest.resetModules();
    jest.doMock('@/lib/storage', () => ({
      createLocalStore: jest.fn(() => mockStore),
    }));
    jest.doMock('@/lib/encryption', () => ({
      createEncryptionService: jest.fn(() => mockEncryptionService),
    }));
    jest.doMock('@/lib/storage/bootstrap', () => ({
      ensureDeviceKeyBootstrap: (...args: unknown[]) => mockEnsureDeviceKeyBootstrap(...args),
    }));
    mockEnsureDeviceKeyBootstrap.mockReset();
    mockEnsureDeviceKeyBootstrap.mockResolvedValue(undefined);
    mockStore.initialize.mockClear();
  });

  it('runs the device-key bootstrap gate before any initialization', async () => {
    const { getLocalStore } = require('../useStorage');
    const store = await getLocalStore();
    expect(mockEnsureDeviceKeyBootstrap).toHaveBeenCalledTimes(1);
    expect(mockEnsureDeviceKeyBootstrap).toHaveBeenCalledWith(mockStore);
    expect(mockStore.initialize).toHaveBeenCalled();
    expect(store).toBe(mockStore);
  });

  it('never exposes storage when the bootstrap gate reports DEVICE_KEY_UNAVAILABLE', async () => {
    mockEnsureDeviceKeyBootstrap.mockRejectedValueOnce(
      new Error('A device key is missing while encrypted Canto data exists'),
    );
    const { getLocalStore } = require('../useStorage');
    await expect(getLocalStore()).rejects.toThrow('device key is missing');
    expect(mockStore.initialize).not.toHaveBeenCalled();
  });
});

describe('finalizeCompletedDeviceKeyRotationIfReady', () => {
  it('keeps the previous key when LocalStore has not durably committed data', async () => {
    const store = {
      hasCompletedDeviceKeyRotation: jest.fn().mockResolvedValue(false),
      clearCompletedDeviceKeyRotation: jest.fn(),
    } as unknown as LocalStore;

    await finalizeCompletedDeviceKeyRotationIfReady(store);

    expect(store.clearCompletedDeviceKeyRotation).not.toHaveBeenCalled();
  });

  it('clears the durable completion proof only after finalizing the key', async () => {
    const store = {
      hasCompletedDeviceKeyRotation: jest.fn().mockResolvedValue(true),
      clearCompletedDeviceKeyRotation: jest.fn().mockResolvedValue(undefined),
    } as unknown as LocalStore;

    const encryption = { clearSession: jest.fn() };
    await finalizeCompletedDeviceKeyRotationIfReady(store, encryption);

    expect(store.clearCompletedDeviceKeyRotation).toHaveBeenCalledTimes(1);
    // A rollback or finalization changes the durable key; drop any cached one.
    expect(encryption.clearSession).toHaveBeenCalledTimes(1);
  });
});

describe('tryLoadJournal', () => {
  it('returns journal content', async () => {
    const jc = makeJournalContent();
    mockStore.getJournal.mockResolvedValueOnce(jc);
    const result = await tryLoadJournal('j1');
    expect(result).toBe(jc);
  });

  it('passes derived key through', async () => {
    const key = new Uint8Array([1, 2, 3]);
    await tryLoadJournal('j1', key);
    expect(mockStore.getJournal).toHaveBeenCalledWith('j1', key);
  });
});

describe('tryLoadJournalOverview', () => {
  it('validates access through the catalog without loading every page', async () => {
    const key = new Uint8Array([1, 2, 3]);
    const overview = {
      metadata: {
        ...makeJournal(),
        settings: { ...DEFAULT_JOURNAL_SETTINGS },
        version: 1,
      },
      pages: [makePage('p1'), makePage('p2')],
      tags: [],
      latestModified: 0,
    };
    mockStore.getJournalOverview.mockResolvedValueOnce(overview);

    await expect(tryLoadJournalOverview('j1', key)).resolves.toBe(overview);

    expect(mockStore.getJournalOverview).toHaveBeenCalledWith(
      'j1',
      key,
      expect.objectContaining({ onRebuildProgress: undefined }),
    );
    expect(mockStore.getJournal).not.toHaveBeenCalled();
    expect(mockStore.getPage).not.toHaveBeenCalled();
  });

  it('preserves catalog decryption failures for the unlock UI to handle', async () => {
    mockStore.getJournalOverview.mockRejectedValueOnce(new Error('Wrong password'));

    await expect(tryLoadJournalOverview('j1', new Uint8Array([1]))).rejects.toThrow(
      'Wrong password',
    );
    expect(mockStore.getJournal).not.toHaveBeenCalled();
  });

  it('fails explicitly when an older storage adapter has no overview API', async () => {
    const overviewReader = mockStore.getJournalOverview;
    mockStore.getJournalOverview = undefined as never;

    try {
      await expect(tryLoadJournalOverview('j1')).rejects.toThrow(
        'Local storage does not support journal overview reads',
      );
    } finally {
      mockStore.getJournalOverview = overviewReader;
    }
  });
});

describe('useJournals', () => {
  it('loads journals on mount', async () => {
    const journals = [makeJournal('j1'), makeJournal('j2')];
    mockStore.listJournals.mockResolvedValueOnce(journals);

    const { result } = renderHook(() => useJournals());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.journals).toEqual(journals);
    expect(result.current.error).toBeNull();
  });

  it('sets error on failure', async () => {
    mockStore.listJournals.mockRejectedValueOnce(new Error('fail'));

    const { result } = renderHook(() => useJournals());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error?.message).toBe('fail');
  });

  it('refresh reloads journals', async () => {
    mockStore.listJournals.mockResolvedValueOnce([]);
    const { result } = renderHook(() => useJournals());
    await waitFor(() => expect(result.current.loading).toBe(false));

    mockStore.listJournals.mockResolvedValueOnce([makeJournal()]);
    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.journals).toHaveLength(1);
  });
});

describe('useJournalOverview', () => {
  it('loads the catalog-backed overview without calling getJournal', async () => {
    const overview = {
      metadata: { ...makeJournal(), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 1 },
      pages: [],
      tags: [],
      latestModified: 0,
    };
    mockStore.getJournalOverview.mockResolvedValueOnce(overview);

    const { result } = renderHook(() => useJournalOverview('j1'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.overview).toEqual(overview);
    expect(mockStore.getJournalOverview).toHaveBeenCalledWith(
      'j1',
      undefined,
      expect.objectContaining({ onRebuildProgress: expect.any(Function) }),
    );
    expect(mockStore.getJournal).not.toHaveBeenCalled();
  });

  it('never reports a settled empty overview while reloading under a new key', async () => {
    // Removing or changing a password swaps the journal key. The result read
    // under the old key is hidden at once; reporting `loading: false` with no
    // overview in that render made JournalScreen redirect home (device finding).
    const overview = {
      metadata: { ...makeJournal(), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 1 },
      pages: [],
      tags: [],
      latestModified: 0,
    };
    mockStore.getJournalOverview.mockResolvedValueOnce(overview);
    const keyA = new Uint8Array(32).fill(1);
    const keyB = new Uint8Array(32).fill(2);
    const renders: { loading: boolean; hasOverview: boolean }[] = [];
    const { result, rerender } = renderHook(
      ({ key }: { key: Uint8Array }) => {
        const value = useJournalOverview('j1', key);
        renders.push({ loading: value.loading, hasOverview: !!value.overview });
        return value;
      },
      { initialProps: { key: keyA } },
    );
    await waitFor(() => expect(result.current.overview).toEqual(overview));

    let resolveReload!: (value: typeof overview) => void;
    mockStore.getJournalOverview.mockReturnValueOnce(
      new Promise<typeof overview>((resolve) => {
        resolveReload = resolve;
      }),
    );
    renders.length = 0;
    rerender({ key: keyB });

    expect(renders.filter((r) => !r.loading && !r.hasOverview)).toEqual([]);
    await act(async () => {
      resolveReload(overview);
    });
    expect(result.current).toEqual(expect.objectContaining({ loading: false, overview }));
  });

  it('settles with the error when a reload under a new key fails', async () => {
    const overview = {
      metadata: { ...makeJournal(), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 1 },
      pages: [],
      tags: [],
      latestModified: 0,
    };
    mockStore.getJournalOverview.mockResolvedValueOnce(overview);
    const { result, rerender } = renderHook(
      ({ key }: { key: Uint8Array }) => useJournalOverview('j1', key),
      { initialProps: { key: new Uint8Array(32).fill(1) } },
    );
    await waitFor(() => expect(result.current.overview).toEqual(overview));

    mockStore.getJournalOverview.mockRejectedValueOnce(new Error('unreadable'));
    rerender({ key: new Uint8Array(32).fill(2) });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.overview).toBeNull();
    expect(result.current.error?.message).toBe('unreadable');
  });

  it('refreshes only when its journal is invalidated', async () => {
    const overview = {
      metadata: { ...makeJournal(), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 1 },
      pages: [],
      tags: [],
      latestModified: 0,
    };
    mockStore.getJournalOverview.mockResolvedValue(overview);

    const { result } = renderHook(() => useJournalOverview('j1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      invalidateJournalOverview('j2');
    });
    expect(mockStore.getJournalOverview).toHaveBeenCalledTimes(1);

    await act(async () => {
      invalidateJournalOverview('j1');
    });
    await waitFor(() => expect(mockStore.getJournalOverview).toHaveBeenCalledTimes(2));
    expect(mockStore.getJournal).not.toHaveBeenCalled();
  });

  it('does not let a stale overview request overwrite a newer journal selection', async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const second = {
      metadata: { ...makeJournal('j2'), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 1 },
      pages: [],
      tags: [],
      latestModified: 0,
    };
    mockStore.getJournalOverview.mockReturnValueOnce(first).mockResolvedValueOnce(second);

    let selectedId = 'j1';
    const { result, rerender } = renderHook(() => useJournalOverview(selectedId));
    selectedId = 'j2';
    rerender({});
    await waitFor(() => expect(result.current.overview).toEqual(second));

    await act(async () => {
      resolveFirst?.({
        metadata: { ...makeJournal('j1'), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 1 },
        pages: [],
        tags: [],
        latestModified: 0,
      });
    });
    expect(result.current.overview).toEqual(second);
  });

  it('shares one in-flight catalog read between consumers of the same journal', async () => {
    let resolveOverview: ((value: unknown) => void) | undefined;
    mockStore.getJournalOverview.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOverview = resolve;
      }),
    );

    const { result } = renderHook(() => ({
      first: useJournalOverview('j1'),
      second: useJournalOverview('j1'),
    }));
    await waitFor(() => expect(mockStore.getJournalOverview).toHaveBeenCalledTimes(1));

    const overview = {
      metadata: { ...makeJournal('j1'), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 1 },
      pages: [],
      tags: [],
      latestModified: 0,
    };
    await act(async () => resolveOverview?.(overview));
    await waitFor(() => expect(result.current.first.overview).toEqual(overview));
    expect(result.current.second.overview).toEqual(overview);
  });

  it('starts a fresh catalog read when refreshing while an earlier read is pending', async () => {
    let resolveInitial: ((value: unknown) => void) | undefined;
    let resolveRefresh: ((value: unknown) => void) | undefined;
    const initial = new Promise((resolve) => {
      resolveInitial = resolve;
    });
    const refreshed = new Promise((resolve) => {
      resolveRefresh = resolve;
    });
    const refreshedOverview = {
      metadata: { ...makeJournal('j1'), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 2 },
      pages: [],
      tags: ['fresh'],
      latestModified: 1,
    };
    mockStore.getJournalOverview.mockReturnValueOnce(initial).mockReturnValueOnce(refreshed);

    const { result } = renderHook(() => useJournalOverview('j1'));
    await waitFor(() => expect(mockStore.getJournalOverview).toHaveBeenCalledTimes(1));

    let refresh!: Promise<unknown>;
    await act(async () => {
      refresh = result.current.refresh();
    });
    await waitFor(() => expect(mockStore.getJournalOverview).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveRefresh?.(refreshedOverview);
      await refresh;
    });
    await act(async () => {
      resolveInitial?.({ ...refreshedOverview, tags: ['stale'] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(result.current.overview).toEqual(refreshedOverview);
  });

  it('does not surface an error from a stale catalog read', async () => {
    let rejectInitial: ((error: Error) => void) | undefined;
    const initial = new Promise((_, reject) => {
      rejectInitial = reject;
    });
    const refreshedOverview = {
      metadata: { ...makeJournal('j1'), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 2 },
      pages: [],
      tags: ['fresh'],
      latestModified: 1,
    };
    mockStore.getJournalOverview
      .mockReturnValueOnce(initial)
      .mockResolvedValueOnce(refreshedOverview);

    const { result } = renderHook(() => useJournalOverview('j1'));
    await waitFor(() => expect(mockStore.getJournalOverview).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      rejectInitial?.(new Error('stale read failed'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(result.current).toMatchObject({
      overview: refreshedOverview,
      error: null,
      status: 'ready',
    });
  });

  it('ignores rebuild progress reported by a stale catalog read', async () => {
    let resolveInitial: ((value: unknown) => void) | undefined;
    let initialProgress: ((progress: { current: number; total: number }) => void) | undefined;
    const initial = new Promise((resolve) => {
      resolveInitial = resolve;
    });
    const refreshedOverview = {
      metadata: { ...makeJournal('j1'), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 2 },
      pages: [],
      tags: ['fresh'],
      latestModified: 1,
    };
    mockStore.getJournalOverview
      .mockImplementationOnce(async (_id, _key, options) => {
        initialProgress = options?.onRebuildProgress;
        return initial;
      })
      .mockResolvedValueOnce(refreshedOverview);

    const { result } = renderHook(() => useJournalOverview('j1'));
    await waitFor(() => expect(initialProgress).toBeDefined());
    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      initialProgress?.({ current: 1, total: 2 });
    });
    expect(result.current).toMatchObject({ status: 'ready', migrationProgress: null });

    await act(async () => {
      resolveInitial?.(refreshedOverview);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it('exposes page-count progress while a legacy catalog is rebuilding', async () => {
    let resolveOverview: ((value: unknown) => void) | undefined;
    mockStore.getJournalOverview.mockImplementationOnce(async (_id, _key, options) => {
      options?.onRebuildProgress?.({ current: 0, total: 2 });
      options?.onRebuildProgress?.({ current: 1, total: 2 });
      return new Promise((resolve) => {
        resolveOverview = resolve;
      });
    });
    const { result } = renderHook(() => useJournalOverview('j1'));

    await waitFor(() =>
      expect(result.current).toMatchObject({
        status: 'migrating',
        migrationProgress: { current: 1, total: 2 },
      }),
    );
    await act(async () =>
      resolveOverview?.({
        metadata: { ...makeJournal('j1'), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 1 },
        pages: [],
        tags: [],
        latestModified: 0,
      }),
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.migrationProgress).toBeNull();
  });
});

describe('usePage', () => {
  it('loads page by id', async () => {
    const page = makePage();
    mockStore.getPage.mockResolvedValueOnce(page);

    const { result } = renderHook(() => usePage('j1', 'p1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.page).toEqual(page);
  });

  it('handles missing journalId', async () => {
    const { result } = renderHook(() => usePage(undefined, 'p1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.page).toBeNull();
  });

  it('handles missing pageId', async () => {
    const { result } = renderHook(() => usePage('j1', undefined));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.page).toBeNull();
  });

  it('sets error on failure', async () => {
    mockStore.getPage.mockRejectedValueOnce(new Error('bad'));
    const { result } = renderHook(() => usePage('j1', 'p1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error?.message).toBe('bad');
  });
});

describe('useSavePage', () => {
  it('saves a page', async () => {
    const page = makePage();
    const { result } = renderHook(() => useSavePage('j1'));

    await act(async () => {
      await result.current.save(page);
    });

    expect(mockStore.savePage).toHaveBeenCalledWith('j1', page, undefined);
    expect(result.current.saving).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('does nothing without journalId', async () => {
    const { result } = renderHook(() => useSavePage(undefined));
    await act(async () => {
      await result.current.save(makePage());
    });
    expect(mockStore.savePage).not.toHaveBeenCalled();
  });

  it('sets error on failure', async () => {
    mockStore.savePage.mockRejectedValueOnce(new Error('save fail'));
    const { result } = renderHook(() => useSavePage('j1'));

    let thrown: Error | undefined;
    await act(async () => {
      try {
        await result.current.save(makePage());
      } catch (e) {
        thrown = e as Error;
      }
    });
    expect(thrown?.message).toBe('save fail');
    expect(result.current.error?.message).toBe('save fail');
  });
});

describe('useCreateJournal', () => {
  it('creates a journal and returns its id', async () => {
    const { result } = renderHook(() => useCreateJournal());

    let journalId: string | undefined;
    await act(async () => {
      journalId = await result.current.create({
        title: 'My Journal',
        icon: '📔',
      });
    });

    expect(journalId).toBeDefined();
    expect(mockStore.saveJournal).toHaveBeenCalled();
    const savedJournal = mockStore.saveJournal.mock.calls[0][0] as JournalContent;
    expect(savedJournal.title).toBe('My Journal');
    expect(savedJournal.secure).toBe(false);
  });

  it('creates a password-protected journal with deriveAndCache', async () => {
    const derivedKey = new Uint8Array(32);
    const deriveAndCache = jest.fn().mockResolvedValue(derivedKey);

    const { result } = renderHook(() => useCreateJournal());

    await act(async () => {
      await result.current.create(
        { title: 'Secure', icon: '🔒', password: 'test123', kdfIterations: 600000 },
        deriveAndCache,
      );
    });

    expect(deriveAndCache).toHaveBeenCalled();
    const savedJournal = mockStore.saveJournal.mock.calls[0][0] as JournalContent;
    expect(savedJournal.secure).toBe(true);
    expect(savedJournal.kdfIterations).toBe(600000);
    expect(mockStore.saveJournal.mock.calls[0][1]).toBe(derivedKey);
  });

  it('uses an empty password when deriving the key for an unprotected journal', async () => {
    const deriveAndCache = jest.fn().mockResolvedValue(new Uint8Array(32));
    const { result } = renderHook(() => useCreateJournal());

    await act(async () => {
      await result.current.create({ title: 'Device-protected', icon: 'book' }, deriveAndCache);
    });

    expect(deriveAndCache).toHaveBeenCalledWith(
      expect.any(String),
      '',
      expect.any(String),
      undefined,
    );
  });

  it('sets error on failure', async () => {
    mockStore.saveJournal.mockRejectedValueOnce(new Error('create fail'));
    const { result } = renderHook(() => useCreateJournal());

    let thrown: Error | undefined;
    await act(async () => {
      try {
        await result.current.create({ title: 'Fail', icon: '❌' });
      } catch (e) {
        thrown = e as Error;
      }
    });
    expect(thrown?.message).toBe('create fail');
    expect(result.current.error?.message).toBe('create fail');
  });
});

describe('useCreatePage', () => {
  it('creates a page and returns its id', async () => {
    const { result } = renderHook(() => useCreatePage('j1'));

    let pageId: string | null = null;
    await act(async () => {
      pageId = await result.current.create();
    });

    expect(pageId).toBeDefined();
    expect(mockStore.savePage).toHaveBeenCalled();
    const savedPage = mockStore.savePage.mock.calls[0][1] as Page;
    expect(savedPage.text).toBe('');
    expect(savedPage.deleted).toBe(false);
  });

  it('returns null without journalId', async () => {
    const { result } = renderHook(() => useCreatePage(undefined));

    let pageId: string | null = null;
    await act(async () => {
      pageId = await result.current.create();
    });

    expect(pageId).toBeNull();
    expect(mockStore.savePage).not.toHaveBeenCalled();
  });

  it('sets error on failure', async () => {
    mockStore.savePage.mockRejectedValueOnce(new Error('page fail'));
    const { result } = renderHook(() => useCreatePage('j1'));

    let thrown: Error | undefined;
    await act(async () => {
      try {
        await result.current.create();
      } catch (e) {
        thrown = e as Error;
      }
    });
    expect(thrown?.message).toBe('page fail');
    expect(result.current.error?.message).toBe('page fail');
  });
});

describe('useDeletePage', () => {
  it('soft-deletes a page', async () => {
    const { result } = renderHook(() => useDeletePage('j1'));

    await act(async () => {
      await result.current.deletePage('p1');
    });

    expect(mockStore.deletePage).toHaveBeenCalledWith('j1', 'p1', undefined);
  });

  it('does nothing without journalId', async () => {
    const { result } = renderHook(() => useDeletePage(undefined));
    await act(async () => {
      await result.current.deletePage('p1');
    });
    expect(mockStore.deletePage).not.toHaveBeenCalled();
  });

  it('sets error on failure', async () => {
    mockStore.deletePage.mockRejectedValueOnce(new Error('delete fail'));
    const { result } = renderHook(() => useDeletePage('j1'));

    let thrown: Error | undefined;
    await act(async () => {
      try {
        await result.current.deletePage('p1');
      } catch (e) {
        thrown = e as Error;
      }
    });
    expect(thrown?.message).toBe('delete fail');
    expect(result.current.error?.message).toBe('delete fail');
  });
});

describe('useDeleteJournal', () => {
  it('deletes a journal', async () => {
    const { result } = renderHook(() => useDeleteJournal());

    await act(async () => {
      await result.current.deleteJournal('j1');
    });

    expect(mockStore.deleteJournal).toHaveBeenCalledWith('j1');
  });

  it('sets error on failure', async () => {
    mockStore.deleteJournal.mockRejectedValueOnce(new Error('del fail'));
    const { result } = renderHook(() => useDeleteJournal());

    let thrown: Error | undefined;
    await act(async () => {
      try {
        await result.current.deleteJournal('j1');
      } catch (e) {
        thrown = e as Error;
      }
    });
    expect(thrown?.message).toBe('del fail');
    expect(result.current.error?.message).toBe('del fail');
  });
});

describe('useSaveJournal', () => {
  it('saves a journal', async () => {
    const jc = makeJournalContent();
    const { result } = renderHook(() => useSaveJournal());

    await act(async () => {
      await result.current.saveJournal(jc);
    });

    expect(mockStore.saveJournal).toHaveBeenCalledWith(jc, undefined);
  });

  it('passes derivedKey', async () => {
    const jc = makeJournalContent();
    const key = new Uint8Array([1, 2, 3]);
    const { result } = renderHook(() => useSaveJournal());

    await act(async () => {
      await result.current.saveJournal(jc, key);
    });

    expect(mockStore.saveJournal).toHaveBeenCalledWith(jc, key);
  });

  it('saves metadata without loading or rewriting pages', async () => {
    const metadata = { ...makeJournalContent() } as Partial<JournalContent>;
    delete metadata.pages;
    const { result } = renderHook(() => useSaveJournal());

    await act(async () => {
      await result.current.saveJournalMetadata(metadata as Omit<JournalContent, 'pages'>);
    });

    expect(mockStore.saveJournalMetadata).toHaveBeenCalledWith(metadata, undefined);
    expect(mockStore.getJournal).not.toHaveBeenCalled();
    expect(mockStore.saveJournal).not.toHaveBeenCalled();
  });

  it('preserves pages through the compatibility fallback when metadata-only writes are unavailable', async () => {
    const metadata = { ...makeJournalContent() } as Partial<JournalContent>;
    delete metadata.pages;
    const existing = { ...makeJournalContent(), pages: [makePage('preserved-page')] };
    const metadataWriter = mockStore.saveJournalMetadata;
    (
      mockStore as { saveJournalMetadata?: typeof mockStore.saveJournalMetadata }
    ).saveJournalMetadata = undefined;
    mockStore.getJournal.mockResolvedValueOnce(existing);
    const { result } = renderHook(() => useSaveJournal());
    try {
      await act(async () => {
        await result.current.saveJournalMetadata(metadata as Omit<JournalContent, 'pages'>);
      });
      expect(mockStore.saveJournal).toHaveBeenCalledWith(
        expect.objectContaining({ pages: existing.pages }),
        undefined,
      );
    } finally {
      mockStore.saveJournalMetadata = metadataWriter;
    }
  });

  it('reports a missing journal from the metadata compatibility fallback', async () => {
    const metadata = { ...makeJournalContent() } as Partial<JournalContent>;
    delete metadata.pages;
    const metadataWriter = mockStore.saveJournalMetadata;
    (
      mockStore as { saveJournalMetadata?: typeof mockStore.saveJournalMetadata }
    ).saveJournalMetadata = undefined;
    mockStore.getJournal.mockResolvedValueOnce(null);
    const { result } = renderHook(() => useSaveJournal());
    try {
      let thrown: Error | undefined;
      await act(async () => {
        try {
          await result.current.saveJournalMetadata(metadata as Omit<JournalContent, 'pages'>);
        } catch (error) {
          thrown = error as Error;
        }
      });
      expect(thrown?.message).toBe('Journal not found: j1');
      expect(result.current.error?.message).toBe('Journal not found: j1');
    } finally {
      mockStore.saveJournalMetadata = metadataWriter;
    }
  });

  it('sets error on failure', async () => {
    mockStore.saveJournal.mockRejectedValueOnce(new Error('save fail'));
    const { result } = renderHook(() => useSaveJournal());

    let thrown: Error | undefined;
    await act(async () => {
      try {
        await result.current.saveJournal(makeJournalContent());
      } catch (e) {
        thrown = e as Error;
      }
    });
    expect(thrown?.message).toBe('save fail');
    expect(result.current.error?.message).toBe('save fail');
  });
});

describe('useJournalTags', () => {
  it('returns catalog tags without calling getJournal', async () => {
    mockStore.getJournalOverview.mockResolvedValueOnce({
      metadata: { ...makeJournal(), settings: { ...DEFAULT_JOURNAL_SETTINGS }, version: 1 },
      pages: [],
      tags: ['personal', 'travel', 'work'],
      latestModified: 0,
    });

    const { result } = renderHook(() => useJournalTags('j1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.tags).toEqual(['personal', 'travel', 'work']);
    expect(mockStore.getJournal).not.toHaveBeenCalled();
  });

  it('returns empty for undefined journalId', async () => {
    const { result } = renderHook(() => useJournalTags(undefined));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.tags).toEqual([]);
  });

  it('returns empty on overview error', async () => {
    mockStore.getJournalOverview.mockRejectedValueOnce(new Error('oops'));
    const { result } = renderHook(() => useJournalTags('j1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.tags).toEqual([]);
  });
});

describe('useAttachment', () => {
  it('saves an attachment', async () => {
    const attachment = {
      id: 'a1',
      path: '',
      name: 'photo.jpg',
      type: 'image' as const,
      encrypted: false,
      deleted: false,
    };
    const { result } = renderHook(() => useAttachment());

    let path: string | undefined;
    await act(async () => {
      path = await result.current.saveAttachment('j1', 'p1', attachment, 'base64data');
    });

    expect(path).toBe('attachments/a1.jpg');
    expect(mockStore.saveAttachment).toHaveBeenCalledWith(
      'j1',
      'p1',
      attachment,
      'base64data',
      undefined,
    );
  });

  it('passes derivedKey for encrypted attachments', async () => {
    const key = new Uint8Array([1, 2]);
    const attachment = {
      id: 'a1',
      path: '',
      name: 'photo.jpg',
      type: 'image' as const,
      encrypted: true,
      deleted: false,
    };
    const { result } = renderHook(() => useAttachment(key));

    await act(async () => {
      await result.current.saveAttachment('j1', 'p1', attachment, 'base64data');
    });

    expect(mockStore.saveAttachment).toHaveBeenCalledWith(
      'j1',
      'p1',
      attachment,
      'base64data',
      key,
    );
  });

  it('uses device encryption when an encrypted attachment has no active journal key', async () => {
    const attachment = {
      id: 'a1',
      path: '',
      name: 'photo.jpg',
      type: 'image' as const,
      encrypted: true,
      deleted: false,
    };
    const { result } = renderHook(() => useAttachment());

    await act(async () => {
      await result.current.saveAttachment('j1', 'p1', attachment, 'base64data');
      await result.current.getAttachment('path/to/file', true);
    });

    expect(mockStore.saveAttachment).toHaveBeenLastCalledWith(
      'j1',
      'p1',
      attachment,
      'base64data',
      undefined,
    );
    expect(mockStore.getAttachment).toHaveBeenLastCalledWith('path/to/file', undefined);
  });

  it('gets an attachment', async () => {
    const { result } = renderHook(() => useAttachment());

    let data: string | null = null;
    await act(async () => {
      data = await result.current.getAttachment('path/to/file', false);
    });

    expect(data).toBe('base64data');
    expect(mockStore.getAttachment).toHaveBeenCalledWith('path/to/file', undefined);
  });

  it('deletes an attachment', async () => {
    const { result } = renderHook(() => useAttachment());

    await act(async () => {
      await result.current.deleteAttachment('path/to/file');
    });

    expect(mockStore.deleteAttachment).toHaveBeenCalledWith('path/to/file');
  });

  it('fails explicitly when the active store cannot ingest chunk streams', async () => {
    const attachment = {
      id: 'stream',
      path: '',
      name: 'stream.bin',
      type: 'file' as const,
      encrypted: false,
      deleted: false,
    };
    const { result } = renderHook(() => useAttachment());

    await expect(
      result.current.saveAttachmentStream(
        'j1',
        'p1',
        attachment,
        (async function* () {
          yield new Uint8Array([1]);
        })(),
      ),
    ).rejects.toThrow('Chunked attachment ingestion is unavailable');
  });

  it('forwards chunk streams and encryption keys to stores that support ingestion', async () => {
    const key = new Uint8Array([1]);
    const attachment = {
      id: 'stream',
      path: '',
      name: 'stream.bin',
      type: 'file' as const,
      encrypted: true,
      deleted: false,
    };
    const chunks = (async function* () {
      yield new Uint8Array([1]);
    })();
    const saveAttachmentStream = jest.fn().mockResolvedValue('attachments/stream');
    Object.assign(mockStore, { saveAttachmentStream });
    try {
      const { result } = renderHook(() => useAttachment(key));
      await expect(
        result.current.saveAttachmentStream('j1', 'p1', attachment, chunks),
      ).resolves.toBe('attachments/stream');
      expect(saveAttachmentStream).toHaveBeenCalledWith('j1', 'p1', attachment, chunks, key);
    } finally {
      delete (mockStore as { saveAttachmentStream?: unknown }).saveAttachmentStream;
    }
  });

  it('uses device encryption for an encrypted stream when no journal key is active', async () => {
    const attachment = {
      id: 'stream-device',
      path: '',
      name: 'stream.bin',
      type: 'file' as const,
      encrypted: true,
      deleted: false,
    };
    const chunks = (async function* () {
      yield new Uint8Array([1]);
    })();
    const saveAttachmentStream = jest.fn().mockResolvedValue('attachments/stream');
    Object.assign(mockStore, { saveAttachmentStream });
    try {
      const { result } = renderHook(() => useAttachment());
      await expect(
        result.current.saveAttachmentStream('j1', 'p1', attachment, chunks),
      ).resolves.toBe('attachments/stream');
      expect(saveAttachmentStream).toHaveBeenCalledWith('j1', 'p1', attachment, chunks, undefined);
    } finally {
      delete (mockStore as { saveAttachmentStream?: unknown }).saveAttachmentStream;
    }
  });

  it('does not pass a journal key when streaming a device-encrypted attachment', async () => {
    const attachment = {
      id: 'stream-device',
      path: '',
      name: 'stream.bin',
      type: 'file' as const,
      encrypted: false,
      deleted: false,
    };
    const chunks = (async function* () {
      yield new Uint8Array([1]);
    })();
    const saveAttachmentStream = jest.fn().mockResolvedValue('attachments/stream');
    Object.assign(mockStore, { saveAttachmentStream });
    try {
      const { result } = renderHook(() => useAttachment(new Uint8Array([1])));
      await result.current.saveAttachmentStream('j1', 'p1', attachment, chunks);
      expect(saveAttachmentStream).toHaveBeenCalledWith('j1', 'p1', attachment, chunks, undefined);
    } finally {
      delete (mockStore as { saveAttachmentStream?: unknown }).saveAttachmentStream;
    }
  });

  it('forwards optional image decryption keys and cancellation signals', async () => {
    const image: Attachment = {
      id: 'image',
      path: 'attachments/image',
      name: 'image.jpg',
      type: 'image',
      encrypted: true,
      deleted: false,
    };
    const lease = { uri: 'file:///cache/image', release: jest.fn() };
    const controller = new AbortController();
    mockMaterializeAttachmentDisplay.mockResolvedValue(lease);

    const withoutKey = renderHook(() => useAttachment());
    const withKey = renderHook(() => useAttachment(new Uint8Array([1])));
    await expect(withoutKey.result.current.materializeImage(image)).resolves.toBe(lease);
    await expect(withKey.result.current.materializeImage(image, controller.signal)).resolves.toBe(
      lease,
    );
    await expect(
      withKey.result.current.materializeImage({ ...image, encrypted: false }),
    ).resolves.toBe(lease);

    expect(mockMaterializeAttachmentDisplay).toHaveBeenNthCalledWith(
      1,
      mockStore,
      image,
      undefined,
      undefined,
    );
    expect(mockMaterializeAttachmentDisplay).toHaveBeenNthCalledWith(
      2,
      mockStore,
      image,
      new Uint8Array([1]),
      controller.signal,
    );
  });
});

describe('non-Error storage failures', () => {
  it('normalizes non-Error failures from read hooks', async () => {
    mockStore.listJournals.mockRejectedValueOnce('journal list unavailable');
    const journals = renderHook(() => useJournals());
    await waitFor(() => expect(journals.result.current.loading).toBe(false));
    expect(journals.result.current.error?.message).toBe('journal list unavailable');

    mockStore.getJournalOverview.mockRejectedValueOnce('overview unavailable');
    const overview = renderHook(() => useJournalOverview('j1'));
    await waitFor(() => expect(overview.result.current.loading).toBe(false));
    expect(overview.result.current.error?.message).toBe('overview unavailable');

    mockStore.getPage.mockRejectedValueOnce('page unavailable');
    const page = renderHook(() => usePage('j1', 'p1'));
    await waitFor(() => expect(page.result.current.loading).toBe(false));
    expect(page.result.current.error?.message).toBe('page unavailable');
  });

  it('normalizes non-Error failures from storage mutations', async () => {
    const captureFailure = async (work: () => Promise<unknown>): Promise<unknown> => {
      let failure: unknown;
      await act(async () => {
        try {
          await work();
        } catch (error) {
          failure = error;
        }
      });
      return failure;
    };

    const savePage = renderHook(() => useSavePage('j1'));
    mockStore.savePage.mockRejectedValueOnce('save page unavailable');
    expect(await captureFailure(() => savePage.result.current.save(makePage()))).toBe(
      'save page unavailable',
    );

    const createJournal = renderHook(() => useCreateJournal());
    mockStore.saveJournal.mockRejectedValueOnce('create journal unavailable');
    expect(
      (
        (await captureFailure(() =>
          createJournal.result.current.create({ title: 'Journal', icon: 'book' }),
        )) as Error
      ).message,
    ).toBe('create journal unavailable');

    const createPage = renderHook(() => useCreatePage('j1'));
    mockStore.savePage.mockRejectedValueOnce('create page unavailable');
    expect(
      ((await captureFailure(() => createPage.result.current.create())) as Error).message,
    ).toBe('create page unavailable');

    const deletePage = renderHook(() => useDeletePage('j1'));
    mockStore.deletePage.mockRejectedValueOnce('delete page unavailable');
    expect(await captureFailure(() => deletePage.result.current.deletePage('p1'))).toBe(
      'delete page unavailable',
    );

    const deleteJournal = renderHook(() => useDeleteJournal());
    mockStore.deleteJournal.mockRejectedValueOnce('delete journal unavailable');
    expect(
      ((await captureFailure(() => deleteJournal.result.current.deleteJournal('j1'))) as Error)
        .message,
    ).toBe('delete journal unavailable');

    const saveJournal = renderHook(() => useSaveJournal());
    mockStore.saveJournal.mockRejectedValueOnce('save journal unavailable');
    expect(
      (
        (await captureFailure(() =>
          saveJournal.result.current.saveJournal(makeJournalContent()),
        )) as Error
      ).message,
    ).toBe('save journal unavailable');

    const metadata = { ...makeJournalContent() } as Partial<JournalContent>;
    delete metadata.pages;
    mockStore.saveJournalMetadata.mockRejectedValueOnce('metadata unavailable');
    expect(
      (
        (await captureFailure(() =>
          saveJournal.result.current.saveJournalMetadata(metadata as Omit<JournalContent, 'pages'>),
        )) as Error
      ).message,
    ).toBe('metadata unavailable');
  });
});

describe('useJournalTags – null journal', () => {
  it('returns empty tags when journal is null', async () => {
    mockStore.getJournalOverview.mockResolvedValueOnce(null);
    const { result } = renderHook(() => useJournalTags('j-null'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.tags).toEqual([]);
  });
});

describe('ensureInitialized concurrency', () => {
  it('concurrent getLocalStore calls return the same store instance', async () => {
    const results = await Promise.all([getLocalStore(), getLocalStore(), getLocalStore()]);

    // All should return the same store reference
    for (const result of results) {
      expect(result).toBe(results[0]);
    }
  });
});

describe('ensureInitialized error recovery', () => {
  beforeEach(() => {
    // Reset module-level singletons so initPromise is null
    jest.resetModules();
    jest.doMock('@/lib/storage', () => ({
      createLocalStore: jest.fn(() => ({
        ...mockStore,
        initialize: jest
          .fn()
          .mockRejectedValueOnce(new Error('init fail'))
          .mockResolvedValue(undefined),
      })),
    }));
    jest.doMock('@/lib/encryption', () => ({
      createEncryptionService: jest.fn(() => mockEncryptionService),
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('resets initPromise on initialize failure and retries', async () => {
    const { getLocalStore: getLS } = require('../useStorage');

    // First call should fail (initialize rejects)
    await expect(getLS()).rejects.toThrow('init fail');

    // After failure, initPromise is reset — next call should succeed
    const store = await getLS();
    expect(store.initialize).toHaveBeenCalledTimes(2);
  });
});

describe('strict key verification and drafts', () => {
  const store = mockStore as unknown as Record<string, jest.Mock | undefined>;
  const key = new Uint8Array(32).fill(2);
  const draftPage = { id: 'p1', text: 'draft' } as Page;

  afterEach(() => {
    delete store.verifyJournalKey;
    delete store.saveDraft;
    delete store.getDraft;
    delete store.deleteDraft;
    delete store.listDrafts;
  });

  it('delegates to strict verification when the store supports it', async () => {
    store.verifyJournalKey = jest.fn().mockResolvedValue('invalid');
    expect(await verifyJournalKey('j1', key)).toBe('invalid');
    expect(store.verifyJournalKey).toHaveBeenCalledWith('j1', key);
  });

  it('falls back to an overview read for adapters without verification', async () => {
    mockStore.getJournalOverview.mockResolvedValueOnce({ metadata: {} });
    expect(await verifyJournalKey('j1', key)).toBe('valid');
    mockStore.getJournalOverview.mockResolvedValueOnce(null);
    expect(await verifyJournalKey('j1', key)).toBe('invalid');
  });

  it('routes drafts through the store, tolerating adapters without them', async () => {
    expect(await getDraft('j1', 'p1', key)).toBeNull();
    expect(await listDrafts('j1')).toEqual([]);
    await saveDraft('j1', draftPage, key);
    await deleteDraft('j1', 'p1');

    store.saveDraft = jest.fn().mockResolvedValue(undefined);
    store.getDraft = jest.fn().mockResolvedValue(draftPage);
    store.deleteDraft = jest.fn().mockResolvedValue(undefined);
    store.listDrafts = jest.fn().mockResolvedValue(['p1']);
    await saveDraft('j1', draftPage, null);
    expect(store.saveDraft).toHaveBeenCalledWith('j1', draftPage, undefined);
    expect(await getDraft('j1', 'p1', key)).toBe(draftPage);
    expect(store.getDraft).toHaveBeenCalledWith('j1', 'p1', key);
    await deleteDraft('j1', 'p1');
    expect(store.deleteDraft).toHaveBeenCalledWith('j1', 'p1');
    expect(await listDrafts('j1')).toEqual(['p1']);
  });
});

describe('decrypted state is dropped when the key is revoked', () => {
  it('usePage clears the page when its key disappears', async () => {
    const key = new Uint8Array(32).fill(5);
    mockStore.getPage.mockResolvedValue({ id: 'p1', text: 'secret' });
    const { result, rerender } = renderHook(
      ({ derivedKey }: { derivedKey: Uint8Array | null }) => usePage('j1', 'p1', derivedKey),
      { initialProps: { derivedKey: key as Uint8Array | null } },
    );
    await waitFor(() => expect(result.current.page?.text).toBe('secret'));

    mockStore.getPage.mockRejectedValue(new Error('locked'));
    rerender({ derivedKey: null });
    expect(result.current.page).toBeNull();
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.page).toBeNull();
  });

  it('useJournalOverview clears the projection when its key disappears', async () => {
    const key = new Uint8Array(32).fill(6);
    mockStore.getJournalOverview.mockResolvedValue({ metadata: { id: 'j1' }, pages: [] });
    const { result, rerender } = renderHook(
      ({ derivedKey }: { derivedKey: Uint8Array | null }) => useJournalOverview('j1', derivedKey),
      { initialProps: { derivedKey: key as Uint8Array | null } },
    );
    await waitFor(() => expect(result.current.overview).not.toBeNull());

    mockStore.getJournalOverview.mockRejectedValue(new Error('locked'));
    rerender({ derivedKey: null });
    expect(result.current.overview).toBeNull();
    await waitFor(() => expect(result.current.loading).toBe(false));
  });

  it('tolerates a key that disappears before anything was loaded', async () => {
    const key = new Uint8Array(32).fill(7);
    let release!: () => void;
    mockStore.getPage.mockReturnValue(new Promise((resolve) => (release = () => resolve(null))));
    mockStore.getJournalOverview.mockReturnValue(
      new Promise((resolve) => setTimeout(() => resolve(null), 0)),
    );
    const page = renderHook(
      ({ derivedKey }: { derivedKey: Uint8Array | null }) => usePage('j1', 'p1', derivedKey),
      { initialProps: { derivedKey: key as Uint8Array | null } },
    );
    const overview = renderHook(
      ({ derivedKey }: { derivedKey: Uint8Array | null }) => useJournalOverview('j1', derivedKey),
      { initialProps: { derivedKey: key as Uint8Array | null } },
    );
    page.rerender({ derivedKey: null });
    overview.rerender({ derivedKey: null });
    expect(page.result.current.page).toBeNull();
    expect(overview.result.current.overview).toBeNull();
    await act(async () => release());
    await waitFor(() => expect(overview.result.current.loading).toBe(false));
  });
});
