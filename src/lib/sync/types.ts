import type { Attachment, SyncProvider } from 'canto-data';

export type { SyncProvider };

export interface RemoteJournalMeta {
  id: string;
  title: string;
  lastModified: number; // unix timestamp ms
  salt?: string; // base64 encoded salt for encrypted journals
  kdfIterations?: number; // PBKDF2 iterations used to derive the sync key
  encrypted?: boolean; // true if the journal is password-protected
}

/** Lightweight sync index — stored unencrypted on remote for O(1) timestamp comparison. */
export interface SyncIndex {
  [pageId: string]: { modified: number; deleted?: boolean };
}

/** Registry metadata passed alongside encrypted journal content. */
export interface RegistryInfo {
  title: string;
  encrypted: boolean;
  salt?: string;
  kdfIterations?: number;
}

/**
 * A prepared immutable attachment-generation view for one sync. The adapter
 * owns provider IDs, name queries, and absent/present bookkeeping; callers
 * only ask which indexes still need payload work.
 */
export interface PreparedChunkUploads {
  missingIndexes(attachment: Attachment): readonly number[];
  uploadMissingChunk(
    attachment: Attachment,
    index: number,
    encryptedData: string,
    signal?: AbortSignal,
  ): Promise<void>;
}

/**
 * One immutable-index publication session. `publishPage` is the durable
 * visibility boundary for a page; `finalize` updates the legacy projection at
 * most once after all session changes are known.
 */
export interface SyncIndexPublication {
  readonly initial: Readonly<SyncIndex>;
  publishPage(pageId: string, entry: SyncIndex[string], signal?: AbortSignal): Promise<void>;
  /** A completed run may compact and clean index metadata; checkpoints retain the 128-delta cap. */
  finalize(options?: { successful?: boolean; signal?: AbortSignal }): Promise<void>;
}

export interface RemoteStore {
  /** The provider identifier for this store. */
  readonly provider: SyncProvider;

  /** Establish connection to the remote provider. */
  connect(credentials: unknown): Promise<void>;

  /** Optional credential-refresh boundary for providers that can replay a rejected request. */
  setAccessTokenRefresher?(refresher: (() => Promise<string | null>) | undefined): void;

  /** Disconnect from the remote provider. */
  disconnect(): Promise<void>;

  /** Check if currently connected. */
  isConnected(): boolean;

  /** Check if a path is a remote path belonging to this provider. */
  isRemotePath(path: string): boolean;

  /** Build a remote attachment path for a journal and filename. */
  buildRemotePath(journalId: string, filename: string): string;

  /** List all journals available on the remote. */
  listRemoteJournals(signal?: AbortSignal): Promise<RemoteJournalMeta[]>;

  /**
   * Upload encrypted journal metadata + update registry. `null` metadata
   * updates only the registry entry (the remote meta.json is already current).
   */
  uploadJournalMeta(
    journalId: string,
    encryptedMeta: string | null,
    registry: RegistryInfo,
    signal?: AbortSignal,
  ): Promise<void>;

  /** Download raw (encrypted) journal metadata string from remote. */
  downloadJournalMeta(journalId: string, signal?: AbortSignal): Promise<string | null>;

  /**
   * Return every metadata candidate, newest first, when a provider permits
   * duplicate names. Cloud import authenticates each candidate before use.
   */
  downloadJournalMetaCandidates?(journalId: string, signal?: AbortSignal): Promise<string[]>;

  /** Upload an encrypted page blob. */
  uploadPage(
    journalId: string,
    pageId: string,
    encryptedContent: string,
    signal?: AbortSignal,
  ): Promise<void>;

  /** Download raw (encrypted) page content from remote. */
  downloadPage(journalId: string, pageId: string, signal?: AbortSignal): Promise<string | null>;

  /** Delete a page on the remote. */
  deletePage(journalId: string, pageId: string, signal?: AbortSignal): Promise<void>;

  /** Upload the sync timestamp index for a journal. */
  uploadSyncIndex(journalId: string, index: SyncIndex, signal?: AbortSignal): Promise<void>;

  /** Download the sync timestamp index for a journal. */
  downloadSyncIndex(journalId: string, signal?: AbortSignal): Promise<SyncIndex | null>;

  /** Open one provider-owned index read/write session for a sync invocation. */
  openSyncIndexPublication?(journalId: string, signal?: AbortSignal): Promise<SyncIndexPublication>;

