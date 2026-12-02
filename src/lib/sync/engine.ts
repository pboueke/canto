import type { Page, Attachment, JournalContent } from 'canto-data';
import type { LocalStore } from '@/lib/storage/types';
import type {
  PreparedChunkUploads,
  RegistryInfo,
  RemoteJournalMeta,
  RemoteStore,
  SyncResult,
  SyncIndex,
} from './types';
import { sha256 } from '@noble/hashes/sha2.js';
import { aesGcmEncrypt, aesGcmDecrypt } from '@/lib/encryption/utils';
import { safeJsonParse } from '@/lib/utils/json';
import { finishSyncDebugTrace, recordSyncDebugPhase, startSyncDebugTrace } from './debug-trace';
import { LEGACY_ATTACHMENT_MEMORY_LIMIT_BYTES } from '@/lib/storage/attachment-content';
import type { RendererWorkLedger } from './renderer-work-ledger';

const CONCURRENCY = 4;
const ATTACHMENT_CONCURRENCY = 2;
/** Old one-value AES-GCM blobs cannot be converted without materializing them. */
// Legacy sync still materializes a complete base64 value at several seams. Keep
// its cap below one chunk until every existing attachment has a descriptor.
export const LEGACY_ATTACHMENT_SYNC_LIMIT_BYTES = LEGACY_ATTACHMENT_MEMORY_LIMIT_BYTES;

export interface SyncOptions {
  /**
   * Maximum missing immutable chunks this run may read, encrypt, and upload.
   * Omit on native and key-rotation syncs to retain their atomic behavior.
   */
  newChunkUploadBudget?: number;
  /**
   * Web-only append-only, tab-lifetime accounting for native-allocation-heavy
   * work. Takes precedence over the legacy count option above.
   */
  rendererWorkLedger?: RendererWorkLedger;
  /**
   * `SyncResult.metadataDigest` from this device's previous successful sync.
   * Lets a run tell "metadata changed elsewhere" (pull) from "changed here"
   * (push) without a metadata timestamp in the journal schema.
   */
  previousMetadataDigest?: string;
}

type JournalMetadata = Omit<JournalContent, 'pages'>;

/** Key-sorted JSON so equal metadata always produces the same digest. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function metadataDigest(metadata: JournalMetadata): string {
  return Array.from(sha256(new TextEncoder().encode(canonicalJson(metadata))))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Error text for logs and UI state; never the error object or its stack.
 * Known private values (attachment paths and file names) are masked because
 * lower layers may echo them in their messages.
 */
function errorSummary(error: unknown, ...privateValues: (string | undefined)[]): string {
  let text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  for (const value of privateValues) {
    if (value) text = text.split(value).join('…');
  }
  return text;
}

interface AttachmentUploadOutcome {
  complete: boolean;
  checkpointed: boolean;
}

interface ChunkUploadBudget {
  readonly exhausted: boolean;
  reserve(attachment: Attachment, indexes: readonly number[]): ReadonlySet<number>;
}

/** Compatibility adapter while non-Web callers/tests still use a count limit. */
class NewChunkUploadBudget implements ChunkUploadBudget {
  private remaining: number;

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('newChunkUploadBudget must be a positive integer');
    }
    this.remaining = limit;
  }

  get exhausted(): boolean {
    return this.remaining === 0;
  }

  /** Reserve work before local reads so a budget boundary never opens a chunk. */
  reserve(_attachment: Attachment, indexes: readonly number[]): ReadonlySet<number> {
    const permitted = indexes.slice(0, this.remaining);
    this.remaining -= permitted.length;
    return new Set(permitted);
  }
}

function chunkByteLength(attachment: Attachment, index: number): number {
  const content = attachment.content;
  if (
    content?.format !== 'canto-chunked-v1' ||
    !Number.isSafeInteger(content.byteLength) ||
    content.byteLength < 0 ||
    !Number.isSafeInteger(content.chunkSize) ||
    content.chunkSize < 1 ||
    !Number.isSafeInteger(content.chunkCount) ||
    content.chunkCount !== Math.ceil(content.byteLength / content.chunkSize) ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= content.chunkCount
  ) {
    throw new Error(`Invalid chunk descriptor for attachment: ${attachment.id}`);
  }
  const remaining = content.byteLength - index * content.chunkSize;
  if (remaining < 1) throw new Error(`Invalid chunk descriptor for attachment: ${attachment.id}`);
  return Math.min(content.chunkSize, remaining);
}

class RendererChunkUploadBudget implements ChunkUploadBudget {
  constructor(private readonly ledger: RendererWorkLedger) {}

  get exhausted(): boolean {
    return this.ledger.requiresFreshRenderer;
  }

  reserve(attachment: Attachment, indexes: readonly number[]): ReadonlySet<number> {
    const permitted = new Set<number>();
    for (const index of indexes) {
      if (!this.ledger.reserve(chunkByteLength(attachment, index))) break;
      permitted.add(index);
    }
    return permitted;
  }
}

/** Raised when a sync is intentionally invalidated by its manager. */
export class SyncCancelledError extends Error {
  constructor() {
    super('Sync cancelled');
    this.name = 'SyncCancelledError';
  }
}

export function isSyncCancelledError(error: unknown): error is SyncCancelledError {
  return error instanceof SyncCancelledError;
}

/**
 * The remote key differs from this device's key and this device cannot prove
 * that it made the change. Messages never include the (private) journal title.
 */
export class SyncPasswordChangedElsewhereError extends Error {
  constructor() {
    super(
      "Sync aborted: this journal's password was changed on another device. " +
        'Remove this journal locally and re-import it from cloud to continue syncing.',
    );
    this.name = 'SyncPasswordChangedElsewhereError';
  }
}

