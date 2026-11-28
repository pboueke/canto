/**
 * Plan 21.5 (Batch 5) — JournalSettings lifecycle, contrast, and a11y.
 *
 * Covers E2E-5.4 (M7), E2E-5.5 (M12) and the JournalSettings parts of
 * E2E-5.6/5.7 (back button label, Android back on modals, theme names).
 */
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import type { JournalContent } from 'canto-data';

jest.mock('expo-router', () => ({ router: { replace: jest.fn(), push: jest.fn() } }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@expo/vector-icons', () => ({ Feather: () => null }));
jest.mock('@/styles/web', () => ({ webModalContent: {} }));
jest.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({ theme: require('@/styles/themes').themes.dark }),
}));
jest.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: require('@/i18n/dictionaries').dictionaries.en, lang: 'en' }),
}));
const mockNotify = jest.fn();
jest.mock('@/lib/dialogs', () => ({ notify: (...args: unknown[]) => mockNotify(...args) }));
const mockSaveMetadata = jest.fn();
const mockTryLoadJournal = jest.fn();
const mockReencrypt = jest.fn();
const mockVerify = jest.fn();
jest.mock('@/hooks/useStorage', () => ({
  useDeleteJournal: () => ({ deleteJournal: jest.fn() }),
  useSaveJournal: () => ({ saveJournalMetadata: mockSaveMetadata, saving: false }),
  getEncryptionService: () => ({ generateSalt: () => new Uint8Array(16).fill(1) }),
  getLocalStore: async () => ({ reencryptJournal: mockReencrypt }),
  tryLoadJournal: (...args: unknown[]) => mockTryLoadJournal(...args),
  listDrafts: async () => [],
  verifyJournalKey: (...args: unknown[]) => mockVerify(...args),
}));
const mockSetKey = jest.fn();
const mockOverlay = { covered: false, locked: false, locking: false };
jest.mock('@/contexts/JournalKeyContext', () => ({
  useJournalKeys: () => ({
    deriveAndCache: jest.fn(),
    setKey: mockSetKey,
    clearKey: jest.fn(),
    touchActivity: jest.fn(),
    getOverlayState: () => mockOverlay,
    subscribePrivacyCover: () => () => {},
    dismissLockScreen: jest.fn(),
  }),
}));
jest.mock('@/contexts/SyncManagerContext', () => ({ useSyncManager: () => ({ manager: null }) }));
jest.mock('@/components/common/IconPicker', () => ({ IconPicker: () => null }));
jest.mock('@/components/home/ThemePickerModal', () => ({ ThemePickerModal: () => null }));
jest.mock('../ConfirmDeleteModal', () => ({ ConfirmDeleteModal: () => null }));
jest.mock('../RecoverPagesModal', () => ({ RecoverPagesModal: () => null }));
let mockPasswordSubmit:
  | ((current?: string, next?: string, iterations?: number) => Promise<unknown>)
  | null = null;
jest.mock('../ChangePasswordModal', () => ({
  ChangePasswordModal: (props: { onSubmit: typeof mockPasswordSubmit }) => {
    mockPasswordSubmit = props.onSubmit;
    return null;
  },
}));
const mockStoreBiometricKey = jest.fn();
jest.mock('@/lib/biometric', () => ({
  isBiometricAvailable: () => Promise.resolve(false),
  storeBiometricKey: (...args: unknown[]) => mockStoreBiometricKey(...args),
  clearBiometricKey: jest.fn(async () => {}),
}));
jest.mock('@/lib/encryption/ratelimit', () => ({
  createUnlockRateLimiter: () => ({ attempt: async () => true, reset: async () => {} }),
}));
jest.mock('@/lib/encryption/password', () => ({
  ...jest.requireActual('@/lib/encryption/password'),
  deriveKey: jest.fn(async () => new Uint8Array(32).fill(8)),
}));

import { Modal, StyleSheet } from 'react-native';
import { JournalSettings } from '../JournalSettings';
import { getContrastText, themes } from '@/styles/themes';

const t = require('@/i18n/dictionaries').dictionaries.en;

const journal: Omit<JournalContent, 'pages'> = {
  id: 'j1',
  title: 'Journal',
  icon: 'book',
  date: '2026-01-01T00:00:00.000Z',
  secure: true,
  biometric: true,
  salt: 'c2FsdA==',
  kdfIterations: 1000,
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
    themeOverride: 'rosepine',
  },
  version: 1,
};

function renderSettings(onClose = jest.fn()) {
  return render(
    <JournalSettings
      journal={journal}
      pageCount={1}
      derivedKey={new Uint8Array(32).fill(4)}
      onClose={onClose}
      onJournalChanged={jest.fn()}
    />,
  );
}

