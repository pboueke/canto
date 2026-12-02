/**
 * Plan 21.5 (Batch 5) — Hook lifecycle races.
 *
 * Covers E2E-5.1 (M7): `usePage`/`useJournals` never publish a stale or
 * post-unmount response, and `useImageQueue` stops decrypting queued images
 * once its screen unmounts.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { InteractionManager } from 'react-native';
import type { Attachment, Journal, Page } from 'canto-data';

jest.spyOn(InteractionManager, 'runAfterInteractions').mockImplementation((cb) => {
  if (cb && typeof cb === 'function') cb();
  return { cancel: jest.fn(), then: jest.fn() } as never;
});

const mockStore = {
  initialize: jest.fn().mockResolvedValue(undefined),
  listJournals: jest.fn(),
  getPage: jest.fn(),
};
jest.mock('@/lib/storage', () => ({ createLocalStore: jest.fn(() => mockStore) }));
jest.mock('@/lib/encryption', () => ({
  createEncryptionService: jest.fn(() => ({ clearSession: jest.fn() })),
}));
jest.mock('@/lib/storage/bootstrap', () => ({ ensureDeviceKeyBootstrap: jest.fn() }));
jest.mock('@/lib/attachment-display', () => ({ materializeAttachmentDisplay: jest.fn() }));

import { useJournals, usePage } from '../useStorage';
import { useImageQueue } from '../useImageQueue';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function page(id: string): Page {
  return {
    id,
    text: id,
    date: '2026-01-01T00:00:00.000Z',
    tags: [],
    images: [],
    files: [],
    comments: [],
    modified: 1,
    deleted: false,
  };
}

function image(id: string): Attachment {
  return {
    id,
    path: `a/${id}.jpg`,
    name: `${id}.jpg`,
    type: 'image',
    encrypted: false,
    deleted: false,
  };
}

describe('Plan 21.5 Batch 5 — hook lifecycle races', () => {
  beforeEach(() => jest.clearAllMocks());

  it('E2E-5.1 (M7): usePage keeps the latest page when an older read resolves last', async () => {
    const slow = deferred<Page>();
    mockStore.getPage.mockImplementation((_j: string, pageId: string) =>
      pageId === 'p1' ? slow.promise : Promise.resolve(page('p2')),
    );
    const { result, rerender } = renderHook(
      ({ pageId }: { pageId: string }) => usePage('j1', pageId, null),
      { initialProps: { pageId: 'p1' } },
    );
    rerender({ pageId: 'p2' });
    await waitFor(() => expect(result.current.page?.id).toBe('p2'));

    await act(async () => {
      slow.resolve(page('p1'));
    });
    expect(result.current.page?.id).toBe('p2');
    expect(result.current.loading).toBe(false);
  });

  it('E2E-5.1 (M7): useJournals ignores a stale refresh and anything after unmount', async () => {
    const first = deferred<Journal[]>();
    mockStore.listJournals
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce([{ id: 'fresh' } as Journal]);
    const { result, unmount } = renderHook(() => useJournals());
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.journals.map((j) => j.id)).toEqual(['fresh']);
    await act(async () => {
      first.resolve([{ id: 'stale' } as Journal]);
    });
    expect(result.current.journals.map((j) => j.id)).toEqual(['fresh']);

    const late = deferred<Journal[]>();
    mockStore.listJournals.mockImplementationOnce(() => late.promise);
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    act(() => {
      void result.current.refresh();
    });
    unmount();
    await act(async () => {
      late.resolve([{ id: 'after-unmount' } as Journal]);
    });
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('E2E-5.1 (M7): useImageQueue stops decrypting queued images after unmount', async () => {
    jest.useFakeTimers();
    try {
      const firstLoad = deferred<string>();
      const loadImage = jest.fn((attachment: Attachment) =>
        attachment.id === 'img-1' ? firstLoad.promise : Promise.resolve(`uri:${attachment.id}`),
      );
      const { result, unmount } = renderHook(() => useImageQueue(loadImage));
      await act(async () => {
        result.current.enqueue([image('img-1'), image('img-2'), image('img-3')]);
      });
      expect(loadImage).toHaveBeenCalledTimes(1);

      unmount();
      firstLoad.resolve('uri:img-1');
      await act(async () => {
        await jest.runAllTimersAsync();
      });
      expect(loadImage).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