/**
 * Some remote pages or attachments could not be downloaded. Completed work is
 * still published, but the run must not be reported (or timestamped) as a
 * complete sync.
 */
export class SyncIncompleteError extends Error {
  constructor(readonly failedPages: number) {
    super(`Sync incomplete: ${failedPages} remote page(s) could not be downloaded. Please retry.`);
    this.name = 'SyncIncompleteError';
  }
}

export function isSyncIncompleteError(error: unknown): error is SyncIncompleteError {
  return error instanceof SyncIncompleteError;
}

export function isSyncPasswordChangedElsewhereError(
  error: unknown,
): error is SyncPasswordChangedElsewhereError {
  return error instanceof SyncPasswordChangedElsewhereError;
}

function assertNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new SyncCancelledError();
}

/** Run async tasks with bounded concurrency. */
async function parallel<T>(
  items: T[],
  fn: (item: T) => Promise<void>,
  concurrency = CONCURRENCY,
): Promise<void> {
  const queue = items.slice();
  async function worker() {
    while (queue.length > 0) {
      const item = queue.shift()!;
      await fn(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

/** Collect all non-deleted attachments from a page. */
function pageAttachments(page: Page): Attachment[] {
  return [...(page.images ?? []), ...(page.files ?? [])].filter((a) => !a.deleted && a.path);
}

/** Extract filename from a local file path. */
function filenameFromPath(path: string): string {
  return path.split('/').pop() ?? path;
}

export class SyncEngine {
  constructor(
    private local: LocalStore,
    private remote: RemoteStore,
  ) {}

  // Generations are immutable but may be uploaded concurrently by another
  // device from the same page snapshot. A client cannot prove ownership of a
  // partially uploaded generation, so it must never delete chunks after a
  // failed upload. The unreachable generation is intentionally retained for a
  // server-side, reference-aware garbage collector; data safety wins over
  // opportunistic client-side cleanup.

  /**
   * Check whether an entire local page can use the old whole-value attachment
   * route without opening an attachment. Key rotation must perform this check
   * before changing any remote page: publishing the new salt with even one
   * deferred old-key page would make that page unreadable on peers.
   */
  private async canUploadPageAttachments(
    page: Page,
    warnings: SyncResult['warnings'],
  ): Promise<boolean> {
    for (const att of pageAttachments(page)) {
      if (this.remote.isRemotePath(att.path)) continue;
      if (att.content?.format === 'canto-chunked-v1') {
        if (!att.content.generation) {
          warnings.push({
            pageId: page.id,
            name: att.name,
            size: att.size,
            reason: 'chunk-generation-missing',
          });
          return false;
        }
        continue;
      }
      const stored = this.local.getAttachmentStorageSize
        ? await this.local.getAttachmentStorageSize(att.path)
        : { status: 'unknown' as const };
      if (stored.status === 'missing') continue;
      const size = att.size ?? (stored.status === 'known' ? stored.bytes : undefined);
      if (size == null || size > LEGACY_ATTACHMENT_SYNC_LIMIT_BYTES) {
        warnings.push({
          pageId: page.id,
          name: att.name,
          size,
          reason: 'legacy-attachment-too-large',
        });
        return false;
      }
    }
    return true;
  }

  /**
   * Upload all attachments for a page. Chunked data crosses every seam one
   * authenticated payload at a time. An unsafe legacy blob deliberately keeps
   * its page dirty instead of entering the former whole-value sync path.
   */
  private async uploadPageAttachments(
    journalId: string,
    page: Page,
    syncKey: Uint8Array,
    warnings: SyncResult['warnings'],
    signal?: AbortSignal,
    budget?: ChunkUploadBudget,
    preparedChunkUploads?: PreparedChunkUploads,
  ): Promise<AttachmentUploadOutcome> {
    const atts = pageAttachments(page).filter((a) => !this.remote.isRemotePath(a.path));
    let deferred = false;
    let checkpointed = false;
    const transfer = async (att: Attachment): Promise<void> => {
      try {
        assertNotCancelled(signal);
        if (att.content?.format === 'canto-chunked-v1') {
          // Descriptors published before canto-data 1.2.0 have no immutable
          // generation. Uploading them at the old attachment-id/index address
          // could overwrite chunks still referenced by the remote page.
          if (!att.content.generation) {
            deferred = true;
            warnings.push({
              pageId: page.id,
              name: att.name,
              size: att.size,
              reason: 'chunk-generation-missing',
            });
            return;
          }
          if (
            !this.local.forEachAttachmentChunk ||
            (!preparedChunkUploads && !this.remote.uploadAttachmentChunk)
          ) {
            throw new Error('Chunked attachment transfer is unavailable');
          }

          let indexes: ReadonlySet<number> | undefined;
          let missingIndexes: number[] | undefined;
          if (preparedChunkUploads) {
            missingIndexes = [...preparedChunkUploads.missingIndexes(att)];
          } else if (budget) {
            if (!this.remote.listAttachmentChunkIndexes) {
              throw new Error('Chunked attachment resume inventory is unavailable');
            }
            const present = await this.remote.listAttachmentChunkIndexes(
              journalId,
              att.id,
              att.content.generation,
              att.content.chunkCount,
              signal,
            );
            assertNotCancelled(signal);
            missingIndexes = Array.from(
              { length: att.content.chunkCount },
              (_, index) => index,
            ).filter((index) => !present.has(index));
          }
          if (missingIndexes) {
            if (missingIndexes.length === 0) return;
            if (budget?.exhausted) {
              checkpointed = true;
              return;
            }
            if (budget) {
              indexes = budget.reserve(att, missingIndexes);
              if (indexes.size === 0) {
                checkpointed = true;
                return;
              }
            } else {
              indexes = new Set(missingIndexes);
            }
          }

          await this.local.forEachAttachmentChunk(
            att,
            async (index, data) => {
              assertNotCancelled(signal);
              if (indexes && !indexes.has(index)) return;
              const encrypted = await aesGcmEncrypt(data, syncKey);
              assertNotCancelled(signal);
              try {
                if (preparedChunkUploads) {
                  await preparedChunkUploads.uploadMissingChunk(att, index, encrypted, signal);
                } else {
                  await this.remote.uploadAttachmentChunk!(
                    journalId,
                    att.id,
                    att.content!.generation,
                    index,
                    encrypted,
                    signal,
                  );
                }
              } finally {
                // Do not retain payloads in queues, results, or adapter state.
                // Browser-native allocation may remain, which is why the ledger
                // reserved before this local read and never refunds the work.
              }
              recordSyncDebugPhase('attachment-chunk-uploaded');
              assertNotCancelled(signal);
            },
            indexes,
          );
          // The inventory was read before any local chunk work. If the
          // reservation did not cover every missing index, stop now rather
          // than reading the next one in this renderer.
          if (budget && indexes && indexes.size < missingIndexes!.length) checkpointed = true;
          return;
        }

        // Do the metadata-only size lookup before getAttachment: a
        // descriptor-absent payload may only use the old whole-value route
        // when its stored size is known to be safe. Missing is distinct from
        // unknown: retain the historical missing-file warning, but never open
        // an existing historical value merely to estimate its size.
        const stored = this.local.getAttachmentStorageSize
          ? await this.local.getAttachmentStorageSize(att.path)
          : { status: 'unknown' as const };
        if (stored.status === 'missing') {
          console.warn(`[Sync] Missing local attachment ${att.id} (page ${page.id})`);
          return;
        }
        const size = att.size ?? (stored.status === 'known' ? stored.bytes : undefined);
        if (size == null || size > LEGACY_ATTACHMENT_SYNC_LIMIT_BYTES) {
          deferred = true;
          warnings.push({
            pageId: page.id,
            name: att.name,
            size,
            reason: 'legacy-attachment-too-large',
          });
          return;
        }
        const data = att.encrypted
          ? await this.local.getAttachment(att.path, syncKey)
          : await this.local.getAttachment(att.path);
        assertNotCancelled(signal);
        if (!data) {
          console.warn(`[Sync] Missing local attachment ${att.id} (page ${page.id})`);
          return;
        }
        const encrypted = await aesGcmEncrypt(data, syncKey);
        assertNotCancelled(signal);
        await this.remote.uploadAttachment(journalId, att.path, encrypted, signal);
        assertNotCancelled(signal);
      } catch (err) {
        if (isSyncCancelledError(err)) throw err;
        throw new Error(
          `[Sync] Failed to upload attachment ${att.id} (page ${page.id}): ` +
            `${errorSummary(err, att.path, att.name)}. ` +
            'Please retry sync.',
        );
      }
    };

    // At most two attachment workers enter local-read/WebCrypto/fetch work.
    // Reservations are synchronous, so this remains safe with a shared ledger.
    await parallel(atts, transfer, ATTACHMENT_CONCURRENCY);
    return { complete: !deferred && !checkpointed, checkpointed };
  }

  /**
   * Download all attachments for a page from remote, decrypting with syncKey.
   * On Web, chunk downloads reserve renderer work first; a page whose chunks
   * cannot all be reserved is left for a fresh renderer (`checkpointed`).
   */
  private async downloadPageAttachments(
    journalId: string,
    page: Page,
    syncKey: Uint8Array,
    warnings: SyncResult['warnings'],
    signal?: AbortSignal,
    budget?: ChunkUploadBudget,
  ): Promise<'complete' | 'deferred' | 'checkpointed'> {
    const atts = pageAttachments(page);
    let deferred = false;
    let checkpointed = false;
    if (budget) {
      for (const att of atts) {
        if (att.content?.format !== 'canto-chunked-v1' || !att.content.generation) continue;
        const indexes = Array.from({ length: att.content.chunkCount }, (_, index) => index);
        if (budget.exhausted || budget.reserve(att, indexes).size < indexes.length) {
          checkpointed = true;
          break;
        }
      }
      if (checkpointed) return 'checkpointed';
    }
    await parallel(
      atts,
      async (att) => {
        assertNotCancelled(signal);
        if (att.content?.format === 'canto-chunked-v1') {
          // Descriptors from the original chunked contract have no immutable
          // generation. Reading their mutable attachment-id/index addresses
          // could combine a concurrently replaced payload with this page.
          // Leave the page dirty rather than fetching or saving it.
          if (!att.content.generation) {
            deferred = true;
            warnings.push({
              pageId: page.id,
              name: att.name,
              size: att.size,
              reason: 'chunk-generation-missing',
            });
            return;
          }
          if (!this.local.saveAttachmentChunks || !this.remote.downloadAttachmentChunk) {
            throw new Error('Chunked attachment transfer is unavailable');
          }
          const remote = this.remote;
          async function* chunks(): AsyncGenerator<string> {
            for (let index = 0; index < att.content!.chunkCount; index++) {
              assertNotCancelled(signal);
              const encrypted = await remote.downloadAttachmentChunk!(
                journalId,
                att.id,
                att.content!.generation,
                index,
                signal,
              );
              if (!encrypted) throw new Error(`Attachment chunk not found: ${att.id} #${index}`);
              const data = await aesGcmDecrypt(encrypted, syncKey);
              assertNotCancelled(signal);
              yield data;
            }
          }
          const localPath = await this.local.saveAttachmentChunks(
            journalId,
            page.id,
            att,
            chunks(),
          );
          assertNotCancelled(signal);
          att.path = localPath;
          return;
        }
        // Remote legacy blobs have no metadata-only size endpoint. Never
        // fetch/decrypt a whole value unless the page declares it safely below
        // one chunk; missing size is deliberately unsafe rather than guessed.
        if (att.size == null || att.size > LEGACY_ATTACHMENT_SYNC_LIMIT_BYTES) {
          const filename = filenameFromPath(att.path);
          att.path = this.remote.buildRemotePath(journalId, filename);
          warnings.push({
            pageId: page.id,
            name: att.name,
            size: att.size,
            reason: 'legacy-attachment-too-large',
          });
          return;
        }
        const filename = filenameFromPath(att.path);
        const remotePath = this.remote.buildRemotePath(journalId, filename);
        const encrypted = await this.remote.downloadAttachment(remotePath, signal);
        assertNotCancelled(signal);
        if (!encrypted) {
          throw new Error(`[Sync] Attachment ${att.id} not found on remote (page ${page.id})`);
        }
        let data = await aesGcmDecrypt(encrypted, syncKey);
        assertNotCancelled(signal);
        if (att.encrypted) {
          // Backward compatibility: Canto <= 0.21.0 uploaded legacy encrypted
          // attachments double-wrapped under syncKey. Unwrap if the inner layer
          // decrypts with syncKey so local storage always holds a single password layer.
          try {
            data = await aesGcmDecrypt(data, syncKey);
          } catch {
            // Single-layer plaintext base64.
          }
        }
        const localPath = att.encrypted
          ? await this.local.saveAttachment(journalId, page.id, att, data, syncKey)
          : await this.local.saveAttachment(journalId, page.id, att, data);
        assertNotCancelled(signal);
        att.path = localPath;
      },
      ATTACHMENT_CONCURRENCY,
    );
    return deferred ? 'deferred' : 'complete';
  }

  /**
   * Best-effort removal of a deleted page's remote attachments after its
   * tombstone is published. A failure only leaves unreachable remote data.
   */
  private async deleteRemotePageAttachments(
    journalId: string,
    page: Page,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const att of pageAttachments(page)) {
      try {
        if (att.content?.format === 'canto-chunked-v1') {
          if (!att.content.generation || !this.remote.deleteAttachmentChunk) continue;
          for (let index = 0; index < att.content.chunkCount; index++) {
            assertNotCancelled(signal);
            await this.remote.deleteAttachmentChunk(
              journalId,
              att.id,
              att.content.generation,
              index,
              signal,
            );
          }
        } else {
          await this.remote.deleteAttachment(
            this.remote.buildRemotePath(journalId, filenameFromPath(att.path)),
            signal,
          );
        }
      } catch (err) {
        if (isSyncCancelledError(err) || signal?.aborted) throw err;
        console.warn(
          `[Sync] Deferred remote attachment cleanup ${att.id} (page ${page.id}):`,
          errorSummary(err),
        );
      }
    }
  }

  /** Decrypt the newest remote meta.json; unreadable metadata is treated as absent. */
  private async readRemoteMetadata(
    journalId: string,
    syncKey: Uint8Array,
    signal?: AbortSignal,
  ): Promise<JournalMetadata | null> {
    const encrypted = await this.remote.downloadJournalMeta(journalId, signal);
    assertNotCancelled(signal);
    if (!encrypted) return null;
    try {
      return safeJsonParse<JournalMetadata>(
        await aesGcmDecrypt(encrypted, syncKey),
        `journal:${journalId} remote metadata`,
      );
    } catch {
      return null;
    }
  }

  /**
   * Publish journal metadata three-way against the digest recorded by this
   * device's previous successful sync: identical copies are left alone, a
   * change made only elsewhere is pulled, and anything else is pushed. The
   * registry is rewritten only when its plain fields differ. Returns the
   * digest of the metadata both sides now share.
   */
  private async publishJournalMetadata(
    journalId: string,
    localMetadata: JournalMetadata,
    localKey: Uint8Array | undefined,
    syncKey: Uint8Array,
    remoteJournal: RemoteJournalMeta | undefined,
    forceUpload: boolean,
    previousDigest: string | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    const localDigest = metadataDigest(localMetadata);
    let published = localMetadata;
    let uploadMeta = true;
    if (!forceUpload) {
      const remote = await this.readRemoteMetadata(journalId, syncKey, signal);
      if (remote) {
        const remoteDigest = metadataDigest(remote);
        if (remoteDigest === localDigest) {
          uploadMeta = false;
        } else if (
          previousDigest != null &&
          localDigest === previousDigest &&
          this.local.saveJournalMetadata
        ) {
          // Unchanged here since the last sync, so the remote change is newer.
          // Key fields always remain this device's verified values.
          published = {
            ...remote,
            id: localMetadata.id,
            secure: localMetadata.secure,
            salt: localMetadata.salt,
            kdfIterations: localMetadata.kdfIterations,
          };
          await this.local.saveJournalMetadata(published, localKey);
          assertNotCancelled(signal);
          uploadMeta = metadataDigest(published) !== remoteDigest;
        }
      }
    }

    const registry: RegistryInfo = {
      title: published.title,
      encrypted: published.secure,
      salt: published.salt,
      kdfIterations: published.kdfIterations,
    };
    const registryCurrent =
      !!remoteJournal &&
      remoteJournal.title === registry.title &&
      remoteJournal.encrypted === registry.encrypted &&
      remoteJournal.salt === registry.salt &&
      remoteJournal.kdfIterations === registry.kdfIterations;
    if (uploadMeta || !registryCurrent) {
      const encryptedMeta = uploadMeta
        ? await aesGcmEncrypt(JSON.stringify(published), syncKey)
        : null;
      assertNotCancelled(signal);
      await this.remote.uploadJournalMeta(journalId, encryptedMeta, registry, signal);
    }
    return metadataDigest(published);
  }

  /**
   * Sync a single journal between local and remote.
   *
   * All data is encrypted with syncKey before upload and decrypted after download.
   * syncKey is required for all journals:
   *   - Password-protected: derived from password + salt
   *   - Non-secure: derived from empty password + salt
   *
   * Strategy: last-write-wins based on `modified` timestamps.
   * Deleted pages are synced as deletions (soft-delete propagation).
   */
  async sync(
    journalId: string,
    syncKey: Uint8Array,
    onProgress?: (current: number, total: number) => void,
    /**
     * The remote registry salt observed at the end of the previous successful
     * sync from this device. Used to disambiguate "I just changed my password
     * locally" (push) from "another device changed the password" (abort).
     * Pass `undefined` for the very first sync of a journal.
     */
    previousRemoteSalt?: string,
    signal?: AbortSignal,
    options?: SyncOptions,
  ): Promise<SyncResult> {
    const tracing = startSyncDebugTrace();
    let traceOutcome: 'completed' | 'failed' | 'cancelled' = 'failed';
    try {
      assertNotCancelled(signal);
      const result: SyncResult = {
        uploaded: [],
        downloaded: [],
        deleted: [],
        conflicts: [],
        warnings: [],
      };

      // Production stores provide this compact catalog-backed snapshot. Keep a
      // compatibility path for third-party/test stores that have not adopted
      // the optional seam yet; native and Web stores never take this path.
      const loadedSnapshot = this.local.getJournalSyncSnapshot
        ? await this.local.getJournalSyncSnapshot(journalId, syncKey)
        : await (async () => {
            const journal = await this.local.getJournal(journalId, syncKey);
            if (!journal) return null;
            const { pages, ...metadata } = journal;
            return {
              metadata,
              pages: new Map(
                pages.map((page) => [
                  page.id,
                  { modified: page.modified, ...(page.deleted ? { deleted: true } : {}) },
                ]),
              ),
            };
          })();
      recordSyncDebugPhase('local-sync-snapshot-loaded');
      assertNotCancelled(signal);
      if (!loadedSnapshot) {
        traceOutcome = 'completed';
        return result;
      }
      // A sync uses one immutable view of metadata and page revisions. A body
      // which changes or disappears after this catalog read is left for the
      // next run instead of publishing an index entry for unuploaded data.
      const localMetadata = safeJsonParse<Omit<JournalContent, 'pages'>>(
        JSON.stringify(loadedSnapshot.metadata),
        `journal:${journalId} sync metadata snapshot`,
      );
      const localPages = new Map(
        [...loadedSnapshot.pages].map(([pageId, state]) => [pageId, { ...state }]),
      );

      // Compare local salt, encrypted-flag, and KDF iterations with remote registry.
      // When they differ we must determine whether the local user just changed the
      // password (push) or another device changed it (abort to avoid corrupting
      // remote with stale data).
      const remoteJournals = await this.remote.listRemoteJournals(signal);
      assertNotCancelled(signal);
      const remoteJournal = remoteJournals.find((j) => j.id === journalId);
      const saltMismatch =
        remoteJournal != null &&
        remoteJournal.salt != null &&
        localMetadata.salt != null &&
        remoteJournal.salt !== localMetadata.salt;
      const encryptedMismatch =
        remoteJournal != null &&
        remoteJournal.encrypted != null &&
        remoteJournal.encrypted !== localMetadata.secure;
      const kdfMismatch =
        remoteJournal != null &&
        remoteJournal.kdfIterations != null &&
        localMetadata.kdfIterations != null &&
        remoteJournal.kdfIterations !== localMetadata.kdfIterations;
      const keyMetadataMismatch = saltMismatch || encryptedMismatch || kdfMismatch;

      if (keyMetadataMismatch && previousRemoteSalt == null) {
        // Without a recorded remote salt this device cannot prove that it made
        // the key change. Re-encrypting the remote copy could destroy another
        // device's journal, so fail closed and let the user re-import.
        throw new SyncPasswordChangedElsewhereError();
      }

      if (saltMismatch && previousRemoteSalt != null) {
        // We have history. Use it to disambiguate who changed the salt.
        const localChanged = localMetadata.salt !== previousRemoteSalt;
        const remoteChanged = remoteJournal!.salt !== previousRemoteSalt;

        if (!localChanged && remoteChanged) {
          // Local hasn't changed since last sync, but remote differs — another
          // device rotated the key. Aborting prevents us from clobbering the
          // remote with our stale data.
          throw new SyncPasswordChangedElsewhereError();
        }
        if (localChanged && remoteChanged) {
          // Both sides diverged from the last-known state — conflict, can't auto-resolve.
          throw new Error(
            "Sync aborted: this journal's password was changed on another device AND locally " +
              '(conflict). Remove this journal locally and re-import.',
          );
        }
        // Otherwise: localChanged=true && remoteChanged=false → local rotated key, push it.
      } else if (
        !saltMismatch &&
        encryptedMismatch &&
        previousRemoteSalt != null &&
        localMetadata.secure &&
        !remoteJournal!.encrypted
      ) {
        // Backward compatibility for <= 0.21.0 clients that removed a password
        // without rotating salt: a still-secure device must treat a passwordless
        // remote as changed elsewhere instead of rolling it back.
        throw new SyncPasswordChangedElsewhereError();
      }
      const keyChanged = keyMetadataMismatch;
      // Download remote sync index exactly once for timestamp comparison and
      // publication. The provider owns immutable delta merging thereafter.
      const publication = this.remote.openSyncIndexPublication
        ? await this.remote.openSyncIndexPublication(journalId, signal)
        : undefined;
      const remoteIndex =
        publication?.initial ?? (await this.remote.downloadSyncIndex(journalId, signal)) ?? {};
      assertNotCancelled(signal);

      // Older clients could publish new registry metadata before every page
      // was re-encrypted. Salt comparison alone cannot spot that historical
      // half-rotation: both registries now agree, but a cloud import gets an
      // AES-GCM authentication error for every unchanged page. Verify one
      // unchanged page before trusting that agreement. If it cannot be
      // decrypted, this source device can repair the remote copy by
      // re-uploading its complete local snapshot below.
      let requiresRemoteKeyRepair = false;
      if (!keyChanged && previousRemoteSalt != null) {
        const canary = Object.entries(remoteIndex).find(([pageId, entry]) => {
          const localPage = localPages.get(pageId);
          return (
            !entry.deleted &&
            !!localPage &&
            !localPage.deleted &&
            localPage.modified === entry.modified
          );
        });
        if (canary) {
          const [pageId] = canary;
          const encryptedPage = await this.remote.downloadPage(journalId, pageId, signal);
          if (encryptedPage) {
            try {
              safeJsonParse<Page>(
                await aesGcmDecrypt(encryptedPage, syncKey),
                `page:${pageId} key verification`,
              );
            } catch {
              requiresRemoteKeyRepair = true;
            }
          }
          assertNotCancelled(signal);
        }
      }

      const requiresFullRemoteReupload = keyChanged || requiresRemoteKeyRepair;
      // Key rotation and repair must not be checkpointed: mixed page keys would
      // make the remote journal impossible to import.
      const chunkBudget =
        !requiresFullRemoteReupload && options?.rendererWorkLedger
          ? new RendererChunkUploadBudget(options.rendererWorkLedger)
          : !requiresFullRemoteReupload && options?.newChunkUploadBudget != null
            ? new NewChunkUploadBudget(options.newChunkUploadBudget)
            : undefined;
      // Downloads only draw on the Web renderer ledger; the count option is an
      // upload allowance for non-Web callers.
      const downloadBudget = options?.rendererWorkLedger
        ? new RendererChunkUploadBudget(options.rendererWorkLedger)
        : undefined;
      // Non-secure journals stay device-encrypted only on disk; the empty-
      // password sync key is a transport key, never a local password layer.
      const localKey = localMetadata.secure ? syncKey : undefined;
      const downloadFailures: string[] = [];

      const loadedLocalPages = new Map<string, Page | null>();
      const loadLocalPage = async (pageId: string): Promise<Page | null> => {
        if (loadedLocalPages.has(pageId)) return loadedLocalPages.get(pageId)!;
        const expected = localPages.get(pageId);
        if (!expected) return null;
        const page = await this.local.getPage(journalId, pageId, syncKey);
        assertNotCancelled(signal);
        // Do not let a page saved after the catalog snapshot be published by
        // this run. It was not the revision used for sync planning.
        if (
          !page ||
          page.modified !== expected.modified ||
          Boolean(page.deleted) !== Boolean(expected.deleted)
        ) {
          loadedLocalPages.set(pageId, null);
          return null;
        }
        loadedLocalPages.set(pageId, page);
        return page;
      };

      // Preflight every attachment before publishing any repaired page/chunk.
      if (requiresFullRemoteReupload) {
        for (const [pageId, state] of localPages) {
          if (state.deleted) continue;
          const page = await loadLocalPage(pageId);
          if (!page) {
            throw new Error(
              `Sync aborted: local page ${pageId} changed while preparing password rotation.`,
            );
          }
          if (!(await this.canUploadPageAttachments(page, result.warnings))) return result;
        }
      }

      // A key rotation cannot publish a new salt while a non-deleted remote-only
      // page remains encrypted with the old key. Fetching it with the new key
      // would fail, and publishing the registry would strand it for peers.
      // This check is deliberately after the index download but before any page
      // or metadata write, so the previous remote key remains authoritative.
      if ((keyChanged && previousRemoteSalt != null) || requiresRemoteKeyRepair) {
        const remoteOnlyPageId = Object.entries(remoteIndex).find(
          ([pageId, entry]) => !localPages.has(pageId) && !entry.deleted,
        )?.[0];
        if (remoteOnlyPageId) {
          throw new Error(
            `Sync aborted: password rotation requires remote page ${remoteOnlyPageId} to be ` +
              'available locally before publishing the new key.',
          );
        }
        // Re-uploading an older local copy under the new key would discard a
        // newer remote edit, and the index would keep advertising the newer
        // revision forever (every later run downloads the stale page again).
        const newerRemotePageId = Object.entries(remoteIndex).find(([pageId, entry]) => {
          const local = localPages.get(pageId);
          return !entry.deleted && !!local && entry.modified > local.modified;
        })?.[0];
        if (newerRemotePageId) {
          throw new Error(
            `Sync aborted: remote page ${newerRemotePageId} has newer edits from another ` +
              "device. They must reach this device before the journal's password can change.",
          );
        }
      }

      const attachmentsToUpload: Attachment[] = [];
      for (const [pageId, state] of localPages) {
        const remoteEntry = remoteIndex[pageId];
        if (
          state.deleted ||
          (remoteEntry &&
            (remoteEntry.deleted ||
              (!requiresFullRemoteReupload && state.modified <= remoteEntry.modified)))
        ) {
          continue;
        }
        const page = await loadLocalPage(pageId);
        // A disappearing page must not make its old catalog entry visible.
        if (page) attachmentsToUpload.push(...pageAttachments(page));
      }
      const chunkedAttachmentsToUpload = attachmentsToUpload.filter(
        (attachment) =>
          attachment.content?.format === 'canto-chunked-v1' &&
          !!attachment.content.generation &&
          !this.remote.isRemotePath(attachment.path),
      );
      const preparedChunkUploads =
        !requiresFullRemoteReupload && this.remote.prepareChunkUploads
          ? await this.remote.prepareChunkUploads(journalId, chunkedAttachmentsToUpload, signal)
          : undefined;
      if (
        !requiresFullRemoteReupload &&
        !preparedChunkUploads &&
        this.remote.prepareAttachmentChunkUploads
      ) {
        if (chunkedAttachmentsToUpload.length > 0) {
          await this.remote.prepareAttachmentChunkUploads(
            journalId,
            chunkedAttachmentsToUpload,
            signal,
          );
          assertNotCancelled(signal);
        }
      }

      // Determine sync actions for each page
      const allPageIds = new Set([...localPages.keys(), ...Object.keys(remoteIndex)]);
      // Start from the remote snapshot. Entries are replaced only after this
      // invocation has durably published the matching local snapshot page. This
      // also retains remote pages whose payload or attachments could not be
      // downloaded, instead of incorrectly removing/overwriting their index row.
      const nextIndex: SyncIndex = { ...remoteIndex };
      const publishSnapshotEntry = (
        pageId: string,
        state: { modified: number; deleted?: boolean },
      ) => {
        const entry = {
          modified: state.modified,
          ...(state.deleted ? { deleted: true } : {}),
        };
        nextIndex[pageId] = entry;
        return entry;
      };
      const publishCompletedPage = async (
        pageId: string,
        state: { modified: number; deleted?: boolean },
      ) => {
        const entry = publishSnapshotEntry(pageId, state);
        if (publication) {
          await publication.publishPage(pageId, entry, signal);
          assertNotCancelled(signal);
        }
      };
      const mergeLatestRemoteIndex = (latest: SyncIndex) => {
        for (const [pageId, latestEntry] of Object.entries(latest)) {
          const pendingEntry = nextIndex[pageId];
          if (
            !pendingEntry ||
            latestEntry.modified > pendingEntry.modified ||
            (latestEntry.modified === pendingEntry.modified &&
              latestEntry.deleted === true &&
              pendingEntry.deleted !== true)
          ) {
            nextIndex[pageId] = latestEntry;
          }
        }
      };
      const indexHasChanges = () => {
        const nextIds = Object.keys(nextIndex);
        const remoteIds = Object.keys(remoteIndex);
        return (
          nextIds.length !== remoteIds.length ||
          nextIds.some((pageId) => {
            const next = nextIndex[pageId];
            const prior = remoteIndex[pageId];
            return next?.modified !== prior?.modified || next?.deleted !== prior?.deleted;
          })
        );
      };
      const uploadMergedSyncIndex = async (successful: boolean) => {
        if (publication) {
          await publication.finalize({ successful, signal });
          assertNotCancelled(signal);
          return;
        }
        // Re-read immediately before every index write so a concurrently
        // published page is retained. The provider still owns conditional
        // update semantics; this merge prevents a checkpoint from blindly
        // replacing entries that arrived since this run's initial snapshot.
        const latest = (await this.remote.downloadSyncIndex(journalId, signal)) ?? {};
        assertNotCancelled(signal);
        mergeLatestRemoteIndex(latest);
        await this.remote.uploadSyncIndex(journalId, nextIndex, signal);
        assertNotCancelled(signal);
      };
      const finalizeCheckpoint = async () => {
        if (indexHasChanges()) await uploadMergedSyncIndex(false);
      };

      /** The user may have saved after the snapshot; never overwrite that edit. */
      const localUnchangedSinceSnapshot = async (pageId: string): Promise<boolean> => {
        const expected = localPages.get(pageId);
        const current = await this.local.getPage(journalId, pageId, syncKey);
        assertNotCancelled(signal);
        if (!expected) return current == null;
        return (
          !!current &&
          current.modified === expected.modified &&
          Boolean(current.deleted) === Boolean(expected.deleted)
        );
      };

      /** Upload the snapshot revision of one local page and publish its index row. */
      const uploadLocalPage = async (
        pageId: string,
        state: { modified: number; deleted?: boolean },
      ): Promise<void> => {
        const page = await loadLocalPage(pageId);
        if (!page) {
          if (requiresFullRemoteReupload) {
            throw new Error(
              `Sync aborted: local page ${pageId} changed while repairing remote encryption.`,
            );
          }
          return;
        }
        const attachmentOutcome = await this.uploadPageAttachments(
          journalId,
          page,
          syncKey,
          result.warnings,
          signal,
          chunkBudget,
          preparedChunkUploads,
        );
        if (!attachmentOutcome.complete) {
          // A spent Web renderer defers only this page's chunk work; pages
          // without pending chunks continue to sync in this run.
          if (attachmentOutcome.checkpointed) result.checkpointed = true;
          return;
        }
        assertNotCancelled(signal);
        const encrypted = await aesGcmEncrypt(JSON.stringify(page), syncKey);
        assertNotCancelled(signal);
        await this.remote.uploadPage(journalId, pageId, encrypted, signal);
        assertNotCancelled(signal);
        await publishCompletedPage(pageId, state);
        // Retain prior published generations: see the race-safety note above.
        result.uploaded.push(pageId);
      };

      /** Pull one remote page unless the local copy changed since the snapshot. */
      const downloadRemotePage = async (pageId: string): Promise<void> => {
        try {
          const encryptedPage = await this.remote.downloadPage(journalId, pageId, signal);
          if (!encryptedPage) return;
          const decrypted = await aesGcmDecrypt(encryptedPage, syncKey);
          const downloaded = safeJsonParse<Page>(decrypted, `page:${pageId}`);
          if (!(await localUnchangedSinceSnapshot(pageId))) return;
          const attachments = await this.downloadPageAttachments(
            journalId,
            downloaded,
            syncKey,
            result.warnings,
            signal,
            downloadBudget,
          );
          if (attachments === 'checkpointed') result.checkpointed = true;
          if (attachments !== 'complete') return;
          assertNotCancelled(signal);
          if (!(await localUnchangedSinceSnapshot(pageId))) return;
          await this.local.savePage(journalId, downloaded, localKey, true);
          assertNotCancelled(signal);
          result.downloaded.push(pageId);
        } catch (err) {
          if (isSyncCancelledError(err) || signal?.aborted) throw err;
          console.warn(`[Sync] Failed to download page ${pageId}:`, errorSummary(err));
          downloadFailures.push(pageId);
        }
      };

      const total = allPageIds.size;
      let current = 0;

      for (const pageId of allPageIds) {
        assertNotCancelled(signal);
        onProgress?.(++current, total);
        const localPage = localPages.get(pageId);
        const remoteEntry = remoteIndex[pageId];

        if (localPage && !remoteEntry) {
          // Local only: retain an unsynced deletion marker but never upload its page.
          if (localPage.deleted) {
            await publishCompletedPage(pageId, localPage);
            continue;
          }
          await uploadLocalPage(pageId, localPage);
        } else if (!localPage && remoteEntry) {
          // Remote only: download
          if (!remoteEntry.deleted) await downloadRemotePage(pageId);
        } else if (localPage && remoteEntry) {
          // Both exist: deletions and edits are compared by revision in both
          // directions; on a tie, deletion wins (matching the index merge).
          if (localPage.deleted && remoteEntry.deleted) {
            // Both deleted — retain the snapshot deletion marker.
            await publishCompletedPage(pageId, localPage);
            result.deleted.push(pageId);
          } else if (localPage.deleted) {
            if (localPage.modified < remoteEntry.modified) {
              // The remote edit is newer than this deletion: restore it.
              await downloadRemotePage(pageId);
              continue;
            }
            await this.remote.deletePage(journalId, pageId, signal);
            assertNotCancelled(signal);
            await publishCompletedPage(pageId, localPage);
            const tombstone = await this.local.getPage(journalId, pageId, syncKey);
            if (tombstone) await this.deleteRemotePageAttachments(journalId, tombstone, signal);
            result.deleted.push(pageId);
          } else if (remoteEntry.deleted) {
            if (localPage.modified > remoteEntry.modified) {
              // The local edit is newer than the remote deletion: republish it.
              await uploadLocalPage(pageId, localPage);
            } else if (await localUnchangedSinceSnapshot(pageId)) {
              await this.local.deletePage(journalId, pageId, localKey);
              assertNotCancelled(signal);
              result.deleted.push(pageId);
            }
          } else if (requiresFullRemoteReupload) {
            // A key change or repaired historical half-rotation requires every
            // page to be re-uploaded with the verified local encryption key.
            await uploadLocalPage(pageId, localPage);
          } else if (localPage.modified === remoteEntry.modified) {
            // In sync, nothing to do
          } else if (localPage.modified > remoteEntry.modified) {
            await uploadLocalPage(pageId, localPage);
          } else {
            await downloadRemotePage(pageId);
          }
        }
      }

      if (result.checkpointed) {
        await finalizeCheckpoint();
      } else {
        // Upload encrypted journal metadata + registry LAST. Doing this after
        // page re-uploads ensures atomic-ish key rotation: if the sync is
        // interrupted mid-upload, the remote registry still has the old salt
        // and the next sync will re-detect the key change and retry. Updating
        // the registry first would leave the remote in a corrupted state
        // (registry says "use new key" but pages are still encrypted with the
        // old key).
        assertNotCancelled(signal);
        result.metadataDigest = await this.publishJournalMetadata(
          journalId,
          localMetadata,
          localKey,
          syncKey,
          remoteJournal,
          requiresFullRemoteReupload,
          options?.previousMetadataDigest,
          signal,
        );
        assertNotCancelled(signal);
        await uploadMergedSyncIndex(true);
      }

      if (downloadFailures.length > 0) throw new SyncIncompleteError(downloadFailures.length);
      traceOutcome = 'completed';
      return result;
    } catch (error) {
      traceOutcome = isSyncCancelledError(error) ? 'cancelled' : 'failed';
      throw error;
    } finally {
      if (tracing) finishSyncDebugTrace(traceOutcome);
    }
  }

  /**
   * Sync all journals.
   * @param getKey - lookup function for per-journal sync keys (required for all journals)
   */
  async syncAll(getKey: (journalId: string) => Uint8Array | undefined): Promise<SyncResult[]> {
    const journals = await this.local.listJournals();
    const results: SyncResult[] = [];

    for (const journal of journals) {
      const syncKey = getKey(journal.id);
      if (!syncKey) {
        console.warn(`[Sync] No sync key for journal ${journal.id}, skipping`);
        continue;
      }
      const result = await this.sync(journal.id, syncKey);
      results.push(result);
    }

    return results;
  }
}
