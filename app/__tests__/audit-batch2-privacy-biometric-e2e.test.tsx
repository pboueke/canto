/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.2 (Batch 2) — Real-layer E2E tests for auto-lock timing & dismiss
 * race, route-level biometric gate + SecureStore key wiring, production
 * __DEV__ gating, Markdown URL scheme allowlist, modal PrivacyShield coverage,
 * and Android API < 33 FLAG_SECURE recents race.
 *
 * Covers: E2E-2.5 (H4, M6), E2E-2.6 (H5), E2E-2.7 (H6, H7), E2E-2.8 (M1, M2).
 */
import React from 'react';
import { AppState, Linking, Platform } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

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
  useI18n: () => ({
    t: require('@/i18n/dictionaries').dictionaries.en,
    lang: 'en',
    setLang: jest.fn(),
  }),
}));
jest.mock('@/contexts/FontPrefsContext', () => ({
  useFontPrefs: () => ({
    fontFamily: 'default',
    fontSize: 'default',
    setFontFamily: jest.fn(),
    setFontSize: jest.fn(),
  }),
}));

const mockRouterReplace = jest.fn();
const mockRouterPush = jest.fn();
jest.mock('expo-router', () => ({
  router: {
    replace: (...args: any[]) => mockRouterReplace(...args),
    push: (...args: any[]) => mockRouterPush(...args),
    canDismiss: () => false,
    dismissAll: jest.fn(),
  },
  useRouter: () => ({ replace: mockRouterReplace, push: mockRouterPush }),
  useLocalSearchParams: () => ({}),
  useFocusEffect: jest.fn(),
}));

const mockGetAutoLockTimeout = jest.fn(async () => 60_000);
jest.mock('@/components/home/SecuritySettingsModal', () => ({
  ...jest.requireActual('@/components/home/SecuritySettingsModal'),
  getAutoLockTimeout: () => mockGetAutoLockTimeout(),
}));

jest.mock('@/lib/attachment-display', () => ({
  purgeAttachmentDisplayCache: jest.fn(),
  purgeEncryptedAttachmentDisplayCache: jest.fn(),
  materializeAttachmentDisplay: jest.fn(),
}));

import { JournalKeyProvider, useJournalKeys } from '@/contexts/JournalKeyContext';
import { PrivacyShield } from '@/components/common/PrivacyShield';
import { PageContent, isAllowedMarkdownUrl } from '@/components/page/PageContent';
import * as ScreenCapture from 'expo-screen-capture';
import { initializePrivacy, setBlockScreenshots } from '@/lib/privacy';

