import * as Sharing from 'expo-sharing';
import { generateUUID } from '@/lib/encryption/utils';

export const SHARE_CACHE_DIR_NAME = 'canto-share';

function sanitizeShareFilename(filename: string): string {
  // Take only the final path component across POSIX and Windows separators
  const base = filename.split(/[/\\]/).pop() ?? '';
  // Strip control characters, path traversal fragments, and unsafe filename chars
  const cleaned = base
    .replace(/\.\.+/g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  return cleaned || 'attachment';
}

/**
 * Download/share an attachment from base64 data (native implementation).
 * Writes to an isolated temp file inside Paths.cache/canto-share/ and deletes
 * it once the system share sheet completes or rejects.
 */
export async function downloadAttachment(base64Data: string, filename: string): Promise<void> {
  const { Paths, Directory: ExpoDirectory, File: ExpoFile } = require('expo-file-system');
  const shareDir = new ExpoDirectory(Paths.cache, SHARE_CACHE_DIR_NAME);
  if (!shareDir.exists) {
    shareDir.create({ intermediates: true, idempotent: true });
  }
  const safeName = `${generateUUID()}-${sanitizeShareFilename(filename)}`;
  const tempFile = new ExpoFile(shareDir, safeName);
  if (!tempFile.exists) {
    tempFile.create({ intermediates: true });
  }
  try {
    tempFile.write(base64Data, { encoding: 'base64' });
    await Sharing.shareAsync(tempFile.uri);
  } finally {
    try {
      if (tempFile.exists) tempFile.delete();
    } catch {
      // Best-effort cleanup; startup scavenge sweeps any surviving temp files.
    }
  }
}
