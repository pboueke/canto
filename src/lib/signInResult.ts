/**
 * How an interactive sign-in ended. Callers show a message for `error`
 * (with the provider's code, e.g. '10' for DEVELOPER_ERROR) and stay quiet
 * for `cancelled`.
 */
export type SignInResult =
  | { status: 'success' }
  | { status: 'cancelled' }
  | { status: 'error'; code: string };

/** The provider's error code (string or number), or 'unknown'. */
export function signInErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === 'string' && code) return code;
    if (typeof code === 'number') return String(code);
  }
  return 'unknown';
}
