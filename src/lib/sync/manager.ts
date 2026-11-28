import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import {
  SyncEngine,
  isSyncCancelledError,
  isSyncIncompleteError,
  isSyncPasswordChangedElsewhereError,
  SyncCancelledError,
} from './engine';
import type { LocalStore } from '@/lib/storage/types';
import type { RemoteStore, SyncErrorCode, SyncResult, SyncRunOutcome } from './types';
import { deriveKey, LEGACY_KDF_ITERATIONS } from '@/lib/encryption/password';
import { base64ToUint8, releaseAndZeroAesKey } from '@/lib/encryption/utils';
import { assertUsableDerivedKey } from '@/lib/storage/integrity';
import { RendererWorkLedger } from './renderer-work-ledger';

const LAST_SYNC_PREFIX = 'canto:lastSync:';
const LAST_REMOTE_SALT_PREFIX = 'canto:lastRemoteSalt:';
const LAST_METADATA_DIGEST_PREFIX = 'canto:lastMetadataDigest:';

/** A secure journal has no usable key in memory; it must be unlocked first. */
export class SyncJournalLockedError extends Error {
  constructor() {
    super('This journal is locked. Unlock it to sync.');
    this.name = 'SyncJournalLockedError';
  }
}

function syncErrorCode(error: unknown): SyncErrorCode | undefined {
  if (isSyncPasswordChangedElsewhereError(error)) return 'password-changed-elsewhere';
  if (error instanceof SyncJournalLockedError) return 'journal-locked';
  if (isSyncIncompleteError(error)) return 'download-failed';
  return undefined;
}

export type SyncStatus = 'idle' | 'syncing' | 'checkpointed' | 'error';

export interface SyncProgress {
  current: number;
  total: number;
}

export interface SyncState {
  status: SyncStatus;
  lastSynced: number | null; // unix ms
  error?: string;
  errorCode?: SyncErrorCode;
  errorStack?: string;
  progress?: SyncProgress;
  requiresFreshRenderer?: boolean;
}

export class SyncManager {
  private states = new Map<string, SyncState>();
  private locks = new Set<string>();
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private abortControllers = new Map<string, AbortController>();
  private listeners = new Set<() => void>();
  /** Debounced runs that fired while their journal was already syncing. */
  private requeued = new Map<string, { accessToken: string; derivedKey?: Uint8Array }>();
  private accessTokenRefresher: (() => Promise<string | null>) | undefined;
  private readonly rendererWorkLedger: RendererWorkLedger | undefined;

  constructor(
    private local: LocalStore,
    private store: RemoteStore,
    private readonly webCheckpointing = Platform.OS === 'web',
  ) {
    this.rendererWorkLedger = this.webCheckpointing ? new RendererWorkLedger() : undefined;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify() {
    for (const l of this.listeners) l();
  }

  getState(journalId: string): SyncState {
    return (
      this.states.get(journalId) ??
      (this.hasWebCheckpoint()
        ? { status: 'checkpointed', lastSynced: null, requiresFreshRenderer: true }
        : { status: 'idle', lastSynced: null })
    );
  }

  /**
   * The ledger lives in sessionStorage: it survives a reload (which may reuse
   * the same renderer process and its native allocations) and is discarded
   * only when the tab is fully closed.
   */
  private hasWebCheckpoint(): boolean {
    return this.rendererWorkLedger?.requiresFreshRenderer === true;
  }

  private setState(journalId: string, state: SyncState) {
    this.states.set(journalId, state);
    this.notify();
  }

  /**
   * Install the one credential refresher shared by manual and debounced runs.
   * It is owned by the manager, so a finishing run can never remove the
   * protection another concurrent run still relies on.
   */
  setAccessTokenRefresher(refresher: (() => Promise<string | null>) | undefined): void {
    this.accessTokenRefresher = refresher;
    this.store.setAccessTokenRefresher?.(refresher);
  }

  async connectWithToken(
    accessToken: string,
    refreshAccessToken?: () => Promise<string | null>,
  ): Promise<void> {
    if (refreshAccessToken) this.setAccessTokenRefresher(refreshAccessToken);
    await this.store.connect({ accessToken });
  }

  /** Sign-out: stop every running or pending sync before dropping credentials. */
  async disconnect(): Promise<void> {
    this.dispose();
    this.accessTokenRefresher = undefined;
    this.store.setAccessTokenRefresher?.(undefined);
    await this.store.disconnect();
  }

  /** Cancel a running or pending sync without altering its remote backup. */
  cancelSync(journalId: string): void {
    this.abortControllers.get(journalId)?.abort();
    this.requeued.delete(journalId);

    const timer = this.debounceTimers.get(journalId);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(journalId);
    }

    const state = this.getState(journalId);
    if (state.status === 'syncing') {
      this.setState(journalId, { status: 'idle', lastSynced: state.lastSynced });
    }
  }

