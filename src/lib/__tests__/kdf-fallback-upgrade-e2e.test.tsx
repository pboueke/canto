/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Regression coverage for a device-verification finding on the 21.x branch:
 * every journal record that has no stored `kdfIterations` (all password-less
 * journals, and journals whose password was removed) was written by 0.18.3
 * through 0.21.0 with a key derived at DEFAULT_KDF_ITERATIONS. Opening it after
 * the upgrade must derive that same key, or the journal shows "needs attention".
 *
 * Real layers: AES-GCM, PBKDF2, the native LocalStore over an in-memory
 * expo-file-system, the real JournalKeyProvider and the real SyncManager.
 */
import React from 'react';
import { renderHook, act } from '@testing-library/react-native';
import type { JournalContent, Page } from 'canto-data';

const mockFs: Record<string, string> = {};

jest.mock('expo-file-system', () => {
  const join = (parts: any[]) =>
    parts
      .map((p) => (typeof p === 'string' ? p : p.uri))
      .join('/')
      .replace(/\/{2,}/g, '/');
  class MockFile {
    uri: string;
    constructor(...parts: any[]) {
      this.uri = join(parts).replace(/\/$/, '');
    }
    get name() {
      return this.uri.split('/').pop() ?? '';
    }
    get exists() {
      return this.uri in mockFs;
    }
    get size() {
      return Buffer.byteLength(mockFs[this.uri] ?? '', 'utf8');
    }
    create() {
      if (!(this.uri in mockFs)) mockFs[this.uri] = '';
    }
    write(content: string) {
      mockFs[this.uri] = content;
    }
    text() {
      return Promise.resolve(mockFs[this.uri] ?? '');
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
      const joined = join(parts);
      this.uri = joined.endsWith('/') ? joined : `${joined}/`;
    }
    get name() {
      return this.uri.replace(/\/$/, '').split('/').pop() ?? '';
    }
    get exists() {
      return Object.keys(mockFs).some((key) => key.startsWith(this.uri));
    }
    create() {}
    list() {
      const prefix = this.uri;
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
      for (const key of Object.keys(mockFs)) if (key.startsWith(this.uri)) delete mockFs[key];
    }
  }
  return {
    Paths: { document: { uri: '/mock-docs/' } },
    File: MockFile,
    Directory: MockDirectory,
  };
});

jest.mock('@/components/home/SecuritySettingsModal', () => ({
  getAutoLockTimeout: async () => 0,
  AUTO_LOCK_OPTIONS: [],
}));
jest.mock('@/lib/attachment-display', () => ({
  purgeAttachmentDisplayCache: () => {},
  purgeEncryptedAttachmentDisplayCache: () => {},
}));

import { createEncryptionService } from '@/lib/encryption';
import { createLocalStore } from '@/lib/storage/local';
import { ensureDeviceKeyBootstrap } from '@/lib/storage/bootstrap';
import { _resetKeyCreationPromise } from '@/lib/encryption/device';
import { deriveKey, DEFAULT_KDF_ITERATIONS } from '@/lib/encryption/password';
import { base64ToUint8 } from '@/lib/encryption/utils';
import { JournalKeyProvider, useJournalKeys } from '@/contexts/JournalKeyContext';
import { SyncManager } from '@/lib/sync/manager';

const SALT = 'dGVzdHNhbHQxMjM0NTY3OA==';

function journal(id: string, pages: Page[]): JournalContent {
  return {
    id,
    title: `Title ${id}`,
    icon: 'book',
    date: '2026-01-01T00:00:00Z',
    secure: false,
    salt: SALT,
    // 0.21.0 never stores an iteration count for a password-less journal.
    kdfIterations: undefined,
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
  } as any;
}

function page(id: string): Page {
  return {
    id,
    text: `written by 0.21.0 ${id}`,
    date: '2026-03-12T10:00:00Z',
    tags: [],
    files: [],
    images: [],
    comments: [],
    modified: 1,
    deleted: false,
  } as any;
}

async function startup() {
  _resetKeyCreationPromise();
  const enc = createEncryptionService();
  const store = createLocalStore(enc);
  await ensureDeviceKeyBootstrap(store);
  await store.initialize();
  return store;
}

/** Writes a journal exactly as 0.21.0's createJournal did: '' at DEFAULT iterations. */
async function seedReleasedJournal() {
  const store = await startup();
  const releasedKey = await deriveKey('', base64ToUint8(SALT), DEFAULT_KDF_ITERATIONS);
  await store.saveJournal(journal('j1', [page('p1')]), releasedKey);
  return store;
}

function wrapper({ children }: { children: React.ReactNode }) {
  return React.createElement(JournalKeyProvider, null, children);
}

beforeEach(() => {
  for (const key of Object.keys(mockFs)) delete mockFs[key];
  (globalThis as any).__secureStoreClear();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('KDF fallback for journals without a stored iteration count', () => {
  it('opens a password-less journal written by 0.21.0 with the key the app derives', async () => {
    const store = await seedReleasedJournal();
    const { result } = renderHook(() => useJournalKeys(), { wrapper });

    let key!: Uint8Array;
    await act(async () => {
      key = await result.current.deriveAndCache('j1', '', SALT, undefined);
    });

    expect(await store.verifyJournalKey!('j1', key)).toBe('valid');
    const loaded = await store.getJournal('j1', key);
    expect(loaded!.pages.map((p) => p.text)).toEqual(['written by 0.21.0 p1']);
  });

  it('syncs a password-less journal written by 0.21.0 with a sync key that reads its pages', async () => {
    const store = await seedReleasedJournal();
    const derive = jest.spyOn(require('@/lib/encryption/password'), 'deriveKey');
    const remote = {
      connect: jest.fn(),
      disconnect: jest.fn(),
      setAccessTokenRefresher: jest.fn(),
    } as any;
    const manager = new SyncManager(store, remote);

    // The sync key is derived before any remote call; a failure afterwards is irrelevant here.
    await manager.syncJournal('j1', 'token').catch(() => {});

    const call = derive.mock.calls.find(([password]) => password === '');
    expect(call).toBeDefined();
    const syncKey = await deriveKey('', base64ToUint8(SALT), call![2] as number);
    expect(await store.verifyJournalKey!('j1', syncKey)).toBe('valid');
  });
});
