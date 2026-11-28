import { recordDriveRequestTrace } from '../debug-trace';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';

export class GDriveApiError extends Error {
  constructor(
    readonly status: number,
    detail?: string,
  ) {
    super(`Drive API error (${status})${detail ? `: ${detail}` : ''}`);
    this.name = 'GDriveApiError';
  }
}

export class GDriveAuthenticationError extends Error {
  constructor(message = 'Drive authentication could not be refreshed') {
    super(message);
    this.name = 'GDriveAuthenticationError';
  }
}

type AccessTokenRefresher = () => Promise<string | null>;

/**
 * A store registers its credential source for the lifetime of a connected
 * token. The request layer owns the one allowed replay after a 401, so every
 * Drive operation gets the same behavior rather than each call site deciding
 * whether authentication errors are retryable.
 */
const tokenRefreshers = new Map<string, AccessTokenRefresher>();
const tokenRefreshesInFlight = new Map<string, Promise<string | null>>();

export function registerAccessTokenRefresher(
  accessToken: string,
  refresher: AccessTokenRefresher,
): void {
  tokenRefreshers.set(accessToken, refresher);
}

export function unregisterAccessTokenRefresher(accessToken: string): void {
  tokenRefreshers.delete(accessToken);
  tokenRefreshesInFlight.delete(accessToken);
}

function refreshAccessToken(
  accessToken: string,
  refresher: AccessTokenRefresher,
): Promise<string | null> {
  let inFlight = tokenRefreshesInFlight.get(accessToken);
  if (!inFlight) {
    inFlight = refresher().finally(() => tokenRefreshesInFlight.delete(accessToken));
    tokenRefreshesInFlight.set(accessToken, inFlight);
  }
  return inFlight;
}

function generateBoundary(): string {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `---canto-${random}---`;
}

interface FileMetadata {
  name: string;
  mimeType?: string;
  parents?: string[];
}

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
}

function authHeaders(accessToken: string): HeadersInit {
  return { Authorization: `Bearer ${accessToken}` };
}

/**
 * Build multipart bytes without first joining an attachment payload into another
 * full-size JavaScript string. Chrome can stream Blob parts to fetch directly.
 * Native keeps its established string body because its fetch implementation is
 * not the browser path under investigation.
 */
function multipartBody(
  boundary: string,
  metadata: Partial<FileMetadata>,
  content: string,
): string | Blob {
  const parts = [
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
    JSON.stringify(metadata),
    `\r\n--${boundary}\r\nContent-Type: ${metadata.mimeType ?? 'application/json'}\r\n\r\n`,
    content,
    `\r\n--${boundary}--`,
  ];

  if (typeof document !== 'undefined' && typeof Blob !== 'undefined') {
    return new Blob(parts, { type: `multipart/related; boundary=${boundary}` });
  }
  return parts.join('');
}

function cancelledError(): DOMException {
  return new DOMException('Sync cancelled', 'AbortError');
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelledError());
      return;
    }
    const onAbort = () => {
      globalThis.clearTimeout(timeout);
      reject(cancelledError());
    };
    const timeout = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type RetryDelay = (ms: number, signal?: AbortSignal) => Promise<void>;
let retryDelay: RetryDelay = abortableDelay;

/** @internal Replace the retry wait in tests; `undefined` restores the real delay. */
export function _setDriveRetryDelayForTests(delay: RetryDelay | undefined): void {
  retryDelay = delay ?? abortableDelay;
}

/** Transient failures get at most this many replays after the first attempt. */
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 30_000;
const RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

/** Exponential backoff with jitter, or Drive's Retry-After (seconds or HTTP date). */
function retryDelayMs(retry: number, retryAfter: string | null | undefined): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, MAX_RETRY_DELAY_MS);
  }
  const backoff = BASE_RETRY_DELAY_MS * 2 ** retry;
  return Math.min(backoff + Math.floor(Math.random() * (backoff / 2)), MAX_RETRY_DELAY_MS);
}

/** Drive reports quota throttling as 403 with a rate-limit reason in the body. */
async function isRateLimited(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  try {
    const body = JSON.parse(await response.clone().text()) as {
      error?: { errors?: { reason?: string }[] };
    };
    return (body.error?.errors ?? []).some((e) => RATE_LIMIT_REASONS.has(e.reason ?? ''));
  } catch {
    return false;
  }
}

function assertGoogleDriveUrl(input: string): void {
  try {
    if (new URL(input).origin !== 'https://www.googleapis.com') {
      throw new Error('Refusing a non-Google Drive request');
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'Refusing a non-Google Drive request') {
      throw error;
    }
    throw new Error('Refusing an invalid Google Drive request');
  }
}

/**
 * Fetch with bounded retries on transient errors while retaining cancellation.
 * A 401 is replayed once with refreshed credentials, and every later replay
 * keeps those credentials. A create (`POST`) may already have reached Drive
 * after a network error or 5xx, so only requests Drive explicitly rejected
 * (408/429/rate-limit 403) are replayed for it.
 */
