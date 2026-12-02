import type JSZip from 'jszip';
import { ATTACHMENT_CHUNK_SIZE } from '@/lib/storage/attachment-content';

/**
 * Password-encrypted v1 ZIP entries wrap one complete base64 payload in one
 * AES-GCM value. That historical wire format cannot be decrypted incrementally:
 * its authentication tag verifies the complete ciphertext. Plan 19.2.2 keeps
 * flat-v1 archive parsing as an explicitly accepted whole-archive compatibility
 * path, so encrypted v1 entries remain importable instead of being silently
 * rejected by size. New local storage is still chunked after decryption.
 */

interface InternalZipStream {
  on(event: 'data', callback: (chunk: Uint8Array) => void): InternalZipStream;
  on(event: 'end', callback: () => void): InternalZipStream;
  on(event: 'error', callback: (error: Error) => void): InternalZipStream;
  resume(): InternalZipStream;
  pause(): InternalZipStream;
}

export const MAX_ZIP_ENTRIES = 10_000;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_ZIP_COMPRESSION_RATIO = 200;
export const MAX_ZIP_JSON_ENTRY_BYTES = 4 * 1024 * 1024;
export const MAX_LEGACY_ENCRYPTED_ATTACHMENT_BYTES = 32 * 1024 * 1024;

interface StreamableZipEntry extends JSZip.JSZipObject {
  _data?: { uncompressedSize?: number; compressedSize?: number };
  internalStream?(type: 'uint8array'): InternalZipStream;
}

/**
 * Inspect central-directory metadata across the entire JSZip archive before
 * inflating any entry, matching Android's CantoArchiveModule ZIP bomb caps.
 */
export function validateZipArchiveBounds(zip: JSZip): void {
  const entries = Object.values(zip.files);
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error('Archive contains too many entries');
  }
  let totalUncompressed = 0;
  for (const rawEntry of entries) {
    const entry = rawEntry as StreamableZipEntry;
    if (
      !entry.name ||
      entry.name.startsWith('/') ||
      entry.name.includes('\\') ||
      entry.name.includes('\0')
    ) {
      throw new Error(`Unsafe ZIP entry name: ${entry.name}`);
    }
    const segments = entry.name.replace(/\/$/, '').split('/');
    if (segments.some((segment) => segment === '.' || segment === '..' || segment === '')) {
      throw new Error(`Unsafe ZIP entry name: ${entry.name}`);
    }
    if (entry.dir) continue;
    const data = entry._data;
    if (!data) continue;
    const uncompressed = data.uncompressedSize;
    const compressed = data.compressedSize;
    if (uncompressed !== undefined && (!Number.isSafeInteger(uncompressed) || uncompressed < 0)) {
      throw new Error(`ZIP entry has invalid uncompressed size: ${entry.name}`);
    }
    if (compressed !== undefined && (!Number.isSafeInteger(compressed) || compressed < 0)) {
      throw new Error(`ZIP entry has invalid compressed size: ${entry.name}`);
    }
    if (uncompressed !== undefined && compressed !== undefined) {
      if (compressed === 0 && uncompressed > 0) {
        throw new Error(`ZIP entry compression ratio exceeds limit: ${entry.name}`);
      }
      if (compressed > 0 && uncompressed / compressed > MAX_ZIP_COMPRESSION_RATIO) {
        throw new Error(`ZIP entry compression ratio exceeds limit: ${entry.name}`);
      }
    }
    if (uncompressed !== undefined) {
      totalUncompressed += uncompressed;
      if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error('Archive uncompressed size exceeds limit');
      }
    }
  }
}

/** Enforce the 4 MiB cap on JSON entries (manifest, journal, settings, pages) before inflating. */
export function assertJsonEntrySize(entry: JSZip.JSZipObject): void {
  const size = (entry as StreamableZipEntry)._data?.uncompressedSize;
  if (size !== undefined && size > MAX_ZIP_JSON_ENTRY_BYTES) {
    throw new Error(`ZIP JSON entry exceeds limit: ${entry.name}`);
  }
}

/** Read ZIP central-directory metadata without inflating the attachment. */
export function zipAttachmentByteLength(entry: JSZip.JSZipObject): number {
  const size = (entry as StreamableZipEntry)._data?.uncompressedSize;
  if (size === undefined || !Number.isSafeInteger(size) || size < 0) {
    throw new Error(`Attachment ZIP entry has no valid uncompressed size: ${entry.name}`);
  }
  return size;
}

/**
 * Validate the v1 entry's directory metadata before the intentional
 * compatibility materialization described above. Enforce the 32 MiB cap
 * matching Android's native importer.
 */
export function assertEncryptedAttachmentCanBeRead(entry: JSZip.JSZipObject): void {
  const size = zipAttachmentByteLength(entry);
  if (size > MAX_LEGACY_ENCRYPTED_ATTACHMENT_BYTES) {
    throw new Error(
      `Encrypted legacy backup contains an attachment too large to import safely: ${entry.name}`,
    );
  }
}

/**
 * Inflate an unencrypted ZIP entry into exact attachment-sized chunks. JSZip's
 * public async() API accumulates the entire entry, but its internal stream
 * emits incremental Uint8Array values on both native and web. Pause after
 * each source value to keep at most one source value plus one 512 KiB output
 * buffer resident while the LocalStore encrypts and persists a chunk.
 */
export async function* zipAttachmentChunks(
  entry: JSZip.JSZipObject,
  expectedByteLength = zipAttachmentByteLength(entry),
): AsyncGenerator<Uint8Array> {
  const stream = (entry as StreamableZipEntry).internalStream?.('uint8array');
  if (!stream) {
    throw new Error(`Incremental ZIP entry reads are unavailable: ${entry.name}`);
  }

  const source: Uint8Array[] = [];
  let ended = false;
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  const notify = () => {
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };

  stream
    .on('data', (chunk) => {
      source.push(chunk);
      stream.pause();
      notify();
    })
    .on('end', () => {
      ended = true;
      notify();
    })
    .on('error', (error) => {
      failure = error;
      notify();
    })
    .resume();

  let sourceChunk: Uint8Array | undefined;
  let sourceOffset = 0;
  let read = 0;
  while (read < expectedByteLength) {
    const output = new Uint8Array(Math.min(ATTACHMENT_CHUNK_SIZE, expectedByteLength - read));
    let outputOffset = 0;
    while (outputOffset < output.length) {
      while (!sourceChunk || sourceOffset === sourceChunk.length) {
        sourceChunk = source.shift();
        sourceOffset = 0;
        if (sourceChunk) {
          stream.resume();
          break;
        }
        if (failure) throw failure;
        if (ended) {
          throw new Error(`Attachment ZIP entry ended early: ${entry.name}`);
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      const copied = Math.min(output.length - outputOffset, sourceChunk.length - sourceOffset);
      output.set(sourceChunk.subarray(sourceOffset, sourceOffset + copied), outputOffset);
      sourceOffset += copied;
      outputOffset += copied;
    }
    read += output.length;
    yield output;
  }

  // The directory size is authoritative. A longer stream indicates malformed
  // archive metadata; never silently publish a descriptor for a prefix.
  while (!sourceChunk || sourceOffset === sourceChunk.length) {
    sourceChunk = source.shift();
    sourceOffset = 0;
    if (sourceChunk) break;
    if (failure) throw failure;
    if (ended) return;
    await new Promise<void>((resolve) => {
      wake = resolve;
    });
  }
  throw new Error(`Attachment ZIP entry exceeded its declared size: ${entry.name}`);
}
