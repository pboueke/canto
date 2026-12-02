/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.5 (Batch 5) — NewJournalModal import completion.
 *
 * Covers E2E-5.4 (M7): navigation waits until the data-integrity warning is
 * dismissed; the sync warning reports `{failed}` of the true `{total}`; a
 * rename conflict reuses (and finally zeroes) one derived key.
 */
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/styles/web', () => ({ webModalContent: {} }));
jest.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({ theme: require('@/styles/themes').lightTheme }),
}));
jest.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: require('@/i18n/dictionaries').dictionaries.en, lang: 'en' }),
}));
const mockOverlay = { covered: false, locked: false, locking: false };
jest.mock('@/contexts/JournalKeyContext', () => ({
  useJournalKeys: () => ({
    getOverlayState: () => mockOverlay,
    subscribePrivacyCover: () => () => {},
    dismissLockScreen: jest.fn(),
  }),
}));
jest.mock('@/lib/biometric', () => ({ isBiometricAvailable: async () => false }));
jest.mock('@/components/common/IconPicker', () => ({ IconPicker: () => null }));
jest.mock('@/components/home/ThemePickerModal', () => ({ ThemePickerModal: () => null }));
jest.mock('@/components/common/DataIntegrityWarningModal', () => {
  const { Pressable, Text, View } = require('react-native');
  return {
    DataIntegrityWarningModal: ({ visible, description, actions }: any) =>
      visible ? (
        <View>
          <Text testID="integrity-description">{description}</Text>
          {actions.map((action: any) => (
            <Pressable key={action.label} onPress={action.onPress}>
              <Text>{action.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null,
  };
});

const mockGetDocument = jest.fn();
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: (...args: any[]) => mockGetDocument(...args),
}));
const mockInspectBackup = jest.fn();
const mockImportJournal = jest.fn();
jest.mock('@/lib/backup', () => ({
  ...jest.requireActual('@/lib/backup/conflicts'),
  inspectBackup: (...args: any[]) => mockInspectBackup(...args),
  importJournal: (...args: any[]) => mockImportJournal(...args),
}));
const mockDeriveKey = jest.fn(async () => new Uint8Array(32).fill(5));
jest.mock('@/lib/encryption/password', () => ({
  ...jest.requireActual('@/lib/encryption/password'),
  deriveKey: (...args: any[]) => (mockDeriveKey as any)(...args),
}));
jest.mock('@/lib/encryption/utils', () => ({
  ...jest.requireActual('@/lib/encryption/utils'),
  aesGcmDecrypt: jest.fn(async (value: string) => value),
}));
jest.mock('@/lib/sync/cloud-attachment-import', () => ({
  downloadCloudPageAttachments: jest.fn(async () => []),
}));
jest.mock('@/lib/sync/retry', () => ({
  retryWithBackoff: (fn: () => Promise<unknown>) => fn(),
}));
const mockLocalStore = {
  beginJournalImport: jest.fn(async () => {}),
  updateJournalImport: jest.fn(async () => {}),
  abortJournalImport: jest.fn(async () => {}),
  completeJournalImport: jest.fn(async () => {}),
  saveJournal: jest.fn(async () => {}),
};
jest.mock('@/hooks/useStorage', () => ({ getLocalStore: async () => mockLocalStore }));

const page = (id: string) =>
  JSON.stringify({
    id,
    text: id,
    date: '2026-01-01T00:00:00.000Z',
    tags: [],
    images: [],
    files: [],
    comments: [],
    modified: 1,
    deleted: false,
  });
const mockRemoteStore = {
  listRemoteJournals: jest.fn(async () => [
    { id: 'r1', title: 'Remote', encrypted: false, salt: 'c2FsdA==' },
  ]),
  downloadJournalMetaCandidates: jest.fn(async () => [
    JSON.stringify({
      id: 'r1',
      title: 'Remote',
      icon: 'book',
      date: '2026-01-01T00:00:00.000Z',
      secure: false,
      salt: 'c2FsdA==',
      settings: require('canto-data').DEFAULT_JOURNAL_SETTINGS,
      version: 1,
    }),
  ]),
  downloadSyncIndex: jest.fn(async () => ({
    p1: { modified: 1 },
    p2: { modified: 1 },
    p3: { modified: 1 },
  })),
  downloadPage: jest.fn(async (_j: string, id: string) => (id === 'p2' ? null : page(id))),
};
jest.mock('@/contexts/GoogleAuthContext', () => ({
  useGoogleAuth: () => ({
    isSignedIn: true,
    accessToken: 'tok',
    getAccessToken: async () => 'tok',
  }),
}));
jest.mock('@/contexts/SyncManagerContext', () => ({
  useSyncManager: () => ({
    manager: {
      connectWithToken: async () => {},
      getRemoteStore: () => mockRemoteStore,
      recordRemoteSalt: async () => {},
    },
  }),
}));

import { NewJournalModal } from '../NewJournalModal';

const t = require('@/i18n/dictionaries').dictionaries.en;

describe('Plan 21.5 Batch 5 — NewJournalModal import completion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetDocument.mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///b.zip' }] });
  });

  it('E2E-5.4 (M7): file import navigates only after its integrity warning is dismissed', async () => {
    mockInspectBackup.mockResolvedValue({
      manifest: { journalTitle: 'Fresh' },
      needsPassword: false,
      canProvidePassword: false,
      sourceFingerprint: 'fp',
    });
    mockImportJournal.mockResolvedValue({
      journalId: 'new-journal',
      attachmentErrors: [{ name: 'photo.png', reason: 'corrupt' }],
    });
    const onImportComplete = jest.fn();
    const onClose = jest.fn();
    const screen = render(
      <NewJournalModal
        visible
        onClose={onClose}
        onCreate={jest.fn()}
        onImportComplete={onImportComplete}
      />,
    );
    await act(async () => {
      fireEvent.press(screen.getByText(t.backup.importFromBackup));
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    await waitFor(() => expect(screen.getByTestId('integrity-description')).toBeTruthy());
    expect(onImportComplete).not.toHaveBeenCalled();

    fireEvent.press(screen.getByText(t.dataIntegrity.acknowledge));
    expect(onImportComplete).toHaveBeenCalledWith('new-journal');
    expect(onClose).toHaveBeenCalled();
  });

  it('E2E-5.4 (M7): a rename conflict derives the import key once and zeroes it', async () => {
    mockInspectBackup.mockResolvedValue({
      manifest: { journalTitle: 'Taken', salt: 'c2FsdA==', kdfIterations: 1000 },
      needsPassword: true,
      canProvidePassword: false,
      sourceFingerprint: 'fp',
    });
    let importKey: Uint8Array | undefined;
    mockImportJournal.mockImplementation(async (_uri: string, _title: string, key: Uint8Array) => {
      importKey = key;
      expect(key.every((b) => b === 5)).toBe(true);
      return { journalId: 'renamed' };
    });
    const screen = render(
      <NewJournalModal
        visible
        onClose={jest.fn()}
        onCreate={jest.fn()}
        existingTitles={['Taken']}
      />,
    );
    await act(async () => {
      fireEvent.press(screen.getByText(t.backup.importFromBackup));
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    // The import-password prompt is the last password field rendered.
    fireEvent.changeText(screen.getAllByPlaceholderText(t.home.password).at(-1)!, 'secret');
    await act(async () => {
      fireEvent.press(screen.getAllByText(t.common.confirm).at(-1)!);
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    // The rename prompt follows the password prompt.
    await waitFor(() => expect(screen.getByText(t.backup.importRename)).toBeTruthy());
    await act(async () => {
      fireEvent.press(screen.getAllByText(t.common.confirm).at(-1)!);
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(mockImportJournal).toHaveBeenCalledTimes(1);
    expect(mockDeriveKey).toHaveBeenCalledTimes(1);
    expect(importKey!.every((b) => b === 0)).toBe(true);
  });

  it('E2E-5.4 (M7): cloud import reports failures against the true page total', async () => {
    const onImportComplete = jest.fn();
    const screen = render(
      <NewJournalModal
        visible
        onClose={jest.fn()}
        onCreate={jest.fn()}
        onImportComplete={onImportComplete}
      />,
    );
    await act(async () => {
      fireEvent.press(screen.getByText(t.sync.importFromCloud));
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    await act(async () => {
      fireEvent.press(screen.getByText('Remote'));
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    await waitFor(() => expect(screen.getByTestId('integrity-description')).toBeTruthy());
    const expected = t.dataIntegrity.syncWarningDesc
      .replace('{failed}', '1')
      .replace('{total}', '3');
    expect(screen.getByTestId('integrity-description').props.children).toBe(expected);
    expect(onImportComplete).not.toHaveBeenCalled();
  });
});