  /** Cancel every active sync before the owning app context is torn down. */
  dispose(): void {
    for (const journalId of new Set([
      ...this.abortControllers.keys(),
      ...this.debounceTimers.keys(),
      ...this.requeued.keys(),
    ])) {
      this.cancelSync(journalId);
    }
  }

  /** Abort active work before JournalKeyProvider zeroes its cached keys. */
  cancelAllSyncs(): void {
    this.dispose();
  }

  /**
   * Record the remote registry salt for a journal — used by cloud import to seed
   * the lastKnownRemoteSalt so the next sync correctly identifies that local
   * matches remote.
   */
  async recordRemoteSalt(journalId: string, salt: string): Promise<void> {
    await AsyncStorage.setItem(LAST_REMOTE_SALT_PREFIX + journalId, salt);
  }

  /**
   * Clear all sync state for a journal. Called when a journal is deleted locally
   * so that a later recreate/re-import with the same ID does not inherit stale
   * salt/timestamp data.
   */
  async forgetJournal(journalId: string): Promise<void> {
    this.cancelSync(journalId);
    await AsyncStorage.removeItem(LAST_SYNC_PREFIX + journalId);
    await AsyncStorage.removeItem(LAST_REMOTE_SALT_PREFIX + journalId);
    await AsyncStorage.removeItem(LAST_METADATA_DIGEST_PREFIX + journalId);
    this.states.delete(journalId);
    this.notify();
  }

  /** Restore the prior value if cancellation wins while AsyncStorage is writing. */
  private async persistForRun(
    key: string,
    value: string,
    controller: AbortController,
    isCurrentRun: () => boolean,
  ): Promise<void> {
    if (controller.signal.aborted || !isCurrentRun()) throw new SyncCancelledError();
    const previous = await AsyncStorage.getItem(key);
    if (controller.signal.aborted || !isCurrentRun()) throw new SyncCancelledError();
    await AsyncStorage.setItem(key, value);
    if (controller.signal.aborted || !isCurrentRun()) {
      if (previous == null) await AsyncStorage.removeItem(key);
      else await AsyncStorage.setItem(key, previous);
      throw new SyncCancelledError();
    }
  }

