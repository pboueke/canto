/**
 * Plan 21.7 item 8: a failed Google sign-in must tell the user, with the
 * provider's code, instead of looking like nothing happened. Cancelling
 * stays silent. Covers both entry points: the home screen's Connect account
 * (AccountButton) and a journal's Sync dialog (SyncModal).
 */
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import type { JournalContent } from 'canto-data';
import type { SignInResult } from '@/lib/signInResult';

const mockSignIn = jest.fn<Promise<SignInResult>, []>();
const mockNotify = jest.fn();
// Stable snapshot: PrivacyShield reads it through useSyncExternalStore.
const mockOverlay = { covered: false, locked: false, locking: false };

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }));
jest.mock('@/styles/web', () => ({ webModalContent: {} }));
jest.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({ theme: require('@/styles/themes').lightTheme }),
}));
jest.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: require('@/i18n/dictionaries').dictionaries.en, lang: 'en' }),
}));
jest.mock('@/lib/dialogs', () => ({
  notify: (...args: unknown[]) => mockNotify(...args),
  confirmDestructive: jest.fn(),
}));
jest.mock('@/contexts/GoogleAuthContext', () => ({
  useGoogleAuth: () => ({
    user: null,
    isSignedIn: false,
    isLoading: false,
    accessToken: null,
    getAccessToken: jest.fn(),
    signIn: mockSignIn,
    signOut: jest.fn(),
    retentionDays: 7,
    setRetentionDays: jest.fn(),
  }),
}));
jest.mock('@/contexts/SyncManagerContext', () => ({
  useSyncManager: () => ({
    provider: null,
    manager: null,
    syncJournal: jest.fn(),
    cancelSync: jest.fn(),
  }),
  useSyncState: () => ({ status: 'idle', lastSynced: null }),
}));
jest.mock('@/contexts/JournalKeyContext', () => ({
  useJournalKeys: () => ({
    getKey: () => null,
    getOverlayState: () => mockOverlay,
    subscribePrivacyCover: () => () => {},
    dismissLockScreen: jest.fn(),
  }),
}));
jest.mock('@/hooks/useStorage', () => ({
  useJournals: () => ({ journals: [] }),
  getLocalStore: jest.fn(),
  useSaveJournal: () => ({ saveJournal: jest.fn(), saveJournalMetadata: jest.fn() }),
}));
jest.mock('@/components/home/SyncProviderModal', () => ({
  SyncProviderModal: ({
    visible,
    onSelect,
  }: {
    visible: boolean;
    onSelect: (p: 'gdrive') => void;
  }) => {
    const { Pressable, Text } = require('react-native');
    return visible ? (
      <Pressable onPress={() => onSelect('gdrive')}>
        <Text>pick-gdrive</Text>
      </Pressable>
    ) : null;
  },
}));

import { AccountButton } from '../home/AccountButton';
import { SyncModal } from '../journal/SyncModal';

const t = require('@/i18n/dictionaries').dictionaries.en;
const failedMessage = (code: string) => t.sync.signInFailed.replace('{code}', code);

const journal: JournalContent = {
  id: 'journal-1',
  title: 'Journal',
  icon: 'book',
  date: '2026-01-01T00:00:00.000Z',
  secure: false,
  salt: 'c2FsdA==',
  pages: [],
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

async function connectFromHome() {
  const screen = render(<AccountButton />);
  fireEvent.press(screen.getByText(t.sync.connectAccount));
  await act(async () => {
    fireEvent.press(screen.getByText('pick-gdrive'));
  });
  return screen;
}

async function signInFromSyncModal() {
  const screen = render(
    <SyncModal
      visible
      journal={journal}
      derivedKey={null}
      onClose={jest.fn()}
      onJournalChanged={jest.fn()}
    />,
  );
  await act(async () => {
    fireEvent.press(screen.getByText(t.sync.signInToGoogle));
  });
  return screen;
}

describe('Google sign-in feedback (plan 21.7 item 8)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('every language has the message with a {code} placeholder', () => {
    const { dictionaries } = require('@/i18n/dictionaries');
    for (const [lang, d] of Object.entries(dictionaries) as [string, typeof t][]) {
      expect([lang, d.sync.signInFailed.includes('{code}')]).toEqual([lang, true]);
    }
  });

  it('Connect account shows the failure with its code', async () => {
    mockSignIn.mockResolvedValue({ status: 'error', code: '10' });
    await connectFromHome();
    expect(mockNotify).toHaveBeenCalledWith(failedMessage('10'));
  });

  it('Connect account stays silent when the user cancels', async () => {
    mockSignIn.mockResolvedValue({ status: 'cancelled' });
    await connectFromHome();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('the Sync dialog shows the failure inline', async () => {
    mockSignIn.mockResolvedValue({ status: 'error', code: 'access_denied' });
    const screen = await signInFromSyncModal();
    expect(screen.getByText(failedMessage('access_denied'))).toBeTruthy();
  });

  it('the Sync dialog clears the message on a retry that is cancelled', async () => {
    mockSignIn.mockResolvedValueOnce({ status: 'error', code: '10' });
    const screen = await signInFromSyncModal();
    expect(screen.getByText(failedMessage('10'))).toBeTruthy();
    mockSignIn.mockResolvedValueOnce({ status: 'cancelled' });
    await act(async () => {
      fireEvent.press(screen.getByText(t.sync.signInToGoogle));
    });
    expect(screen.queryByText(failedMessage('10'))).toBeNull();
  });
});
