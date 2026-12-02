/**
 * Plan 21.5 (Batch 5) — RootLayout splash and status bar.
 *
 * Covers E2E-5.3 (M5): the splash screen always hides (preference reads or
 * font loading may fail), preference writes never reject unhandled, and the
 * status bar follows the theme.
 */
import React from 'react';
import { act, render } from '@testing-library/react-native';

const mockHideAsync = jest.fn(async () => {});
jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(async () => {}),
  hideAsync: () => mockHideAsync(),
}));
let mockFonts: [boolean, Error | null] = [true, null];
jest.mock('expo-font', () => ({ useFonts: () => mockFonts }));
const mockStatusBar = jest.fn();
jest.mock('expo-status-bar', () => ({
  StatusBar: (props: unknown) => {
    mockStatusBar(props);
    return null;
  },
}));
jest.mock('expo-router', () => {
  const Stack = () => null;
  Stack.Screen = () => null;
  return { Stack };
});
jest.mock('@/contexts/GoogleAuthContext', () => ({
  GoogleAuthProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/contexts/SyncManagerContext', () => ({
  SyncManagerProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/contexts/CalendarScrollContext', () => ({
  CalendarScrollProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/contexts/JournalKeyContext', () => ({
  JournalKeyProvider: ({ children }: { children: React.ReactNode }) => children,
  useJournalKeys: () => ({ touchActivity: jest.fn() }),
}));
jest.mock('@/components/common/AutoLockModal', () => ({ AutoLockModal: () => null }));
jest.mock('@/components/common/PrivacyShield', () => ({ PrivacyShield: () => null }));
jest.mock('@/lib/privacy', () => ({ initializePrivacy: jest.fn(async () => {}) }));
jest.mock('@/lib/attachment-display', () => ({ scavengeAttachmentDisplayCache: jest.fn() }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { I18nManager, Platform } from 'react-native';
import RootLayout from '../_layout';

describe('Plan 21.5 Batch 5 — RootLayout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (globalThis as { __asyncStoreClear?: () => void }).__asyncStoreClear?.();
    mockFonts = [true, null];
  });

  it('E2E-5.3 (M5): hides the splash when preferences cannot be read', async () => {
    jest.spyOn(AsyncStorage, 'getItem').mockRejectedValueOnce(new Error('storage offline'));
    render(<RootLayout />);
    await act(async () => {});
    expect(mockHideAsync).toHaveBeenCalled();
    expect(mockStatusBar).toHaveBeenCalledWith(expect.objectContaining({ style: 'dark' }));
  });

  it('E2E-5.3 (M5): hides the splash when fonts fail to load and follows a dark theme', async () => {
    mockFonts = [false, new Error('font missing')];
    await AsyncStorage.setItem('canto:theme', 'dark');
    render(<RootLayout />);
    await act(async () => {});
    expect(mockHideAsync).toHaveBeenCalled();
    expect(mockStatusBar).toHaveBeenLastCalledWith(expect.objectContaining({ style: 'light' }));
  });

  it('E2E-5.7 (Low): Arabic switches native layout to right-to-left', async () => {
    const allow = jest.spyOn(I18nManager, 'allowRTL').mockImplementation(() => {});
    const force = jest.spyOn(I18nManager, 'forceRTL').mockImplementation(() => {});
    await AsyncStorage.setItem('canto:lang', 'ar');
    render(<RootLayout />);
    await act(async () => {});
    expect(allow).toHaveBeenCalledWith(true);
    expect(force).toHaveBeenCalledWith(true);
    allow.mockRestore();
    force.mockRestore();
  });

  it('E2E-5.7 (Low): Web sets the document direction and language', async () => {
    const original = Platform.OS;
    const documentElement = { dir: '', lang: '' };
    (globalThis as { document?: unknown }).document = { documentElement };
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      await AsyncStorage.setItem('canto:lang', 'ar');
      const screen = render(<RootLayout />);
      await act(async () => {});
      expect(documentElement).toEqual({ dir: 'rtl', lang: 'ar' });
      screen.unmount();

      await AsyncStorage.setItem('canto:lang', 'pt');
      render(<RootLayout />);
      await act(async () => {});
      expect(documentElement).toEqual({ dir: 'ltr', lang: 'pt' });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: original, configurable: true });
      delete (globalThis as { document?: unknown }).document;
    }
  });
});