  async syncJournal(
    journalId: string,
    accessToken: string,
    derivedKey?: Uint8Array,
  ): Promise<SyncResult | null> {
    if (this.locks.has(journalId)) return null;
    this.locks.add(journalId);
    const controller = new AbortController();
    this.abortControllers.set(journalId, controller);
    const throwIfCancelled = () => {
      if (controller.signal.aborted) throw new SyncCancelledError();
    };
    const isCurrentRun = () => this.abortControllers.get(journalId) === controller;
    let lastSynced: number | null = null;
    let ownedSyncKey: Uint8Array | undefined;

    try {
      // Load last sync time
      const lastSyncStr = await AsyncStorage.getItem(LAST_SYNC_PREFIX + journalId);
      throwIfCancelled();
      lastSynced = lastSyncStr ? parseInt(lastSyncStr, 10) : null;

      // Load last-known remote salt — used by engine to disambiguate "I changed
      // password locally" (push) from "another device changed password" (abort).
      const previousRemoteSalt =
        (await AsyncStorage.getItem(LAST_REMOTE_SALT_PREFIX + journalId)) ?? undefined;
      const previousMetadataDigest =
        (await AsyncStorage.getItem(LAST_METADATA_DIGEST_PREFIX + journalId)) ?? undefined;
      throwIfCancelled();

      this.setState(journalId, { status: 'syncing', lastSynced });
      await this.connectWithToken(accessToken);
      throwIfCancelled();
      const engine = new SyncEngine(this.local, this.store);

      // Ensure we always have a private copy of the sync key so in-place
      // zeroing in JournalKeyContext cannot turn an active sync into zero-key
      // ciphertext. Zero our private copy in finally.
      if (derivedKey) {
        assertUsableDerivedKey(derivedKey);
        ownedSyncKey = new Uint8Array(derivedKey);
      } else {
        const journals = await this.local.listJournals();
        throwIfCancelled();
        const journal = journals.find((j) => j.id === journalId);
        // Only a non-secure journal has an empty-password sync key; a secure
        // journal without its key fails closed instead of guessing one.
        if (journal?.secure) throw new SyncJournalLockedError();
        if (journal?.salt) {
          const saltBytes = base64ToUint8(journal.salt);
          ownedSyncKey = await deriveKey(
            '',
            saltBytes,
            journal.kdfIterations ?? LEGACY_KDF_ITERATIONS,
          );
        } else {
          throw new Error(`[Sync] Journal ${journalId} has no salt — cannot derive sync key`);
        }
      }
      const syncKey = ownedSyncKey;

      // Catalog-based no-op sync can compare hundreds of entries without an
      // await between them. Emitting a React state update for each comparison
      // queues touch work on Android's JS thread even after the transfer is
      // complete, so progress is a sampled UI signal rather than an event log.
      let lastProgressNotificationAt = Number.NEGATIVE_INFINITY;
      const result = await engine.sync(
        journalId,
        syncKey,
        (current, total) => {
          const now = Date.now();
          const shouldNotify =
            current === 1 || current === total || now - lastProgressNotificationAt >= 100;
          if (!controller.signal.aborted && isCurrentRun() && shouldNotify) {
            lastProgressNotificationAt = now;
            this.setState(journalId, {
              status: 'syncing',
              lastSynced,
              progress: { current, total },
            });
          }
        },
        previousRemoteSalt,
        controller.signal,
        {
          previousMetadataDigest,
          ...(this.webCheckpointing ? { rendererWorkLedger: this.rendererWorkLedger } : {}),
        },
      );
      throwIfCancelled();
      if (result.checkpointed) {
        if (isCurrentRun()) {
          this.setState(journalId, {
            status: 'checkpointed',
            lastSynced,
            requiresFreshRenderer: true,
          });
        }
        return { ...result, checkpointed: true, requiresFreshRenderer: true };
      }

      // After a successful sync, record the remote salt for future sync comparisons.
      // We re-fetch the registry to get the current state (which may have just been
      // updated by our sync if a key rotation happened).
      try {
        const remoteJournals = await this.store.listRemoteJournals(controller.signal);
        throwIfCancelled();
        const updatedRemote = remoteJournals.find((j) => j.id === journalId);
        if (updatedRemote?.salt) {
          await this.persistForRun(
            LAST_REMOTE_SALT_PREFIX + journalId,
            updatedRemote.salt,
            controller,
            isCurrentRun,
          );
        }
      } catch (err) {
        if (isSyncCancelledError(err) || controller.signal.aborted) throw err;
        // Non-fatal: missing salt record means next sync defaults to "no history" mode.
        console.warn(`[Canto] Failed to record remote salt for ${journalId}:`, errorName(err));
      }
      if (result.metadataDigest) {
        await this.persistForRun(
          LAST_METADATA_DIGEST_PREFIX + journalId,
          result.metadataDigest,
          controller,
          isCurrentRun,
        );
      }

      const now = Date.now();
      await this.persistForRun(LAST_SYNC_PREFIX + journalId, String(now), controller, isCurrentRun);
      if (isCurrentRun()) {
        this.setState(journalId, {
          status: 'idle',
          lastSynced: now,
          ...(this.hasWebCheckpoint() ? { requiresFreshRenderer: true } : {}),
        });
      }

      return this.hasWebCheckpoint() ? { ...result, requiresFreshRenderer: true } : result;
    } catch (err) {
      if (isSyncCancelledError(err) || controller.signal.aborted || !isCurrentRun()) {
        if (isCurrentRun()) {
          this.setState(journalId, {
            status: 'idle',
            lastSynced,
            ...(this.hasWebCheckpoint() ? { requiresFreshRenderer: true } : {}),
          });
        }
        return null;
      }

      // Error text is shown in the UI and logs: engine/storage messages carry
      // ids, never journal titles, file names, or paths. The stack is kept
      // for the debug surface only.
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      console.error(`[Canto] Sync failed for ${journalId}:`, errorName(err));
      this.setState(journalId, {
        status: 'error',
        lastSynced: lastSynced ?? null,
        error: message,
        errorCode: syncErrorCode(err),
        errorStack: stack,
        requiresFreshRenderer: this.hasWebCheckpoint(),
      });
      return null;
    } finally {
      if (ownedSyncKey) releaseAndZeroAesKey(ownedSyncKey);
      if (isCurrentRun()) this.abortControllers.delete(journalId);
      this.locks.delete(journalId);
      this.runRequeued(journalId);
    }
  }