  /** Upload an attachment. Returns the remote path/identifier. */
  uploadAttachment(
    journalId: string,
    localPath: string,
    data: string,
    signal?: AbortSignal,
  ): Promise<string>;

  /** Download an attachment from remote. Returns base64 data. */
  downloadAttachment(remotePath: string, signal?: AbortSignal): Promise<string | null>;

  /** Delete an attachment on the remote. */
  deleteAttachment(remotePath: string, signal?: AbortSignal): Promise<void>;

  /**
   * Resolve exact remote IDs for chunk generations this sync will upload, so
   * bounded chunk transfers do not perform one Drive search per chunk.
   */
  prepareAttachmentChunkUploads?(
    journalId: string,
    attachments: Attachment[],
    signal?: AbortSignal,
  ): Promise<void>;

  /**
   * Prepare one metadata-only immutable chunk inventory for this sync.
   * New implementations should use this deep seam instead of the legacy
   * prepare/list/upload trio below.
   */
  prepareChunkUploads?(
    journalId: string,
    attachments: readonly Attachment[],
    signal?: AbortSignal,
  ): Promise<PreparedChunkUploads>;

  /**
   * List the persisted indexes for one immutable attachment generation. This
   * must not read local attachment data; resumable web sync uses it to skip
   * completed chunks before IndexedDB or WebCrypto work begins.
   */
  listAttachmentChunkIndexes?(
    journalId: string,
    attachmentId: string,
    generation: string,
    chunkCount: number,
    signal?: AbortSignal,
  ): Promise<ReadonlySet<number>>;

  /** Additive bounded-payload transfer surface for canto-chunked-v1 attachments. */
  uploadAttachmentChunk?(
    journalId: string,
    attachmentId: string,
    generation: string | undefined,
    index: number,
    data: string,
    signal?: AbortSignal,
  ): Promise<void>;
  downloadAttachmentChunk?(
    journalId: string,
    attachmentId: string,
    generation: string | undefined,
    index: number,
    signal?: AbortSignal,
  ): Promise<string | null>;
  /** Remove one unreferenced chunk after a failed upload or committed generation replacement. */
  deleteAttachmentChunk?(
    journalId: string,
    attachmentId: string,
    generation: string | undefined,
    index: number,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Remove every old generation for an attachment after its replacement page publishes. */
  deleteAttachmentGenerationsExcept?(
    journalId: string,
    attachmentId: string,
    generation: string,
  ): Promise<void>;

  /** Delete a journal and all its contents from the remote. */
  deleteJournal(journalId: string, signal?: AbortSignal): Promise<void>;
}

export interface DownloadFailure {
  name: string;
  reason: string;
}

export interface SyncWarning {
  pageId: string;
  name: string;
  size?: number;
  reason: 'legacy-attachment-too-large' | 'chunk-generation-missing';
}

export interface SyncConflict {
  journalId: string;
  pageId: string;
  localModified: number;
  remoteModified: number;
}

export interface SyncResult {
  uploaded: string[]; // page IDs
  downloaded: string[]; // page IDs
  deleted: string[]; // page IDs
  conflicts: SyncConflict[];
  /** Attachments intentionally left dirty rather than risking legacy OOM. */
  warnings: SyncWarning[];
  /**
   * Web-only safety stop. The current renderer must be closed before another
   * sync resumes its immutable, unindexed attachment generations.
   */
  checkpointed?: boolean;
  /** Native-heavy work has consumed the tab-lifetime renderer allowance. */
  requiresFreshRenderer?: boolean;
  /**
   * Digest of the journal metadata both sides agree on after this run. The
   * caller persists it and passes it back as `previousMetadataDigest`.
   */
  metadataDigest?: string;
}

/** Stable, user-actionable failure classifications exposed by the sync manager. */
export type SyncErrorCode = 'password-changed-elsewhere' | 'journal-locked' | 'download-failed';

/**
 * The user-facing result of one requested sync. Unlike the engine result, this
 * keeps cancellation, readiness, authentication, and failure distinct so UI
 * code never has to guess what a null value meant.
 */
export type SyncRunOutcome =
  | { kind: 'completed'; result: SyncResult }
  | { kind: 'checkpointed'; result?: SyncResult }
  | { kind: 'cancelled' }
  | { kind: 'already-running' }
  | { kind: 'not-ready' }
  | { kind: 'authentication-required' }
  | { kind: 'failed'; errorCode?: SyncErrorCode };
