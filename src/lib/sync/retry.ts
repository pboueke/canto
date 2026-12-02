export interface RetryOptions {
  attempts: number;
  delaysMs: number[];
  /** Return false when another attempt cannot change the outcome. */
  shouldRetry?: (error: unknown) => boolean;
  /** Runs after a failed attempt and before the delay/retry, e.g. to refresh credentials. */
  onAttempt?: (attemptNumber: number, error: unknown) => void | Promise<void>;
  /** Stops further attempts; a pending delay rejects immediately. */
  signal?: AbortSignal;
}

function abortError(): DOMException {
  return new DOMException('Retry cancelled', 'AbortError');
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function retryWithBackoff<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  function run(attempt: number): Promise<T> {
    if (opts.signal?.aborted) return Promise.reject(abortError());
    return fn().then(
      (value) => value,
      (err: unknown) => {
        const isLastAttempt = attempt >= opts.attempts;
        if (isLastAttempt || opts.signal?.aborted || opts.shouldRetry?.(err) === false) {
          return Promise.reject(err);
        }

        const delayIndex = Math.min(attempt - 1, opts.delaysMs.length - 1);
        const ms = opts.delaysMs[delayIndex];
        return Promise.resolve(opts.onAttempt?.(attempt, err))
          .then(() => delay(ms, opts.signal))
          .then(() => run(attempt + 1));
      },
    );
  }

  return run(1);
}
