import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import {
  GoogleSignin,
  isSuccessResponse,
  statusCodes,
} from '@react-native-google-signin/google-signin';
import { GOOGLE_CREDENTIALS } from '../../google-credentials';
import { signInErrorCode, type SignInResult } from '@/lib/signInResult';

export type { SignInResult } from '@/lib/signInResult';

const SCOPES = [
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/drive.file',
];

export type RetentionDays = 0 | 1 | 7 | 30;

export interface GoogleUser {
  email: string;
  name: string;
  photo?: string;
}

interface GoogleAuthState {
  user: GoogleUser | null;
  accessToken: string | null;
  /** Always returns a fresh token (Google Play Services handles refresh). Use this for API calls. */
  getAccessToken: () => Promise<string | null>;
  /** Replace a token the API rejected (401); never returns that same cached token. */
  refreshAccessToken: () => Promise<string | null>;
  isSignedIn: boolean;
  isLoading: boolean;
  signIn: () => Promise<SignInResult>;
  signOut: () => Promise<void>;
  /** Web only — session retention period. No-op on native. */
  retentionDays: RetentionDays;
  setRetentionDays: (days: RetentionDays) => void;
}

const GoogleAuthCtx = createContext<GoogleAuthState>({
  user: null,
  accessToken: null,
  getAccessToken: async () => null,
  refreshAccessToken: async () => null,
  isSignedIn: false,
  isLoading: true,
  signIn: async () => ({ status: 'error', code: 'not-ready' }),
  signOut: async () => {},
  retentionDays: 7,
  setRetentionDays: () => {},
});

export function useGoogleAuth() {
  return useContext(GoogleAuthCtx);
}

const hasValidCredentials =
  !!GOOGLE_CREDENTIALS.webClientId && !GOOGLE_CREDENTIALS.webClientId.startsWith('REPLACE_ME');

if (hasValidCredentials) {
  GoogleSignin.configure({
    webClientId: GOOGLE_CREDENTIALS.webClientId,
    scopes: SCOPES,
  });
}

export function GoogleAuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<GoogleUser | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(hasValidCredentials);
  const accessTokenRef = useRef<string | null>(null);

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    try {
      const { accessToken: token } = await GoogleSignin.getTokens();
      accessTokenRef.current = token;
      setAccessToken(token);
      return token;
    } catch {
      return null;
    }
  }, []);

  // Android caches the access token; after Drive rejects it, getTokens()
  // would return the same token until the cache entry is cleared.
  const refreshAccessToken = useCallback(async (): Promise<string | null> => {
    const stale = accessTokenRef.current;
    if (stale) {
      try {
        await GoogleSignin.clearCachedAccessToken(stale);
      } catch {
        // Best-effort; getTokens() still reports the current token state.
      }
    }
    return getAccessToken();
  }, [getAccessToken]);

  const setUserFromSignIn = useCallback(
    (data: { user: { email: string; name: string | null; photo: string | null } }) => {
      setUser({
        email: data.user.email,
        name: data.user.name ?? data.user.email,
        photo: data.user.photo ?? undefined,
      });
    },
    [],
  );

  // Try silent sign-in on mount (restores previous session)
  useEffect(() => {
    if (!hasValidCredentials) return;
    (async () => {
      try {
        const response = await GoogleSignin.signInSilently();
        if (response.type === 'success') {
          setUserFromSignIn(response.data);
          await getAccessToken();
        }
      } catch (error: unknown) {
        // No previous session — user needs to sign in manually
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error as { code: string }).code === statusCodes.SIGN_IN_REQUIRED
        ) {
          // Expected — no-op
        } else {
          console.warn('[Canto] Silent sign-in error:', error);
        }
      } finally {
        setIsLoading(false);
      }
    })();
  }, [getAccessToken, setUserFromSignIn]);

  const signIn = useCallback(async (): Promise<SignInResult> => {
    if (!hasValidCredentials) return { status: 'error', code: 'not-configured' };
    try {
      await GoogleSignin.hasPlayServices();
      const response = await GoogleSignin.signIn();
      if (isSuccessResponse(response)) {
        setUserFromSignIn(response.data);
        await getAccessToken();
        return { status: 'success' };
      }
      // The user closed the account picker.
      return { status: 'cancelled' };
    } catch (error: unknown) {
      const code = signInErrorCode(error);
      if (code === statusCodes.SIGN_IN_CANCELLED) return { status: 'cancelled' };
      console.error('[Canto] Sign-in error:', error);
      return { status: 'error', code };
    }
  }, [getAccessToken, setUserFromSignIn]);

  const signOut = useCallback(async () => {
    try {
      await GoogleSignin.signOut();
    } catch {
      // Best-effort
    }
    accessTokenRef.current = null;
    setUser(null);
    setAccessToken(null);
  }, []);

  return (
    <GoogleAuthCtx.Provider
      value={{
        user,
        accessToken,
        getAccessToken,
        refreshAccessToken,
        isSignedIn: !!accessToken,
        isLoading,
        signIn,
        signOut,
        retentionDays: 7,
        setRetentionDays: () => {},
      }}
    >
      {children}
    </GoogleAuthCtx.Provider>
  );
}
