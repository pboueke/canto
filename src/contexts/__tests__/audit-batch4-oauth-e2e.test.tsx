/**
 * Plan 21.4 (Batch 4) — OAuth refresh E2E tests for the native and Web Google
 * auth providers.
 *
 * Covers:
 * - E2E-4.7 (H13): Android clears the stale cached token before refreshing;
 *   Web force-refreshes past a rejected cached token, persists refreshed
 *   tokens, keeps the session on popup failure and beyond the 1 h token
 *   lifetime, validates stored auth strictly, and revokes on sign-out.
 */
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react-native';

jest.mock('../../../google-credentials', () => ({
  GOOGLE_CREDENTIALS: {
    webClientId: 'test-web-client-id.apps.googleusercontent.com',
  },
}));

jest.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: {
    configure: jest.fn(),
    getTokens: jest.fn(),
    clearCachedAccessToken: jest.fn(),
    signInSilently: jest.fn(),
    signIn: jest.fn(),
    signOut: jest.fn(),
    hasPlayServices: jest.fn(),
  },
  isSuccessResponse: (r: { type: string }) => r.type === 'success',
  statusCodes: { SIGN_IN_REQUIRED: 'SIGN_IN_REQUIRED', SIGN_IN_CANCELLED: 'SIGN_IN_CANCELLED' },
}));

let mockPromptAsync: jest.Mock = jest.fn();
jest.mock('expo-auth-session/providers/google', () => ({
  useAuthRequest: () => [{}, null, mockPromptAsync],
}));

const mockFetch = jest.fn();
Object.defineProperty(global, 'fetch', { value: mockFetch, writable: true });

const storageMap = new Map<string, string>();
Object.defineProperty(global, 'localStorage', {
  value: {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, val: string) => storageMap.set(key, val),
    removeItem: (key: string) => storageMap.delete(key),
  },
  writable: true,
});

import * as NativeAuth from '../GoogleAuthContext';
import * as WebAuth from '../GoogleAuthContext.web';

const { GoogleSignin } = jest.requireMock('@react-native-google-signin/google-signin');
const STORAGE_KEY = 'canto-google-auth';
const HOUR = 60 * 60 * 1000;
const user = { email: 'a@example.com', name: 'A' };

function nativeWrapper({ children }: { children: ReactNode }) {
  return <NativeAuth.GoogleAuthProvider>{children}</NativeAuth.GoogleAuthProvider>;
}
function webWrapper({ children }: { children: ReactNode }) {
  return <WebAuth.GoogleAuthProvider>{children}</WebAuth.GoogleAuthProvider>;
}

function userInfoOk() {
  return { ok: true, json: async () => ({ email: user.email, name: user.name }) };
}

function stored(overrides: Record<string, unknown> = {}) {
  storageMap.set(
    STORAGE_KEY,
    JSON.stringify({
      accessToken: 'stored-tok',
      tokenExpiresAt: Date.now() + HOUR,
      user,
      storedAt: Date.now(),
      retentionDays: 7,
      ...overrides,
    }),
  );
}