async function fetchWithRetry(input: string, init?: RequestInit): Promise<Response> {
  assertGoogleDriveUrl(input);
  const signal = init?.signal ?? undefined;
  if (signal?.aborted) throw cancelledError();
  const idempotent = (init?.method ?? 'GET').toUpperCase() !== 'POST';
  let requestInit = init;
  let refreshed = false;

  const attempt = async (): Promise<Response> => {
    const startedAt = performance.now();
    try {
      const response = await fetch(input, requestInit);
      recordDriveRequestTrace(input, requestInit, startedAt, response);
      return response;
    } catch (error) {
      recordDriveRequestTrace(input, requestInit, startedAt);
      throw error;
    }
  };

  const refreshCredentials = async (): Promise<boolean> => {
    const headers = new Headers(requestInit?.headers);
    const token = headers.get('Authorization')?.match(/^Bearer (.+)$/)?.[1];
    const refresh = token ? tokenRefreshers.get(token) : undefined;
    if (!token || !refresh) return false;
    const nextToken = await refreshAccessToken(token, refresh);
    if (!nextToken || nextToken === token) throw new GDriveAuthenticationError();
    headers.set('Authorization', `Bearer ${nextToken}`);
    requestInit = { ...requestInit, headers };
    return true;
  };

  for (let retry = 0; ; retry++) {
    let response: Response;
    try {
      response = await attempt();
    } catch (error) {
      if (signal?.aborted || !idempotent || retry >= MAX_RETRIES) throw error;
      await retryDelay(retryDelayMs(retry, null), signal);
      continue;
    }

    if (response.status === 401 && !refreshed) {
      refreshed = true;
      if (await refreshCredentials()) {
        retry--;
        continue;
      }
      return response;
    }

    const transient =
      response.status === 408 ||
      response.status === 429 ||
      (await isRateLimited(response)) ||
      (idempotent && response.status >= 500);
    if (!transient || retry >= MAX_RETRIES) return response;
    await retryDelay(retryDelayMs(retry, response.headers?.get?.('Retry-After')), signal);
  }
}

async function handleResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (!response.ok) {
    throw new GDriveApiError(response.status);
  }
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Drive API: invalid JSON response (${response.status})`);
  }
}

export async function listFiles(
  accessToken: string,
  query: string,
  spaces = 'drive',
  signal?: AbortSignal,
): Promise<DriveFile[]> {
  const files: DriveFile[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      q: query,
      spaces,
      fields: 'nextPageToken,files(id,name,mimeType,modifiedTime)',
      pageSize: '1000',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await fetchWithRetry(`${DRIVE_API}/files?${params}`, {
      headers: authHeaders(accessToken),
      signal,
    });
    const data = await handleResponse<{ files?: DriveFile[]; nextPageToken?: string }>(res);
    files.push(...(data.files ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return files;
}

export async function getFile(
  accessToken: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<DriveFile> {
  const params = new URLSearchParams({ fields: 'id,name,mimeType,modifiedTime' });
  const res = await fetchWithRetry(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?${params}`, {
    headers: authHeaders(accessToken),
    signal,
  });
  return handleResponse<DriveFile>(res);
}

export interface FileContentWithEtag {
  content: string;
  /** Required for a conditional update; absent only on a malformed proxy response. */
  etag: string | null;
}

export async function getFileContentWithEtag(
  accessToken: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<FileContentWithEtag> {
  const res = await fetchWithRetry(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: authHeaders(accessToken),
    signal,
  });
  if (!res.ok) {
    throw new GDriveApiError(res.status);
  }
  return {
    content: await res.text(),
    etag: res.headers?.get('etag') ?? null,
  };
}

export async function getFileContent(
  accessToken: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<string> {
  return (await getFileContentWithEtag(accessToken, fileId, signal)).content;
}

export async function createFile(
  accessToken: string,
  metadata: FileMetadata,
  content: string,
  spaces = 'drive',
  signal?: AbortSignal,
): Promise<DriveFile> {
  const boundary = generateBoundary();
  const body = multipartBody(
    boundary,
    {
      ...metadata,
      parents: metadata.parents ?? (spaces === 'appDataFolder' ? ['appDataFolder'] : undefined),
    },
    content,
  );

  const res = await fetchWithRetry(`${UPLOAD_API}/files?uploadType=multipart`, {
    method: 'POST',
    headers: {
      ...authHeaders(accessToken),
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
    signal,
  });
  return handleResponse<DriveFile>(res);
}

export async function updateFile(
  accessToken: string,
  fileId: string,
  metadata: Partial<FileMetadata>,
  content: string,
  signal?: AbortSignal,
  ifMatch?: string,
): Promise<DriveFile> {
  const boundary = generateBoundary();
  const body = multipartBody(boundary, metadata, content);

  const res = await fetchWithRetry(
    `${UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=multipart`,
    {
      method: 'PATCH',
      headers: {
        ...authHeaders(accessToken),
        'Content-Type': `multipart/related; boundary=${boundary}`,
        ...(ifMatch ? { 'If-Match': ifMatch } : {}),
      },
      body,
      signal,
    },
  );
  return handleResponse<DriveFile>(res);
}

export async function deleteFile(
  accessToken: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetchWithRetry(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: authHeaders(accessToken),
    signal,
  });
  if (!res.ok && res.status !== 404) {
    // Drive's raw error body can include implementation details or user data.
    // Keep the UI diagnostic stable and safe while still distinguishing an
    // opaque provider failure from a successful/absent delete.
    throw new GDriveApiError(res.status, 'Google Drive returned no usable error details');
  }
}
