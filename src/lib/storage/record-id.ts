/**
 * Journal, page, attachment, and generation ids become path segments (native
 * files) and key segments (web IndexedDB). Enforce a strict filename-safe
 * allowlist so route parameters or imported archive fields can never traverse
 * directories, inject control characters, or collide with key prefixes.
 */
const SAFE_RECORD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_EXT_RE = /^[A-Za-z0-9]{1,10}$/;

export function isSafeRecordId(id: string): boolean {
  return SAFE_RECORD_ID_RE.test(id) && id !== '.' && id !== '..';
}

export function safeRecordId(id: string): string {
  if (!isSafeRecordId(id)) throw new Error('Invalid record id');
  return id;
}

/** Extract a safe alphanumeric file extension from an untrusted filename. */
export function safeFileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return 'bin';
  const ext = name.slice(dot + 1);
  return SAFE_EXT_RE.test(ext) ? ext : 'bin';
}
