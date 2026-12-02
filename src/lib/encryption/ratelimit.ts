import AsyncStorage from '@react-native-async-storage/async-storage';

const STORAGE_KEY_PREFIX = 'canto_unlock_rate_limit';

interface RateLimitState {
  attempts: number;
  lockedUntil: number;
  /** When the previous attempt was counted (0 if unknown). */
  lastAttemptAt: number;
}

/**
 * Escalating lockout tiers across cumulative failed attempts (never reset on
 * lockout expiry — only cleared on valid unlock via `reset()`):
 * - Attempts 1..5: allowed
 * - Attempt 6: 30s lockout
 * - Attempts 7..10: allowed
 * - Attempt 11: 5m lockout
 * - Attempts 12..15: allowed
 * - Attempt 16: 30m lockout
 * - Attempt >= 17: allowed if the previous attempt was at least 30m ago,
 *   otherwise another 30m lockout. That is one guess per 30 minutes, however
 *   long the user waited. Locking every attempt from 16 on would refuse even
 *   the correct password forever, because `attempt()` runs before
 *   verification.
 */
const SLOW_TIER_MS = 30 * 60_000;

function getLockoutDuration(attempts: number, sinceLastAttempt: number): number {
  if (attempts === 16) return SLOW_TIER_MS;
  if (attempts > 16) return sinceLastAttempt >= SLOW_TIER_MS ? 0 : SLOW_TIER_MS;
  if (attempts === 11) return 5 * 60_000; // 5 minutes
  if (attempts === 6) return 30_000; // 30 seconds
  return 0;
}

export interface UnlockRateLimiter {
  /** Returns true if the attempt is allowed, false if rate-limited. */
  attempt(): Promise<boolean>;
  /** Reset the limiter (e.g. after successful unlock). */
  reset(): Promise<void>;
  /** Returns remaining lockout time in ms, or 0 if not locked. */
  lockoutRemaining(): Promise<number>;
}

function storageKeyFor(scope?: string): string {
  return scope ? `${STORAGE_KEY_PREFIX}:${scope}` : STORAGE_KEY_PREFIX;
}

async function loadState(key: string): Promise<RateLimitState> {
  const raw = await AsyncStorage.getItem(key);
  if (!raw) return { attempts: 0, lockedUntil: 0, lastAttemptAt: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<RateLimitState>;
    const attempts =
      typeof parsed.attempts === 'number' &&
      Number.isFinite(parsed.attempts) &&
      parsed.attempts >= 0
        ? Math.floor(parsed.attempts)
        : 0;
    const lockedUntil =
      typeof parsed.lockedUntil === 'number' && Number.isFinite(parsed.lockedUntil)
        ? parsed.lockedUntil
        : 0;
    const lastAttemptAt =
      typeof parsed.lastAttemptAt === 'number' && Number.isFinite(parsed.lastAttemptAt)
        ? parsed.lastAttemptAt
        : 0;
    return { attempts, lockedUntil, lastAttemptAt };
  } catch {
    return { attempts: 0, lockedUntil: 0, lastAttemptAt: 0 };
  }
}

async function saveState(key: string, state: RateLimitState): Promise<void> {
  await AsyncStorage.setItem(key, JSON.stringify(state));
}

export function createUnlockRateLimiter(scope?: string): UnlockRateLimiter {
  const storageKey = storageKeyFor(scope);
  // Mutex to serialize concurrent attempt() and reset() calls
  let pending: Promise<unknown> = Promise.resolve();

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = pending.then(fn, fn);
    pending = next;
    return next;
  }

  return {
    attempt(): Promise<boolean> {
      return serialize(async () => {
        const state = await loadState(storageKey);
        const now = Date.now();

        if (now < state.lockedUntil) {
          return false;
        }

        // Lockout expired: lift the timer while preserving cumulative attempt
        // count so repeated failures escalate through 30s -> 5m -> 30m.
        if (state.lockedUntil > 0) {
          state.lockedUntil = 0;
        }

        state.attempts++;
        const lockout = getLockoutDuration(state.attempts, now - state.lastAttemptAt);
        state.lastAttemptAt = now;
        if (lockout > 0) {
          state.lockedUntil = now + lockout;
          await saveState(storageKey, state);
          return false;
        }

        await saveState(storageKey, state);
        return true;
      });
    },

    reset(): Promise<void> {
      return serialize(async () => {
        await AsyncStorage.removeItem(storageKey);
      });
    },

    async lockoutRemaining(): Promise<number> {
      const state = await loadState(storageKey);
      const now = Date.now();
      if (now < state.lockedUntil) {
        return state.lockedUntil - now;
      }
      return 0;
    },
  };
}
