import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AuthSessionResult } from 'expo-auth-session';
import * as Google from 'expo-auth-session/providers/google';
import * as WebBrowser from 'expo-web-browser';
import { GOOGLE_CREDENTIALS } from '../../google-credentials';
import { signInErrorCode, type SignInResult } from '@/lib/signInResult';

export type { SignInResult } from '@/lib/signInResult';

WebBrowser.maybeCompleteAuthSession();

const SCOPES = [
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/drive.file',
];

const STORAGE_KEY = 'canto-google-auth';
const USERINFO_ENDPOINT = 'https://www.googleapis.com/userinfo/v2/me';
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
const RETENTION_OPTIONS: readonly number[] = [0, 1, 7, 30];

export type RetentionDays = 0 | 1 | 7 | 30;

export interface GoogleUser {
  email: string;
  name: string;
  photo?: string;
}

interface GoogleAuthState {
  user: GoogleUser | null;
  accessToken: string | null;
  getAccessToken: () => Promise<string | null>;
  /** Force a new token after the API rejected the current one (401). */
  refreshAccessToken: () => Promise<string | null>;
  isSignedIn: boolean;
  isLoading: boolean;
  signIn: () => Promise<SignInResult>;
  signOut: () => Promise<void>;
  retentionDays: RetentionDays;
  setRetentionDays: (days: RetentionDays) => void;
}

interface StoredAuth {
  accessToken: string;
  tokenExpiresAt: number;
  user: GoogleUser;
  storedAt: number;
  retentionDays: RetentionDays;
}

const AUTH_TIMEOUT_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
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

function isValidStoredAuth(data: unknown): data is StoredAuth {
  if (!data || typeof data !== 'object') return false;
  const o = data as Record<string, unknown>;
  const user = o.user as Record<string, unknown> | null | undefined;
  return (
    typeof o.accessToken === 'string' &&
    o.accessToken.length > 0 &&
    typeof o.tokenExpiresAt === 'number' &&
    Number.isFinite(o.tokenExpiresAt) &&
    typeof o.storedAt === 'number' &&
    Number.isFinite(o.storedAt) &&
    typeof o.retentionDays === 'number' &&
    RETENTION_OPTIONS.includes(o.retentionDays) &&
    !!user &&
    typeof user === 'object' &&
    typeof user.email === 'string' &&
    typeof user.name === 'string' &&
    (user.photo === undefined || typeof user.photo === 'string')
  );
}

function readStoredAuth(): StoredAuth | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!isValidStoredAuth(data)) {
      localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    // Check retention policy
    if (data.retentionDays > 0) {
      const expiresAt = data.storedAt + data.retentionDays * 24 * 60 * 60 * 1000;
      if (Date.now() > expiresAt) {
        localStorage.removeItem(STORAGE_KEY);
        return null;
      }
    }
    return data;
  } catch {
    localStorage.removeItem(STORAGE_KEY);
    return null;
  }
}

function writeStoredAuth(auth: StoredAuth): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(auth));
}

function clearStoredAuth(): void {
  localStorage.removeItem(STORAGE_KEY);
}

