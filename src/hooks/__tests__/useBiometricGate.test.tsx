/* eslint-disable @typescript-eslint/no-explicit-any */
import React from 'react';
import { Platform } from 'react-native';
import { render, waitFor } from '@testing-library/react-native';

const mockRouterReplace = jest.fn();
jest.mock('expo-router', () => ({
  router: {
    replace: (...args: any[]) => mockRouterReplace(...args),
  },
}));

const mockAuthenticateBiometric = jest.fn();
const mockGetBiometricKey = jest.fn();
jest.mock('@/lib/biometric', () => ({
  authenticateBiometric: (...args: any[]) => mockAuthenticateBiometric(...args),
  getBiometricKey: (...args: any[]) => mockGetBiometricKey(...args),
}));

const mockVerifyJournalKey = jest.fn();
jest.mock('@/hooks/useStorage', () => ({
  verifyJournalKey: (...args: any[]) => mockVerifyJournalKey(...args),
}));

jest.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: require('@/i18n/dictionaries').dictionaries.en }),
}));

const mockGetKey = jest.fn();
const mockSetKey = jest.fn();
const mockIsBiometricVerified = jest.fn();
const mockMarkBiometricVerified = jest.fn();
jest.mock('@/contexts/JournalKeyContext', () => ({
  useJournalKeys: () => ({
    getKey: (...args: any[]) => mockGetKey(...args),
    setKey: (...args: any[]) => mockSetKey(...args),
    isBiometricVerified: (...args: any[]) => mockIsBiometricVerified(...args),
    markBiometricVerified: (...args: any[]) => mockMarkBiometricVerified(...args),
  }),
}));

import { useBiometricGate } from '../useBiometricGate';

describe('useBiometricGate', () => {
  const origOS = Platform.OS;

  beforeEach(() => {
    jest.clearAllMocks();
    (Platform as any).OS = 'android';
    mockGetKey.mockReturnValue(null);
    mockIsBiometricVerified.mockReturnValue(false);
    mockAuthenticateBiometric.mockResolvedValue(true);
    mockGetBiometricKey.mockResolvedValue(null);
    mockVerifyJournalKey.mockResolvedValue('valid');
  });

  afterAll(() => {
    (Platform as any).OS = origOS;
  });

  function renderGate(props: { journalId?: string; biometric?: boolean; secure?: boolean }) {
    let latest = { biometricPending: false };
    function Harness() {
      latest = useBiometricGate({
        journalId: props.journalId,
        biometric: props.biometric,
        secure: props.secure,
      });
      return null;
    }
    const result = render(<Harness />);
    return { ...result, getLatest: () => latest };
  }

  it('does not gate when biometric is disabled or on web', () => {
    const r1 = renderGate({ journalId: 'j1', biometric: false, secure: false });
    expect(r1.getLatest().biometricPending).toBe(false);
    expect(mockAuthenticateBiometric).not.toHaveBeenCalled();

    (Platform as any).OS = 'web';
    const r2 = renderGate({ journalId: 'j1', biometric: true, secure: true });
    expect(r2.getLatest().biometricPending).toBe(false);
    expect(mockGetBiometricKey).not.toHaveBeenCalled();
  });

  it('unlocks a non-secure biometric journal via authenticateBiometric', async () => {
    const { getLatest } = renderGate({ journalId: 'j1', biometric: true, secure: false });
    expect(getLatest().biometricPending).toBe(true);

    await waitFor(() => {
      expect(getLatest().biometricPending).toBe(false);
    });
    expect(mockAuthenticateBiometric).toHaveBeenCalledTimes(1);
    expect(mockMarkBiometricVerified).toHaveBeenCalledWith('j1');
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('redirects to home when authenticateBiometric fails or throws', async () => {
    mockAuthenticateBiometric.mockResolvedValueOnce(false);
    renderGate({ journalId: 'j1', biometric: true, secure: false });

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith('/');
    });

    mockRouterReplace.mockClear();
    mockAuthenticateBiometric.mockRejectedValueOnce(new Error('hw error'));
    renderGate({ journalId: 'j2', biometric: true, secure: false });

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith('/');
    });
  });

  it('retrieves, verifies, and caches biometric key for a secure journal deep link', async () => {
    const storedKey = new Uint8Array(32).fill(9);
    mockGetBiometricKey.mockResolvedValueOnce(storedKey);
    mockVerifyJournalKey.mockResolvedValueOnce('valid');

    const { getLatest } = renderGate({ journalId: 'j-sec', biometric: true, secure: true });
    expect(getLatest().biometricPending).toBe(true);

    await waitFor(() => {
      expect(getLatest().biometricPending).toBe(false);
    });
    expect(mockSetKey).toHaveBeenCalledWith('j-sec', storedKey);
    expect(mockMarkBiometricVerified).toHaveBeenCalledWith('j-sec');
    expect(mockAuthenticateBiometric).not.toHaveBeenCalled();
  });

  it('zeroes invalid biometric key and redirects to home for secure journal', async () => {
    const staleKey = new Uint8Array(32).fill(4);
    mockGetBiometricKey.mockResolvedValueOnce(staleKey);
    mockVerifyJournalKey.mockRejectedValueOnce(new Error('corrupt'));

    renderGate({ journalId: 'j-bad', biometric: true, secure: true });

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith('/');
    });
    expect(staleKey.every((b) => b === 0)).toBe(true);
    expect(mockSetKey).not.toHaveBeenCalled();
  });

  it('zeroes valid biometric key if unmounted while verifying', async () => {
    let resolveVerify!: (v: string) => void;
    const key = new Uint8Array(32).fill(7);
    mockGetBiometricKey.mockResolvedValueOnce(key);
    mockVerifyJournalKey.mockReturnValueOnce(
      new Promise((r) => {
        resolveVerify = r;
      }),
    );

    const { unmount } = renderGate({ journalId: 'j-unmount', biometric: true, secure: true });
    await waitFor(() => expect(mockVerifyJournalKey).toHaveBeenCalled());
    unmount();
    resolveVerify('valid');
    await new Promise((r) => setTimeout(r, 10));
    expect(key.every((b) => b === 0)).toBe(true);
    expect(mockSetKey).not.toHaveBeenCalled();
  });
});
