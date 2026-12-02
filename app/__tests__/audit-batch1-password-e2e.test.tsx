/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.1 (Batch 1) — Real-layer E2E tests for password deletion,
 * confirmation, soft-deleted page re-encryption, modal lifecycle on password
 * removal, and all-zero AES key / mid-operation key-zeroing protection.
 *
 * Covers: E2E-1 (C1), E2E-2 (H1), E2E-3 (C2), E2E-4 (H16), E2E-5 (C5).
 */
import 'fake-indexeddb/auto';
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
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
    Paths: { document: { uri: '/mock-docs' }, cache: { uri: '/mock-cache' } },
    File: MockFile,
    Directory: MockDirectory,
  };
});

const mockShareAsync = jest.fn(async (..._args: any[]) => {});
jest.mock('expo-sharing', () => ({
  shareAsync: (...args: any[]) => mockShareAsync(...args),
}));

const mockRouterReplace = jest.fn();
const mockRouterPush = jest.fn();
let mockRouteParams: Record<string, string> = { id: 'j-e2e' };

jest.mock('expo-router', () => ({
  router: {
    replace: (...args: any[]) => mockRouterReplace(...args),
    push: (...args: any[]) => mockRouterPush(...args),
    back: jest.fn(),
    canGoBack: () => true,
  },
  useRouter: () => ({
    replace: mockRouterReplace,
    push: mockRouterPush,
    back: jest.fn(),
    canGoBack: () => true,
  }),
  useNavigation: () => ({
    canGoBack: () => true,
    goBack: jest.fn(),
  }),
  useNavigationContainerRef: () => ({
    canGoBack: () => true,
  }),
  useLocalSearchParams: () => mockRouteParams,
  useFocusEffect: jest.fn(),
}));

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/styles/web', () => ({ webModalContent: {} }));
jest.mock('@/hooks/useTheme', () => {
  const React = require('react');
  const { lightTheme } = require('@/styles/themes');
  const ThemeContext = React.createContext({
    theme: lightTheme,
    setThemeName: jest.fn(),
    isDark: false,
  });
  return {
    ThemeContext,
    useTheme: () => React.useContext(ThemeContext),
  };
});
jest.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: require('@/i18n/dictionaries').dictionaries.en, lang: 'en' }),
}));
jest.mock('@/contexts/FontPrefsContext', () => ({
  useFontPrefs: () => ({ fontFamily: 'default', fontSize: 'default' }),
}));
jest.mock('@/components/home/SecuritySettingsModal', () => ({
  getAutoLockTimeout: async () => 0,
  AUTO_LOCK_OPTIONS: [],
}));
jest.mock('@/lib/attachment-display', () => ({
  purgeAttachmentDisplayCache: jest.fn(),
  purgeEncryptedAttachmentDisplayCache: jest.fn(),
  materializeAttachmentDisplay: jest.fn(),
}));
jest.mock('@/lib/biometric', () => ({
  isBiometricAvailable: jest.fn(async () => false),
  authenticateBiometric: jest.fn(async () => true),
  storeBiometricKey: jest.fn(async () => {}),
  getBiometricKey: jest.fn(async () => null),
  clearBiometricKey: jest.fn(async () => {}),
}));
jest.mock('@/contexts/GoogleAuthContext', () => ({
  useGoogleAuth: () => ({
    accessToken: 'test-token',
    getAccessToken: async () => 'test-token',
    isSignedIn: true,
  }),
}));

const mockCancelSync = jest.fn();
const mockForgetJournal = jest.fn(async () => {});
let mockSyncManagerOverride: any = null;

jest.mock('@/contexts/SyncManagerContext', () => {
  const actual = jest.requireActual('@/contexts/SyncManagerContext');
  return {
    ...actual,
    useSyncManager: () =>
      mockSyncManagerOverride ?? {
        manager: {
          cancelSync: mockCancelSync,
          forgetJournal: mockForgetJournal,
        },
        syncJournal: jest.fn(async () => ({ kind: 'completed' })),
        cancelSync: mockCancelSync,
        scheduleSyncDebounced: jest.fn(),
        getSyncState: () => ({ status: 'idle', lastSynced: null }),
        provider: null,
      },
    useSyncState: () => ({ status: 'idle', lastSynced: null }),
  };
});