async function fetchUserInfo(token: string): Promise<GoogleUser | null> {
  try {
    const res = await fetch(USERINFO_ENDPOINT, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const info = await res.json();
    return {
      email: info.email,
      name: info.name ?? info.email,
      photo: info.picture ?? undefined,
    };
  } catch {
    return null;
  }
}

export function GoogleAuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<GoogleUser | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [retentionDays, setRetentionDaysState] = useState<RetentionDays>(7);

  const tokenExpiresAtRef = useRef<number>(0);
  const accessTokenRef = useRef<string | null>(null);
  const userRef = useRef<GoogleUser | null>(null);
  const retentionDaysRef = useRef<RetentionDays>(7);
  const promptAsyncRef = useRef<(() => Promise<AuthSessionResult>) | null>(null);

  // Implicit flow: returns access token directly in the URL hash, no code exchange needed.
  // Google's web OAuth clients require a client_secret for authorization code flow,
  // which is not safe to embed in a SPA. Implicit flow avoids this.
  const [request, response, promptAsync] = Google.useAuthRequest({
    webClientId: GOOGLE_CREDENTIALS.webClientId,
    scopes: SCOPES,
  });

  // Keep promptAsync ref current for silent re-auth
  useEffect(() => {
    promptAsyncRef.current = promptAsync;
  }, [promptAsync]);

  /** Adopt a token and persist it, keeping the session's original retention window. */
  const applyToken = useCallback((token: string, expiresIn: number, signedInUser?: GoogleUser) => {
    const expiresAt = Date.now() + expiresIn * 1000;
    accessTokenRef.current = token;
    tokenExpiresAtRef.current = expiresAt;
    setAccessToken(token);
    const sessionUser = signedInUser ?? userRef.current;
    if (!sessionUser) return;
    const stored = readStoredAuth();
    writeStoredAuth({
      accessToken: token,
      tokenExpiresAt: expiresAt,
      user: sessionUser,
      storedAt: stored?.storedAt ?? Date.now(),
      retentionDays: stored?.retentionDays ?? retentionDaysRef.current,
    });
  }, []);

  /** Drop only the credential: the user stays signed in until retention or sign-out. */
  const dropToken = useCallback(() => {
    accessTokenRef.current = null;
    tokenExpiresAtRef.current = 0;
    setAccessToken(null);
  }, []);

  // Restore session from localStorage on mount
  useEffect(() => {
    (async () => {
      const stored = readStoredAuth();
      if (!stored) {
        setIsLoading(false);
        return;
      }
      retentionDaysRef.current = stored.retentionDays;
      setRetentionDaysState(stored.retentionDays);
      // Access tokens last ~1 h, but the session lasts its retention period.
      // Restore the user without opening a popup (browsers block popups that
      // no user gesture started); the next user-initiated sync re-authenticates.
      userRef.current = stored.user;
      setUser(stored.user);

      if (stored.tokenExpiresAt > Date.now()) {
        // Verify the token still works by fetching user info
        const userInfo = await fetchUserInfo(stored.accessToken);
        if (userInfo) {
          accessTokenRef.current = stored.accessToken;
          tokenExpiresAtRef.current = stored.tokenExpiresAt;
          setAccessToken(stored.accessToken);
          userRef.current = userInfo;
          setUser(userInfo);
        }
      }
      setIsLoading(false);
    })();
  }, []);

  // Handle auth response after user signs in (implicit flow)
  useEffect(() => {
    if (response?.type !== 'success') return;

    const { authentication } = response;
    if (!authentication?.accessToken) return;

    const token = authentication.accessToken;
    const expiresIn = authentication.expiresIn ?? 3600;

    (async () => {
      const userInfo = await fetchUserInfo(token);
      if (userInfo) {
        userRef.current = userInfo;
        setUser(userInfo);
      }
      applyToken(token, expiresIn, userInfo ?? undefined);
    })();
  }, [response, applyToken]);

  const refreshAccessToken = useCallback(async (): Promise<string | null> => {
    // A rejected token must never be returned again, even if its clock says
    // it is still fresh.
    if (promptAsyncRef.current) {
      try {
        const result = await withTimeout(
          promptAsyncRef.current(),
          AUTH_TIMEOUT_MS,
          'Silent re-auth',
        );
        if (result.type === 'success' && result.authentication?.accessToken) {
          const newToken = result.authentication.accessToken;
          applyToken(newToken, result.authentication.expiresIn ?? 3600);
          return newToken;
        }
      } catch {
        // Popup blocked, dismissed, or timed out — keep the session.
      }
    }
    dropToken();
    return null;
  }, [applyToken, dropToken]);

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    // If token is still fresh, return it
    if (accessTokenRef.current && Date.now() < tokenExpiresAtRef.current) {
      return accessTokenRef.current;
    }
    // Token expired — try re-auth (user already granted consent)
    return refreshAccessToken();
  }, [refreshAccessToken]);

  const signIn = useCallback(async (): Promise<SignInResult> => {
    // The auth request loads asynchronously; a tap before then can't open Google.
    if (!request) return { status: 'error', code: 'not-ready' };
    try {
      const result = await promptAsync();
      if (result.type === 'success') return { status: 'success' };
      if (result.type === 'error') {
        const code =
          signInErrorCode(result.error) !== 'unknown'
            ? signInErrorCode(result.error)
            : (result.params?.error ?? 'unknown');
        console.error('[Canto] Sign-in error:', result.error ?? result.params);
        return { status: 'error', code };
      }
      // dismiss / cancel / locked: the user closed the popup or one is already open.
      return { status: 'cancelled' };
    } catch (error: unknown) {
      // e.g. the browser blocked the popup.
      console.error('[Canto] Sign-in error:', error);
      return { status: 'error', code: signInErrorCode(error) };
    }
  }, [request, promptAsync]);

  const signOut = useCallback(async () => {
    const token = accessTokenRef.current ?? readStoredAuth()?.accessToken;
    if (token) {
      // Best-effort: a revoked token cannot be replayed from storage or history.
      void fetch(REVOKE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `token=${encodeURIComponent(token)}`,
      }).catch(() => undefined);
    }
    userRef.current = null;
    setUser(null);
    dropToken();
    clearStoredAuth();
  }, [dropToken]);

  const setRetentionDays = useCallback((days: RetentionDays) => {
    retentionDaysRef.current = days;
    setRetentionDaysState(days);
    const stored = readStoredAuth();
    if (stored) {
      writeStoredAuth({ ...stored, retentionDays: days, storedAt: Date.now() });
    }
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
        retentionDays,
        setRetentionDays,
      }}
    >
      {children}
    </GoogleAuthCtx.Provider>
  );
}