describe('Plan 21.4 Batch 4 — OAuth refresh E2E', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storageMap.clear();
    mockPromptAsync = jest.fn();
    mockFetch.mockReset();
  });

  it('E2E-4.7 (H13): Android refresh without a cached token asks Play Services directly', async () => {
    GoogleSignin.signInSilently.mockRejectedValue({ code: 'SIGN_IN_REQUIRED' });
    GoogleSignin.getTokens.mockResolvedValueOnce({ accessToken: 'tok-first' });
    const { result } = renderHook(() => NativeAuth.useGoogleAuth(), { wrapper: nativeWrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    let refreshed: string | null = null;
    await act(async () => {
      refreshed = await result.current.refreshAccessToken();
    });
    expect(refreshed).toBe('tok-first');
    expect(GoogleSignin.clearCachedAccessToken).not.toHaveBeenCalled();

    // A failing cache clear still falls through to getTokens().
    GoogleSignin.clearCachedAccessToken.mockRejectedValueOnce(new Error('no cache'));
    GoogleSignin.getTokens.mockResolvedValueOnce({ accessToken: 'tok-second' });
    await act(async () => {
      refreshed = await result.current.refreshAccessToken();
    });
    expect(refreshed).toBe('tok-second');
  });

  it('E2E-4.7 (H13): Android refresh clears the rejected cached token before asking Play Services again', async () => {
    GoogleSignin.signInSilently.mockResolvedValue({
      type: 'success',
      data: { user: { email: user.email, name: user.name, photo: null } },
    });
    GoogleSignin.getTokens
      .mockResolvedValueOnce({ accessToken: 'tok-1' })
      .mockResolvedValueOnce({ accessToken: 'tok-2' });
    const { result } = renderHook(() => NativeAuth.useGoogleAuth(), { wrapper: nativeWrapper });
    await waitFor(() => expect(result.current.accessToken).toBe('tok-1'));

    let refreshed: string | null = null;
    await act(async () => {
      refreshed = await result.current.refreshAccessToken();
    });
    expect(refreshed).toBe('tok-2');
    expect(GoogleSignin.clearCachedAccessToken).toHaveBeenCalledWith('tok-1');
    expect(GoogleSignin.clearCachedAccessToken.mock.invocationCallOrder[0]).toBeLessThan(
      GoogleSignin.getTokens.mock.invocationCallOrder[1],
    );
    expect(result.current.accessToken).toBe('tok-2');
  });

  it('E2E-4.7 (H13): Web refresh bypasses the rejected cached token, persists the result, and keeps the session on failure', async () => {
    const storedAt = Date.now() - 2 * HOUR;
    stored({ storedAt });
    mockFetch.mockResolvedValue(userInfoOk());
    const { result } = renderHook(() => WebAuth.useGoogleAuth(), { wrapper: webWrapper });
    await waitFor(() => expect(result.current.accessToken).toBe('stored-tok'));

    // The cached token is still "fresh" by its clock, but Drive rejected it.
    mockPromptAsync.mockResolvedValueOnce({
      type: 'success',
      authentication: { accessToken: 'new-tok', expiresIn: 3600 },
    });
    let refreshed: string | null = null;
    await act(async () => {
      refreshed = await result.current.refreshAccessToken();
    });
    expect(refreshed).toBe('new-tok');
    const persisted = JSON.parse(storageMap.get(STORAGE_KEY)!);
    expect(persisted.accessToken).toBe('new-tok');
    expect(persisted.storedAt).toBe(storedAt);
    expect(persisted.tokenExpiresAt).toBeGreaterThan(Date.now());

    // A blocked/failed popup does not wipe the signed-in user or retention record.
    mockPromptAsync.mockRejectedValueOnce(new Error('popup blocked'));
    await act(async () => {
      refreshed = await result.current.refreshAccessToken();
    });
    expect(refreshed).toBeNull();
    expect(result.current.user).toEqual(user);
    expect(storageMap.has(STORAGE_KEY)).toBe(true);

    // Sign-out revokes the token best-effort and clears the session.
    mockFetch.mockClear();
    mockFetch.mockResolvedValue({ ok: true });
    await act(async () => {
      await result.current.signOut();
    });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/revoke',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(storageMap.has(STORAGE_KEY)).toBe(false);
    expect(result.current.user).toBeNull();
  });

  it('E2E-4.7 (H13): Web keeps a retained session past the 1 h token lifetime and rejects malformed stored auth', async () => {
    stored({ tokenExpiresAt: Date.now() - HOUR, storedAt: Date.now() - 3 * HOUR });
    const { result } = renderHook(() => WebAuth.useGoogleAuth(), { wrapper: webWrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.user).toEqual(user);
    expect(result.current.isSignedIn).toBe(false);
    expect(storageMap.has(STORAGE_KEY)).toBe(true);
    expect(mockPromptAsync).not.toHaveBeenCalled();

    for (const malformed of [
      { tokenExpiresAt: 'soon' },
      { user: { name: 'no email' } },
      { user: { ...user, photo: 42 } },
      { retentionDays: 3 },
    ]) {
      storageMap.clear();
      stored(malformed);
      const view = renderHook(() => WebAuth.useGoogleAuth(), { wrapper: webWrapper });
      await waitFor(() => expect(view.result.current.isLoading).toBe(false));
      expect(view.result.current.user).toBeNull();
      expect(storageMap.has(STORAGE_KEY)).toBe(false);
      view.unmount();
    }
  });
});