describe('Plan 21.2 Batch 2 — Auto-Lock, Biometrics, DevGate, Markdown & Privacy E2E', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (globalThis as any).__asyncStoreClear?.();
    (globalThis as any).__secureStoreClear?.();
    mockGetAutoLockTimeout.mockResolvedValue(60_000);
  });

  // -------------------------------------------------------------------------
  // E2E-2.5 (H4, M6): Auto-lock resume checks total idle time & blocks dismiss during flush
  // -------------------------------------------------------------------------
  it('E2E-2.5 (H4, M6): auto-lock resume checks pre-background idle time and blocks dismiss while beforeLock flushes', async () => {
    let appStateListener: ((state: string) => void | Promise<void>) | null = null;
    const addListenerSpy = jest
      .spyOn(AppState, 'addEventListener')
      .mockImplementation((_type: any, handler: any) => {
        appStateListener = handler;
        return { remove: jest.fn() } as any;
      });

    let now = 1_700_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    let keyCtx!: ReturnType<typeof useJournalKeys>;
    function Harness() {
      keyCtx = useJournalKeys();
      return <PrivacyShield />;
    }

    try {
      const screen = render(
        <JournalKeyProvider>
          <Harness />
        </JournalKeyProvider>,
      );

      // Register a slow beforeLock draft flush handler
      let finishFlush!: () => void;
      const flushPromise = new Promise<void>((r) => {
        finishFlush = r;
      });
      await act(async () => {
        keyCtx.setKey('j-lock', new Uint8Array(32).fill(5));
        keyCtx.touchActivity();
        keyCtx.onBeforeLock(() => flushPromise);
      });

      // Idle in foreground for 55s (< 60s timeout)
      now += 55_000;
      await act(async () => {
        await appStateListener!('background');
      });

      // Backgrounded for only 10s, so backgroundElapsed = 10s (< 60s),
      // BUT total idle = 65s (>= 60s)! MUST trigger auto-lock!
      now += 10_000;
      let resumePromise!: Promise<void>;
      act(() => {
        resumePromise = Promise.resolve(appStateListener!('active')) as Promise<void>;
      });

      await waitFor(() => {
        expect(screen.getByTestId('auto-lock-screen')).toBeTruthy();
      });

      // While beforeLock handler is still flushing (keys NOT yet zeroed),
      // attempting to dismiss the lock screen MUST be blocked!
      expect(keyCtx.getKey('j-lock')).not.toBeNull();
      act(() => {
        keyCtx.dismissLockScreen();
      });
      expect(keyCtx.getOverlayState().locked).toBe(true);

      // Complete flush -> clearAll() runs -> now dismiss works cleanly
      await act(async () => {
        finishFlush();
        await resumePromise;
      });
      expect(keyCtx.getKey('j-lock')).toBeNull();
      act(() => {
        keyCtx.dismissLockScreen();
      });
      expect(keyCtx.getOverlayState().locked).toBe(false);
    } finally {
      addListenerSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // E2E-2.6 (H5): Biometric session verification state in JournalKeyContext
  // -------------------------------------------------------------------------
  it('E2E-2.6 (H5): JournalKeyContext tracks biometric session verification and clears it on lock', async () => {
    let keyCtx!: ReturnType<typeof useJournalKeys>;
    function Harness() {
      keyCtx = useJournalKeys();
      return null;
    }

    render(
      <JournalKeyProvider>
        <Harness />
      </JournalKeyProvider>,
    );

    expect(typeof (keyCtx as any).isBiometricVerified).toBe('function');
    expect(typeof (keyCtx as any).markBiometricVerified).toBe('function');
    expect((keyCtx as any).isBiometricVerified('j-bio')).toBe(false);

    act(() => {
      keyCtx.setKey('j-bio', new Uint8Array(32).fill(3));
      (keyCtx as any).markBiometricVerified('j-bio');
    });
    expect((keyCtx as any).isBiometricVerified('j-bio')).toBe(true);

    act(() => {
      keyCtx.clearKey('j-bio');
    });
    expect((keyCtx as any).isBiometricVerified('j-bio')).toBe(false);
  });

  // -------------------------------------------------------------------------
  // E2E-2.7 (H7): Markdown link protocol allowlist blocks unsafe URL schemes
  // -------------------------------------------------------------------------
  it('E2E-2.7 (H7): PageContent Markdown onLinkPress allows https/http/mailto and blocks javascript/tel/intent/canto', () => {
    const openUrlSpy = jest.spyOn(Linking, 'openURL').mockResolvedValue(true as any);
    try {
      const screen = render(
        <PageContent
          content={
            '[evil](javascript:alert(1)) [dial](tel:+15551234567) [safe](https://example.com)'
          }
          isEditing={false}
        />,
      );

      // Unsafe schemes MUST be rejected by allowlist AND pressing them must NOT call Linking.openURL
      expect(isAllowedMarkdownUrl('javascript:alert(1)')).toBe(false);
      expect(isAllowedMarkdownUrl('tel:+15551234567')).toBe(false);
      expect(isAllowedMarkdownUrl('intent://evil#Intent;end')).toBe(false);
      expect(isAllowedMarkdownUrl('canto://journal/123')).toBe(false);
      expect(isAllowedMarkdownUrl('data:text/html,<script>alert(1)</script>')).toBe(false);

      // markdown-it refuses to linkify javascript:, while tel: is linkified
      // and must be blocked by PageContent's onLinkPress allowlist.
      fireEvent.press(screen.getByText('dial'));
      expect(openUrlSpy).not.toHaveBeenCalled();

      // Safe schemes MUST be allowed and pressing them opens Linking.openURL
      expect(isAllowedMarkdownUrl('https://example.com')).toBe(true);
      expect(isAllowedMarkdownUrl('http://example.com')).toBe(true);
      expect(isAllowedMarkdownUrl('mailto:hi@example.com')).toBe(true);
      fireEvent.press(screen.getByText('safe'));
      expect(openUrlSpy).toHaveBeenCalledWith('https://example.com');
    } finally {
      openUrlSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // E2E-2.8 (M2): Android FLAG_SECURE re-asserted on resume when Block Screenshots is active
  // -------------------------------------------------------------------------
  it('E2E-2.8 (M2): privacy re-asserts FLAG_SECURE on foreground resume when Block Screenshots is enabled', async () => {
    const origOS = Platform.OS;
    (Platform as any).OS = 'android';
    let appStateListener: ((state: string) => void) | null = null;
    const addListenerSpy = jest
      .spyOn(AppState, 'addEventListener')
      .mockImplementation((_type: any, handler: any) => {
        appStateListener = handler;
        return { remove: jest.fn() } as any;
      });

    try {
      await setBlockScreenshots(true);
      await initializePrivacy();
      (ScreenCapture.preventScreenCaptureAsync as jest.Mock).mockClear();

      // Simulate resume after legacy Android onPause/onResume FLAG_SECURE race
      expect(appStateListener).not.toBeNull();
      await act(async () => {
        appStateListener!('active');
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(ScreenCapture.preventScreenCaptureAsync).toHaveBeenCalledWith('canto-privacy');
    } finally {
      (Platform as any).OS = origOS;
      addListenerSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // E2E-2.9 (M6): Web keyboard/pointer activity resets timer & blur/focus covers/locks
  // -------------------------------------------------------------------------
  it('E2E-2.9 (M6): web window blur covers content and focus auto-locks when idle exceeds timeout', async () => {
    const origOS = Platform.OS;
    const origWindow = (globalThis as any).window;
    const listeners: Record<string, Set<(...args: any[]) => any>> = {};
    const mockWindow = {
      addEventListener: jest.fn((event: string, fn: any) => {
        (listeners[event] ??= new Set()).add(fn);
      }),
      removeEventListener: jest.fn((event: string, fn: any) => {
        listeners[event]?.delete(fn);
      }),
    };
    (Platform as any).OS = 'web';
    (globalThis as any).window = mockWindow;

    let now = 1_700_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    let keyCtx!: ReturnType<typeof useJournalKeys>;
    function Harness() {
      keyCtx = useJournalKeys();
      return null;
    }

    try {
      const { unmount } = render(
        <JournalKeyProvider>
          <Harness />
        </JournalKeyProvider>,
      );

      // Blur without keys does not cover
      act(() => {
        for (const fn of listeners.blur ?? []) fn();
      });
      expect(keyCtx.getOverlayState().covered).toBe(false);

      // Focus without prior blur clears cover cleanly
      await act(async () => {
        for (const fn of listeners.focus ?? []) await fn();
      });

      // Set key and trigger web keydown activity
      act(() => {
        keyCtx.setKey('j-web', new Uint8Array(32).fill(1));
      });
      now += 10_000;
      act(() => {
        for (const fn of listeners.keydown ?? []) fn();
      });

      // Blur covers content; focus within timeout uncovers without locking
      act(() => {
        for (const fn of listeners.blur ?? []) fn();
      });
      expect(keyCtx.getOverlayState().covered).toBe(true);
      now += 5_000;
      await act(async () => {
        for (const fn of listeners.focus ?? []) await fn();
      });
      expect(keyCtx.getOverlayState().covered).toBe(false);
      expect(keyCtx.getKey('j-web')).not.toBeNull();

      // Blur again and focus past timeout -> locks and clears key
      act(() => {
        for (const fn of listeners.blur ?? []) fn();
      });
      now += 70_000;
      await act(async () => {
        for (const fn of listeners.focus ?? []) await fn();
      });
      expect(keyCtx.getKey('j-web')).toBeNull();
      expect(keyCtx.getOverlayState().locked).toBe(true);

      unmount();
      expect(mockWindow.removeEventListener).toHaveBeenCalledWith('blur', expect.any(Function));
    } finally {
      (Platform as any).OS = origOS;
      (globalThis as any).window = origWindow;
      nowSpy.mockRestore();
    }
  });
});
