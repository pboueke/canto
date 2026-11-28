import type { Attachment, Page } from 'canto-data';
import { aesGcmDecrypt } from '@/lib/encryption/utils';
import { LEGACY_ATTACHMENT_MEMORY_LIMIT_BYTES } from '@/lib/storage/attachment-content';
import type { LocalStore } from '@/lib/storage/types';
import type { RemoteStore } from './types';

/**
 * Legacy attachment data has to be opened as one value. Keep cloud import on
 * the same conservative boundary as legacy sync; descriptor-bearing content
 * always uses the bounded chunk path instead.
 */
export const LEGACY_CLOUD_IMPORT_LIMIT_BYTES = LEGACY_ATTACHMENT_MEMORY_LIMIT_BYTES;
const CHUNK_DOWNLOAD_CONCURRENCY = 2;

export interface CloudAttachmentImportWarning {
  name: string;
  size?: number;
  /** A stable code; UI owns localization rather than surfacing console English. */
  reason: 'legacy-attachment-too-large' | 'attachment-not-found' | 'chunk-generation-missing';
}

interface CloudAttachmentImportOptions {
  journalId: string;
  page: Page;
  syncKey: Uint8Array;
  localStore: LocalStore;
  remoteStore: RemoteStore;
  /** Cancels remaining downloads (e.g. when the import modal closes). */
  signal?: AbortSignal;
}

async function boundedParallel<T>(
  items: T[],
  concurrency: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  const queue = items.slice();
  async function worker(): Promise<void> {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item) await work(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

function attachmentsForPage(page: Page): Attachment[] {
  return [...(page.images ?? []), ...(page.files ?? [])].filter((attachment) =>
    Boolean(!attachment.deleted && attachment.path),
  );
}

/**
 * Download a cloud page's content without ever reassembling a chunked
 * attachment. Pages are imported serially by the modal, so this two-worker
 * queue is journal-wide as well as per-page bounded.
 */
export async function downloadCloudPageAttachments({
  journalId,
  page,
  syncKey,
  localStore,
  remoteStore,
  signal,
}: CloudAttachmentImportOptions): Promise<CloudAttachmentImportWarning[]> {
  const warnings: CloudAttachmentImportWarning[] = [];
  const attachments = attachmentsForPage(page);
  const throwIfAborted = () => {
    if (signal?.aborted) throw new DOMException('Cloud import cancelled', 'AbortError');
  };

  await boundedParallel(attachments, CHUNK_DOWNLOAD_CONCURRENCY, async (attachment) => {
    throwIfAborted();
    if (attachment.content?.format === 'canto-chunked-v1') {
      if (!attachment.content.generation) {
        warnings.push({
          name: attachment.name,
          size: attachment.size,
          reason: 'chunk-generation-missing',
        });
        return;
      }
      if (!localStore.saveAttachmentChunks || !remoteStore.downloadAttachmentChunk) {
        throw new Error(`Chunked attachment transfer is unavailable: ${attachment.id}`);
      }

      const remote = remoteStore;
      async function* chunks(): AsyncGenerator<string> {
        for (let index = 0; index < attachment.content!.chunkCount; index++) {
          throwIfAborted();
          const encrypted = await remote.downloadAttachmentChunk!(
            journalId,
            attachment.id,
            attachment.content!.generation,
            index,
            signal,
          );
          if (!encrypted) {
            throw new Error(`Attachment chunk not found: ${attachment.id} #${index}`);
          }
          yield aesGcmDecrypt(encrypted, syncKey);
        }
      }

      attachment.path = await localStore.saveAttachmentChunks(
        journalId,
        page.id,
        attachment,
        chunks(),
      );
      return;
    }

    // A descriptor-absent remote file can only be downloaded as one string.
    // The remote API has no metadata-only size lookup, so missing size is not
    // safe to guess at and must be deferred alongside oversized values.
    if (attachment.size == null || attachment.size > LEGACY_CLOUD_IMPORT_LIMIT_BYTES) {
      warnings.push({
        name: attachment.name,
        size: attachment.size,
        reason: 'legacy-attachment-too-large',
      });
      return;
    }

    const filename = attachment.path.split('/').pop() ?? attachment.path;
    const remotePath = remoteStore.buildRemotePath(journalId, filename);
    const encrypted = await remoteStore.downloadAttachment(remotePath, signal);
    throwIfAborted();
    if (!encrypted) {
      warnings.push({
        name: attachment.name,
        size: attachment.size,
        reason: 'attachment-not-found',
      });
      return;
    }
    let data = await aesGcmDecrypt(encrypted, syncKey);
    if (attachment.encrypted) {
      // Backward compatibility: Canto <= 0.21.0 uploaded legacy encrypted
      // attachments double-wrapped under syncKey.
      try {
        data = await aesGcmDecrypt(data, syncKey);
      } catch {
        // Already single-layer plaintext base64.
      }
    }
    attachment.path = await localStore.saveAttachment(
      journalId,
      page.id,
      attachment,
      data,
      attachment.encrypted ? syncKey : undefined,
    );
  });

  return warnings;
}