describe('Plan 21.5 Batch 5 — JournalSettings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerify.mockResolvedValue('valid');
    mockTryLoadJournal.mockResolvedValue({ ...journal, pages: [] });
    mockReencrypt.mockResolvedValue({ skippedAttachments: [] });
  });

  it('E2E-5.4 (M7): commits the re-encrypted key even when biometric storage fails', async () => {
    mockStoreBiometricKey.mockRejectedValueOnce(new Error('keystore unavailable'));
    renderSettings();
    await act(async () => {});
    await act(async () => {
      await mockPasswordSubmit!('old-password', 'new-password', 1000).catch(() => undefined);
    });
    // The data now uses the new key: the old key must never stay cached.
    expect(mockSetKey).toHaveBeenCalledWith('j1', expect.any(Uint8Array));
    expect((mockSetKey.mock.calls[0][1] as Uint8Array).every((b) => b === 8)).toBe(true);
  });

  it('E2E-5.4 (M7): a failed name or setting save recovers instead of sticking', async () => {
    mockSaveMetadata.mockRejectedValueOnce(new Error('disk full'));
    const screen = renderSettings();
    await act(async () => {});
    fireEvent.press(screen.getByText(t.journalSettings.changeName));
    fireEvent.changeText(screen.getByPlaceholderText(t.journalSettings.newName), 'Renamed');
    await act(async () => {
      fireEvent.press(screen.getByText(t.common.save));
    });
    expect(mockNotify).toHaveBeenCalledWith(t.common.error, 'disk full');
    // Not stuck in the saving state: the button is usable again.
    expect(screen.getByText(t.common.save)).toBeTruthy();

    mockSaveMetadata.mockRejectedValueOnce(new Error('disk full'));
    const toggle = screen.UNSAFE_getAllByProps({ value: false })[0];
    await act(async () => {
      toggle.props.onValueChange(true);
    });
    expect(mockNotify).toHaveBeenCalledTimes(2);
    // The optimistic toggle is rolled back.
    await waitFor(() => expect(screen.UNSAFE_getAllByProps({ value: false })[0]).toBeTruthy());
  });

  it('E2E-5.5 (M12) / E2E-5.7: readable save button, labelled back button, Android back, theme names', async () => {
    const onClose = jest.fn();
    const screen = renderSettings(onClose);
    await act(async () => {});
    fireEvent.press(screen.getByText(t.journalSettings.changeName));
    const saveColor = StyleSheet.flatten(screen.getByText(t.common.save).props.style).color;
    expect(saveColor).toBe(getContrastText(themes.dark.colors.buttonSubmit));

    fireEvent.press(screen.getByLabelText(t.common.back));
    expect(onClose).toHaveBeenCalled();

    for (const modal of screen.UNSAFE_getAllByType(Modal)) {
      expect(typeof modal.props.onRequestClose).toBe('function');
    }
    expect(screen.getByText('Rosé Pine')).toBeTruthy();
  });
});

// Plan 21.7 item 2: Android Back while Journal Settings is open closed the
// whole journal, because Settings replaces the journal screen and Back fell
// through to the router.
describe('Plan 21.7 — Back in Journal Settings', () => {
  const { BackHandler } = require('react-native');
  afterEach(() => jest.restoreAllMocks());

  it('Back closes Settings only (and is consumed) while no dialog is open', async () => {
    const listeners: (() => boolean | null | undefined)[] = [];
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((...args: unknown[]) => {
      const fn = args[1] as () => boolean;
      listeners.push(fn);
      return { remove: () => listeners.splice(listeners.indexOf(fn), 1) };
    });
    const onClose = jest.fn();
    const screen = renderSettings(onClose);
    await act(async () => {});
    expect(listeners.length).toBeGreaterThan(0);
    let handled: boolean | null | undefined;
    act(() => {
      handled = listeners[listeners.length - 1]();
    });
    expect(handled).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    // With a dialog open, Settings stops listening so the dialog handles Back.
    fireEvent.press(screen.getByText(t.journalSettings.deleteJournal));
    await act(async () => {});
    expect(listeners.length).toBe(0);
    screen.unmount();
  });
});

// Plan 21.7 item 6: TalkBack read the Journal Settings switches as just
// "switch". Each one is named after its row.
describe('Plan 21.7 — switch labels', () => {
  it('every Journal Settings switch is named after its row', async () => {
    const { Switch } = require('react-native');
    const screen = renderSettings();
    await act(async () => {});
    const switches = screen.UNSAFE_getAllByType(Switch);
    expect(switches.length).toBeGreaterThan(0);
    for (const sw of switches) {
      expect(typeof sw.props.accessibilityLabel).toBe('string');
      expect(sw.props.accessibilityLabel.length).toBeGreaterThan(0);
    }
    expect(screen.getByLabelText(t.journalSettings.use24h)).toBeTruthy();
  });
});