  /** Start a debounced run that arrived while this journal was locked. */
  private runRequeued(journalId: string): void {
    const pending = this.requeued.get(journalId);
    if (!pending) return;
    this.requeued.delete(journalId);
    void this.syncJournal(journalId, pending.accessToken, pending.derivedKey);
  }

  /**
   * Classify every user-requested run without exposing the nullable legacy
   * result to UI callers. The raw `syncJournal` API remains available to
   * background scheduling and existing integrations.
   */
  async runJournalSync(
    journalId: string,
    accessToken: string,
    derivedKey?: Uint8Array,
    refreshAccessToken?: () => Promise<string | null>,
  ): Promise<SyncRunOutcome> {
    if (this.locks.has(journalId)) return { kind: 'already-running' };

    if (refreshAccessToken) this.setAccessTokenRefresher(refreshAccessToken);
    const result = await this.syncJournal(journalId, accessToken, derivedKey);
    if (result) {
      return result.checkpointed ? { kind: 'checkpointed', result } : { kind: 'completed', result };
    }

    const state = this.getState(journalId);
    if (state.status === 'error') return { kind: 'failed', errorCode: state.errorCode };
    if (state.status === 'checkpointed' || state.requiresFreshRenderer) {
      return { kind: 'checkpointed' };
    }
    return { kind: 'cancelled' };
  }

  scheduleSyncDebounced(
    journalId: string,
    accessToken: string,
    derivedKey?: Uint8Array,
    delayMs = 5000,
  ) {
    const existing = this.debounceTimers.get(journalId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.debounceTimers.delete(journalId);
      // A run already in progress started from an older snapshot; run once
      // more after it releases the lock instead of dropping these edits.
      if (this.locks.has(journalId)) {
        this.requeued.set(journalId, { accessToken, derivedKey });
        return;
      }
      void this.syncJournal(journalId, accessToken, derivedKey);
    }, delayMs);
    this.debounceTimers.set(journalId, timer);
  }

  async loadLastSynced(journalId: string): Promise<number | null> {
    const stored = await AsyncStorage.getItem(LAST_SYNC_PREFIX + journalId);
    return stored ? parseInt(stored, 10) : null;
  }

  getRemoteStore(): RemoteStore {
    return this.store;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
