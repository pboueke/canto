/**
 * Pure helpers shared by the native (`local.ts`) and Web (`local.web.ts`)
 * stores. Platform I/O stays in each store; everything here is
 * storage-agnostic and must behave identically on both platforms.
 */
import { validatePage } from 'canto-data';
import type { Page } from 'canto-data';
import { aesGcmDecrypt } from '@/lib/encryption/utils';
import { safeJsonParse } from '@/lib/utils/json';
import { StorageIntegrityError, type IntegrityCode } from './integrity';

export type JournalImportPhase = 'prepared' | 'writing' | 'publishing' | 'committed';

export interface JournalImportMarker {
  version: 1 | 2;
  journalId: string;
  phase: JournalImportPhase;
  expectedPageCount?: number;
}

export interface PageRecordScan {
  /** Readable with the supplied key (or device-only data). */
  pages: Page[];
  /** Readable only with the legacy zero key. */
  legacyPages: Page[];
  /** Opaque ids of the legacy records, for diagnostics. */
  legacyRecords: string[];
  /** Opaque ids of records that cannot be trusted at all. */
  unusable: string[];
}

export function hashCode(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }
  return Math.abs(hash);
}

/** Stable opaque label for one storage record, safe for production logs. */
export function opaqueRecordId(path: string): string {
  return `record:${hashCode(path).toString(16)}`;
}

export function parseValidPage(value: string, recordId: string): Page | undefined {
  try {
    return validatePage(safeJsonParse<unknown>(value, `page:${recordId}`));
  } catch {
    return undefined;
  }
}

export function assertCompletePageScan(
  journalId: string,
  scan: PageRecordScan,
  errorCode: IntegrityCode,
): void {
  if (scan.unusable.length > 0) {
    throw new StorageIntegrityError(
      errorCode,
      `Cannot trust local records: ${scan.unusable.length} page(s) could not be read safely.`,
      { journalId, details: scan.unusable },
    );
  }
  if (scan.legacyPages.length > 0) {
    throw new StorageIntegrityError(
      'LEGACY_ZERO_KEY',
      `${scan.legacyPages.length} page(s) were saved under an auto-locked key and need recovery.`,
      { journalId, details: scan.legacyRecords },
    );
  }
}

export function parseJournalImportMarker(value: string, id: string): JournalImportMarker | null {
  try {
    const marker = JSON.parse(value) as Partial<JournalImportMarker>;
    if (
      (marker.version === 1 || marker.version === 2) &&
      marker.journalId === id &&
      (marker.phase === 'prepared' ||
        marker.phase === 'writing' ||
        marker.phase === 'publishing' ||
        marker.phase === 'committed') &&
      (marker.expectedPageCount === undefined ||
        (Number.isSafeInteger(marker.expectedPageCount) && marker.expectedPageCount >= 0))
    ) {
      return marker as JournalImportMarker;
    }
  } catch {
    // Unknown/corrupt markers are never publication authority.
  }
  return null;
}

/** Attachment frames carry an optional password layer under the device layer. */
export async function decryptAttachmentFrame(
  frame: string,
  encrypted: boolean,
  derivedKey?: Uint8Array,
): Promise<string> {
  if (!encrypted || !derivedKey) return frame;
  try {
    return await aesGcmDecrypt(frame, derivedKey);
  } catch {
    return frame;
  }
}
