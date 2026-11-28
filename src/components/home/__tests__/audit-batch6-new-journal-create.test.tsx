/**
 * Plan 21.6 (Batch 6) — NewJournalModal create flow (characterization test
 * guarding the CreateJournalForm / ZipImportFlow / CloudImportFlow split).
 *
 * Covers E2E-6.6 (Low).
 */
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';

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
jest.mock('@/contexts/GoogleAuthContext', () => ({
  useGoogleAuth: () => ({ isSignedIn: false, accessToken: null, getAccessToken: async () => null }),
}));
jest.mock('@/contexts/SyncManagerContext', () => ({ useSyncManager: () => ({ manager: null }) }));
jest.mock('@/hooks/useStorage', () => ({ getLocalStore: jest.fn() }));

import { NewJournalModal } from '../NewJournalModal';

const t = require('@/i18n/dictionaries').dictionaries.en;

describe('Plan 21.6 Batch 6 — NewJournalModal create flow', () => {
  it('E2E-6.6 (Low): passes every form field to onCreate and resets afterwards', async () => {
    const onCreate = jest.fn(async () => {});
    const screen = render(<NewJournalModal visible onClose={jest.fn()} onCreate={onCreate} />);
    fireEvent.changeText(screen.getByPlaceholderText(t.home.journalName), '  Travel  ');
    fireEvent.changeText(screen.getByPlaceholderText(t.home.password), 'correct horse battery');
    fireEvent.changeText(
      screen.getByPlaceholderText(t.home.confirmPassword),
      'correct horse battery',
    );
    await act(async () => {
      fireEvent.press(screen.getByText(t.common.create));
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Travel',
        icon: 'book',
        password: 'correct horse battery',
        kdfIterations: expect.any(Number),
      }),
    );
    expect(screen.getByPlaceholderText(t.home.journalName).props.value).toBe('');

    // Mismatched confirmation never creates.
    onCreate.mockClear();
    fireEvent.changeText(screen.getByPlaceholderText(t.home.journalName), 'Other');
    fireEvent.changeText(screen.getByPlaceholderText(t.home.password), 'a');
    fireEvent.changeText(screen.getByPlaceholderText(t.home.confirmPassword), 'b');
    await act(async () => {
      fireEvent.press(screen.getByText(t.common.create));
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(onCreate).not.toHaveBeenCalled();
  });
});