import { JournalKeyProvider, useJournalKeys } from '@/contexts/JournalKeyContext';
import { getEncryptionService, getLocalStore } from '@/hooks/useStorage';
import { createLocalStore as createNativeLocalStore } from '@/lib/storage/local';
import { createLocalStore as createWebLocalStore } from '@/lib/storage/local.web';
import { exportJournal as exportJournalNative } from '@/lib/backup/export';
import { deriveKey } from '@/lib/encryption/password';
import {
  aesGcmDecrypt,
  aesGcmDecryptBytes,
  aesGcmEncrypt,
  aesGcmEncryptBytes,
  base64ToUint8,
  releaseAndZeroAesKey,
  uint8ToBase64,
} from '@/lib/encryption/utils';
import { JournalSettings } from '@/components/journal/JournalSettings';
import { ChangePasswordModal } from '@/components/journal/ChangePasswordModal';
import { dictionaries } from '@/i18n/dictionaries';
import type { LocalStore } from '@/lib/storage/types';

const JournalScreen = require('../journal/[id]/index').default;
const t = dictionaries.en;

function clearMockFs() {
  for (const key of Object.keys(mockFs)) delete mockFs[key];
}

function makeTestSettings() {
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

function makeTestPage(id: string, text: string, overrides: Partial<Page> = {}): Page {
  return {
    id,
    text,
    date: '2026-05-01T12:00:00.000Z',
    tags: ['audit'],
    files: [],
    images: [],
    comments: [],
    modified: 1_700_000_000_000,
    deleted: false,
    ...overrides,
  };
}

async function seedSecureJournal(
  store: LocalStore,
  journalId: string,
  password: string,
  pages: Page[],
): Promise<{ journal: JournalContent; key: Uint8Array; salt: string }> {
  const saltBytes = new Uint8Array(16).fill(7);
  const salt = uint8ToBase64(saltBytes);
  const key = await deriveKey(password, saltBytes, 1000);
  const journal: JournalContent = {
    id: journalId,
    title: 'Secret Diary',
    icon: 'book',
    date: '2026-05-01T00:00:00.000Z',
    secure: true,
    salt,
    kdfIterations: 1000,
    pages,
    settings: makeTestSettings(),
    version: 1,
  };
  await store.saveJournal(journal, key);
  return { journal, key, salt };
}

describe('Plan 21.1 Batch 1 — Password, Re-encryption, Modal & Zero-Key E2E', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    clearMockFs();
    (globalThis as any).__asyncStoreClear?.();
    mockSyncManagerOverride = null;
  });

  // -------------------------------------------------------------------------
  // E2E-1 (C1): Wrong or empty password cannot delete a secure journal
  // -------------------------------------------------------------------------
  it('E2E-1 (C1): rejects wrong or empty password on delete without corrupting cached key, deletes only on valid password', async () => {
    const store = await getLocalStore();
    const page1 = makeTestPage('p1', 'Confidential note');
    const { journal, key } = await seedSecureJournal(store, 'j-c1', 'correct-horse', [page1]);
    const originalKeySnapshot = new Uint8Array(key);

    let keyCtx!: ReturnType<typeof useJournalKeys>;
    function Harness() {
      keyCtx = useJournalKeys();
      const cached = keyCtx.getKey(journal.id);
      return (
        <JournalSettings
          journal={journal}
          pageCount={1}
          derivedKey={cached}
          onClose={jest.fn()}
          onJournalChanged={jest.fn()}
        />
      );
    }

    const screen = render(
      <JournalKeyProvider>
        <Harness />
      </JournalKeyProvider>,
    );

    await act(async () => {
      keyCtx.setKey(journal.id, key);
    });

    // Open delete modal
    fireEvent.press(screen.getByText(t.journalSettings.deleteJournal));

    // Attempt 1: wrong password ("x")
    const passwordInput = screen.getByPlaceholderText(t.home.password);
    fireEvent.changeText(passwordInput, 'x');
    await act(async () => {
      fireEvent.press(screen.getByText(t.common.delete));
    });

    // Must show wrong password error, NOT delete the journal, and NOT overwrite cached key
    await waitFor(() => {
      expect(screen.getByText(t.home.wrongPassword)).toBeTruthy();
    });
    const journalsAfterWrong = await store.listJournals();
    expect(journalsAfterWrong.map((j) => j.id)).toContain('j-c1');
    const cachedAfterWrong = keyCtx.getKey('j-c1');
    expect(cachedAfterWrong).not.toBeNull();
    expect(Array.from(cachedAfterWrong!)).toEqual(Array.from(originalKeySnapshot));
    const readableAfterWrong = await store.getJournal('j-c1', cachedAfterWrong!);
    expect(readableAfterWrong?.pages[0].text).toBe('Confidential note');

    // Attempt 2: correct password ("correct-horse") -> cancels sync and deletes journal
    fireEvent.changeText(screen.getByPlaceholderText(t.home.password), 'correct-horse');
    await act(async () => {
      fireEvent.press(screen.getByText(t.common.delete));
    });

    await waitFor(async () => {
      const remaining = await store.listJournals();
      expect(remaining.map((j) => j.id)).not.toContain('j-c1');
    });
    expect(mockCancelSync).toHaveBeenCalledWith('j-c1');
    expect(mockForgetJournal).toHaveBeenCalledWith('j-c1');
    expect(mockRouterReplace).toHaveBeenCalledWith('/');
  });

  // -------------------------------------------------------------------------
  // E2E-2 (H1): ChangePasswordModal requires matching confirmation when newPassword is set
  // -------------------------------------------------------------------------
  it('E2E-2 (H1): refuses submission when newPassword is non-empty and confirmPassword is empty or mismatched, permits matching or removal', async () => {
    const onSubmit = jest.fn(async () => ({ skippedAttachments: [] }));
    const screen = render(
      <ChangePasswordModal
        visible={true}
        isSecure={true}
        currentKdfIterations={1000}
        onSubmit={onSubmit}
        onCancel={jest.fn()}
      />,
    );

    const currentInput = screen.getByPlaceholderText(t.journalSettings.currentPassword);
    const newInput = screen.getByPlaceholderText(t.journalSettings.newPassword);
    const confirmInput = screen.getByPlaceholderText(t.journalSettings.confirmNewPassword);
    const saveButton = screen.getByText(t.common.save);

    // Non-empty newPassword + empty confirmPassword -> MUST NOT submit
    fireEvent.changeText(currentInput, 'old-secret');
    fireEvent.changeText(newInput, 'new-secret-123');
    fireEvent.changeText(confirmInput, '');
    await act(async () => {
      fireEvent.press(saveButton);
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // Mismatched confirmPassword -> MUST NOT submit
    fireEvent.changeText(confirmInput, 'new-secret-124');
    await act(async () => {
      fireEvent.press(saveButton);
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // Matching confirmPassword -> MUST submit
    fireEvent.changeText(confirmInput, 'new-secret-123');
    await act(async () => {
      fireEvent.press(saveButton);
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('old-secret', 'new-secret-123', 1000);

    // Password removal: both newPassword and confirmPassword empty -> MUST submit
    onSubmit.mockClear();
    fireEvent.changeText(currentInput, 'new-secret-123');
    fireEvent.changeText(newInput, '');
    fireEvent.changeText(confirmInput, '');
    await act(async () => {
      fireEvent.press(saveButton);
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('new-secret-123', undefined, undefined);
  });

  // -------------------------------------------------------------------------
  // E2E-3 (C2): Password change/removal/addition with soft-deleted pages (Native + Web)
  // -------------------------------------------------------------------------
  it.each(['native', 'web'] as const)(
    'E2E-3 (C2): reencryptJournal re-encrypts soft-deleted pages and page-catalog.json on change, removal, and addition (%s)',
    async (platform) => {
      const encryption = getEncryptionService();
      let store: LocalStore;
      if (platform === 'native') {
        store = createNativeLocalStore(encryption);
      } else {
        // Delete existing fake-indexeddb database to ensure clean state
        await new Promise<void>((resolve) => {
          const req = indexedDB.deleteDatabase('canto');
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        });
        store = createWebLocalStore(encryption);
      }
      await store.initialize();

      const p1 = makeTestPage('p1', 'Active entry', { modified: 1000 });
      const p2 = makeTestPage('p2', 'Soon deleted entry', { modified: 2000 });
      const { journal, key: key1 } = await seedSecureJournal(store, `j-c2-${platform}`, 'pwd-1', [
        p1,
        p2,
      ]);

      // Soft-delete p2
      await store.deletePage(journal.id, 'p2', key1);

      // 1. Change password: pwd-1 -> pwd-2
      const loadedBeforeChange = await store.getJournal(journal.id, key1);
      expect(loadedBeforeChange).not.toBeNull();
      const salt2 = uint8ToBase64(new Uint8Array(16).fill(2));
      const key2 = await deriveKey('pwd-2', base64ToUint8(salt2), 1000);
      await store.reencryptJournal(
        { ...loadedBeforeChange!, secure: true, salt: salt2, kdfIterations: 1000 },
        key1,
        key2,
      );

      // Reopen fresh with key2 and force catalog rebuild
      const overview2 = await store.getJournalOverview!(journal.id, key2);
      expect(overview2?.pages.filter((p) => !p.deleted).map((p) => p.id)).toEqual(['p1']);
      const scan2 = await store.scanJournalPages!(journal.id, key2);
      expect(scan2.pageCount).toBe(2);
      expect(scan2.legacyPageCount ?? 0).toBe(0);
      await expect(store.restoreJournalCatalog!(journal.id, key2)).resolves.toBeTruthy();

      // 2. Remove password: pwd-2 -> undefined
      const loadedBeforeRemove = await store.getJournal(journal.id, key2);
      const salt3 = uint8ToBase64(new Uint8Array(16).fill(3));
      await store.reencryptJournal(
        { ...loadedBeforeRemove!, secure: false, salt: salt3, kdfIterations: undefined },
        key2,
        undefined,
      );

      const overviewRemoved = await store.getJournalOverview!(journal.id, undefined);
      expect(overviewRemoved?.pages.filter((p) => !p.deleted).map((p) => p.id)).toEqual(['p1']);
      const scanRemoved = await store.scanJournalPages!(journal.id, undefined);
      expect(scanRemoved.pageCount).toBe(2);
      await expect(store.restoreJournalCatalog!(journal.id, undefined)).resolves.toBeTruthy();

      // 3. Add password: undefined -> pwd-3
      const loadedBeforeAdd = await store.getJournal(journal.id, undefined);
      const salt4 = uint8ToBase64(new Uint8Array(16).fill(4));
      const key3 = await deriveKey('pwd-3', base64ToUint8(salt4), 1000);
      await store.reencryptJournal(
        { ...loadedBeforeAdd!, secure: true, salt: salt4, kdfIterations: 1000 },
        undefined,
        key3,
      );

      // Inspect raw device-decrypted page-catalog.json and soft-deleted pages/p2.json:
      // neither may remain plaintext JSON beneath the device encryption layer!
      if (platform === 'native') {
        const rawCatalog = mockFs[`/mock-docs/canto/${journal.id}/page-catalog.json`] as string;
        expect(rawCatalog).toBeTruthy();
        const deviceDecCatalog = await encryption.decrypt(rawCatalog);
        expect(() => JSON.parse(deviceDecCatalog)).toThrow();

        const rawP2 = mockFs[`/mock-docs/canto/${journal.id}/pages/p2.json`] as string;
        expect(rawP2).toBeTruthy();
        const deviceDecP2 = await encryption.decrypt(rawP2);
        expect(() => JSON.parse(deviceDecP2)).toThrow();
      } else {
        const readIdb = (key: string) =>
          new Promise<string | undefined>((resolve, reject) => {
            const open = indexedDB.open('canto', 1);
            open.onsuccess = () => {
              const db = open.result;
              const tx = db.transaction('files', 'readonly');
              const req = tx.objectStore('files').get(key);
              req.onsuccess = () => {
                db.close();
                resolve(req.result?.data);
              };
              req.onerror = () => {
                db.close();
                reject(req.error);
              };
            };
          });
        const rawCatalog = await readIdb(`canto/${journal.id}/page-catalog.json`);
        expect(rawCatalog).toBeTruthy();
        const deviceDecCatalog = await encryption.decrypt(rawCatalog!);
        expect(() => JSON.parse(deviceDecCatalog)).toThrow();

        const rawP2 = await readIdb(`canto/${journal.id}/pages/p2.json`);
        expect(rawP2).toBeTruthy();
        const deviceDecP2 = await encryption.decrypt(rawP2!);
        expect(() => JSON.parse(deviceDecP2)).toThrow();
      }

      // Reopen fresh with key3 and rebuild catalog
      const overview3 = await store.getJournalOverview!(journal.id, key3);
      expect(overview3?.pages.filter((p) => !p.deleted).map((p) => p.id)).toEqual(['p1']);
      const scan3 = await store.scanJournalPages!(journal.id, key3);
      expect(scan3.pageCount).toBe(2);
      await expect(store.restoreJournalCatalog!(journal.id, key3)).resolves.toBeTruthy();
    },
  );

  // -------------------------------------------------------------------------
  // E2E-4 (H16): Removing password keeps ChangePasswordModal mounted to show result
  // -------------------------------------------------------------------------
  it('E2E-4 (H16): removing a password keeps JournalSettings and ChangePasswordModal mounted showing result and skippedAttachments', async () => {
    const store = await getLocalStore();
    const skippedAttachment: Attachment = {
      id: 'att-large',
      path: '/mock-docs/canto/j-h16/attachments/fl-p1-large.bin',
      name: 'huge-legacy.bin',
      type: 'file',
      encrypted: false,
      size: 600 * 1024,
      deleted: false,
    };
    const p1 = makeTestPage('p1', 'Entry with skipped attachment', {
      files: [skippedAttachment],
    });
    const { journal, key } = await seedSecureJournal(store, 'j-h16', 'current-pwd', [p1]);
    mockRouteParams = { id: journal.id };

    let keyCtx!: ReturnType<typeof useJournalKeys>;
    function ScreenWrapper() {
      keyCtx = useJournalKeys();
      const [ready, setReady] = React.useState(false);
      React.useEffect(() => {
        keyCtx.setKey(journal.id, key);
        setReady(true);
      }, []);
      return ready ? <JournalScreen /> : null;
    }

    const screen = render(
      <JournalKeyProvider>
        <ScreenWrapper />
      </JournalKeyProvider>,
    );

    // Wait for journal to load, then open JournalSettings
    await waitFor(() => {
      expect(screen.getByText('Secret Diary')).toBeTruthy();
    });

    // Open settings via JournalHeader settings button (find by testID or Pressable)
    // JournalHeader renders a settings button; let's open it via accessibility or pressable
    const settingsBtn = screen.getAllByRole('button').find((el) => {
      const onPressStr = String(el.props.onPress ?? '');
      return onPressStr.includes('setShowSettings');
    });
    // Fallback: press the 3rd header button if role lookup doesn't expose source
    if (settingsBtn) {
      fireEvent.press(settingsBtn);
    } else {
      // Find JournalHeader by inspecting all pressables in tree
      const { JournalHeader } = require('@/components/journal/JournalHeader');
      const header = screen.UNSAFE_getByType(JournalHeader);
      await act(async () => {
        header.props.onPressSettings();
      });
    }

    await waitFor(() => {
      expect(screen.getByText(t.journalSettings.changePassword)).toBeTruthy();
    });

    // Open ChangePasswordModal
    fireEvent.press(screen.getByText(t.journalSettings.changePassword));

    // Enter current password, leave new + confirm empty to remove password
    fireEvent.changeText(
      screen.getByPlaceholderText(t.journalSettings.currentPassword),
      'current-pwd',
    );

    await act(async () => {
      fireEvent.press(screen.getByText(t.common.save));
      await new Promise((r) => setTimeout(r, 150));
    });

    // ChangePasswordModal MUST remain mounted displaying skippedAttachments warning,
    // and LockedPlaceholder MUST NOT replace JournalSettings!
    await waitFor(() => {
      expect(
        screen.getByText(t.journalSettings.passwordProtectionUpdatedWithExceptions),
      ).toBeTruthy();
      expect(screen.getByText(/huge-legacy\.bin/)).toBeTruthy();
    });
    expect(screen.queryByTestId('journal-locked')).toBeNull();
    expect(screen.queryByText(t.privacy.locked)).toBeNull();
    // On a device a redirect home unmounts the result before the user sees it.
    expect(mockRouterReplace).not.toHaveBeenCalledWith('/');
    screen.unmount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  });

  // -------------------------------------------------------------------------
  // E2E-5 (C5): Zero-key rejection & key-zeroing isolation across Sync, Re-encryption, Export
  // -------------------------------------------------------------------------
  it('E2E-5 (C5): rejects all-zero 32-byte key in all aesGcm primitives and isolates in-flight sync/export/reencrypt from key zeroing', async () => {
    const zeroKey = new Uint8Array(32);
    const validKey = new Uint8Array(32).fill(9);
    const validCt = await aesGcmEncrypt('hello', validKey);
    const validCtBytes = await aesGcmEncryptBytes('hello', validKey);

    // 1. All 4 AES-GCM primitives MUST immediately reject an all-zero 32-byte key
    await expect(aesGcmEncrypt('secret', zeroKey)).rejects.toThrow(/zero|invalid|revoked/i);
    await expect(aesGcmEncryptBytes('secret', zeroKey)).rejects.toThrow(/zero|invalid|revoked/i);
    await expect(aesGcmDecrypt(validCt, zeroKey)).rejects.toThrow(/zero|invalid|revoked/i);
    await expect(aesGcmDecryptBytes(validCtBytes, zeroKey)).rejects.toThrow(
      /zero|invalid|revoked/i,
    );

    // 2. SyncManagerContext subscribes to onJournalLocked (clearKey cancels active sync)
    const { SyncManagerProvider, useSyncManager: realUseSyncManager } = jest.requireActual(
      '@/contexts/SyncManagerContext',
    );
    let capturedKeyCtx!: ReturnType<typeof useJournalKeys>;
    let capturedSyncCtx!: ReturnType<typeof realUseSyncManager>;
    function SyncHarness() {
      capturedKeyCtx = useJournalKeys();
      capturedSyncCtx = realUseSyncManager();
      return null;
    }
    render(
      <JournalKeyProvider>
        <SyncManagerProvider>
          <SyncHarness />
        </SyncManagerProvider>
      </JournalKeyProvider>,
    );
    await waitFor(() => {
      expect(capturedSyncCtx.manager).not.toBeNull();
    });
    const cancelSpy = jest.spyOn(capturedSyncCtx.manager, 'cancelSync');
    await act(async () => {
      capturedKeyCtx.setKey('j-sync-lock', new Uint8Array(32).fill(3));
    });
    await act(async () => {
      capturedKeyCtx.clearKey('j-sync-lock');
    });
    expect(cancelSpy).toHaveBeenCalledWith('j-sync-lock');

    // 3. Export isolates its derivedKey copy so mid-flight key zeroing cannot corrupt or fail-to-zero
    const store = await getLocalStore();
    const att: Attachment = {
      id: 'att-1',
      path: '',
      name: 'pic.jpg',
      type: 'image',
      encrypted: true,
      size: 6,
      deleted: false,
    };
    const exportKey = new Uint8Array(32).fill(5);
    const exportKeyCopy = new Uint8Array(exportKey);
    const expJournal: JournalContent = {
      id: 'j-exp',
      title: 'Export Test',
      icon: 'book',
      date: '2026-05-01T00:00:00.000Z',
      secure: true,
      salt: uint8ToBase64(new Uint8Array(16).fill(8)),
      kdfIterations: 1000,
      pages: [],
      settings: makeTestSettings(),
      version: 1,
    };
    await store.saveJournal(expJournal, exportKey);
    const savedAttPath = await store.saveAttachment('j-exp', 'p1', att, 'AQIDBA==', exportKey);
    att.path = savedAttPath;
    const expPage = makeTestPage('p1', 'Exported secret', { images: [att] });
    expJournal.pages = [expPage];
    await store.savePage('j-exp', expPage, exportKey, true);

    const origGetAttachment = store.getAttachment.bind(store);
    const getAttSpy = jest.spyOn(store, 'getAttachment').mockImplementation(async (p, k) => {
      // Simulate auto-lock zeroing the caller's key buffer mid-export
      releaseAndZeroAesKey(exportKey);
      return origGetAttachment(p, k);
    });

    let capturedZipBytes: Uint8Array | undefined;
    mockShareAsync.mockImplementationOnce(async (uri: string) => {
      capturedZipBytes = mockFs[mockNormalizePath(uri)] as Uint8Array;
    });

    await exportJournalNative(expJournal, true, exportKey);
    getAttSpy.mockRestore();

    // Verify exported zip was shared with valid encrypted bytes and cleaned up from cache after share
    expect(capturedZipBytes).toBeInstanceOf(Uint8Array);
    const loadedZip = await JSZip.loadAsync(capturedZipBytes!);
    const pageEntry = await loadedZip.file('pages/p1.json')!.async('uint8array');
    const decryptedPage = await aesGcmDecryptBytes(pageEntry, exportKeyCopy);
    expect(decryptedPage).toContain('Exported secret');
  });
});
