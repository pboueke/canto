/**
 * Browsers start an anchor download asynchronously; revoking its object URL
 * in the same task can cancel the download (Firefox, Safari).
 */
export const OBJECT_URL_REVOKE_DELAY_MS = 30_000;

/** Save a Blob through a temporary anchor (Web only). */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), OBJECT_URL_REVOKE_DELAY_MS);
}
