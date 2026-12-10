import { OFFLINE_CACHE_TTL_MS } from '@shared/constants';
import { statusSummaryCacheKey, summarizeSvnStatus } from '@shared/svn-status-summary';
import type {
  SvnCacheNamespace,
  SvnInfoResult,
  SvnListResult,
  SvnLogResult,
  SvnStatusResult,
  SvnStatusSummary,
} from '@shared/types';

import { assertSuccessfulSvnRead } from './svnReadResult';

export interface CachedReadResult<T> {
  data: T;
  source: 'network' | 'cache';
  cachedAt: number;
  age: number;
}

interface CachedReadOptions<T> {
  namespace: SvnCacheNamespace;
  key: string;
  path: string;
  read: () => Promise<T>;
  validate?: (result: T) => T;
  ttlMs?: number;
  persistInBackground?: boolean;
}

export async function readWithPersistentCache<T>({
  namespace,
  key,
  path,
  read,
  validate,
  ttlMs = OFFLINE_CACHE_TTL_MS,
  persistInBackground = false,
}: CachedReadOptions<T>): Promise<CachedReadResult<T>> {
  const operationStartedAt = Date.now();
  let result: T;
  try {
    result = validate ? validate(await read()) : await read();
  } catch (onlineError) {
    const cached = await window.api.svnCache?.get<T>(namespace, key);
    if (!cached) throw onlineError;
    return {
      data: cached.data,
      source: 'cache',
      cachedAt: cached.cachedAt,
      age: Math.max(0, Date.now() - cached.cachedAt),
    };
  }

  async function persist(): Promise<void> {
    try {
      await window.api.svnCache?.set(namespace, key, path, result, ttlMs, operationStartedAt);
    } catch {
      // A cache storage failure must not turn a successful SVN read into an error.
    }
  }
  if (persistInBackground) void persist();
  else await persist();

  return {
    data: result,
    source: 'network',
    cachedAt: operationStartedAt,
    age: 0,
  };
}

export function readCachedInfo(
  path: string,
  read: () => Promise<SvnInfoResult> = () => window.api.svn.info(path),
  persistInBackground = false
): Promise<CachedReadResult<SvnInfoResult>> {
  return readWithPersistentCache({ namespace: 'info', key: path, path, read, persistInBackground });
}

export async function readCachedStatusSummary(
  path: string,
  signal: AbortSignal,
  read: () => Promise<SvnStatusSummary>
): Promise<CachedReadResult<SvnStatusSummary>> {
  const now = Date.now();
  try {
    const data = await read();
    signal.throwIfAborted();
    return { data, source: 'network', cachedAt: now, age: 0 };
  } catch (error) {
    signal.throwIfAborted();
    const summary = await window.api.svnCache?.get<SvnStatusSummary>(
      'status',
      statusSummaryCacheKey(path)
    );
    signal.throwIfAborted();
    if (summary) {
      return {
        data: summary.data,
        source: 'cache',
        cachedAt: summary.cachedAt,
        age: Math.max(0, Date.now() - summary.cachedAt),
      };
    }
    // Previous versions persisted the whole result under the path.
    const cached = await window.api.svnCache?.get<SvnStatusResult>('status', path);
    signal.throwIfAborted();
    if (!cached) throw error;
    return {
      data: summarizeSvnStatus(cached.data.entries),
      source: 'cache',
      cachedAt: cached.cachedAt,
      age: Math.max(0, Date.now() - cached.cachedAt),
    };
  }
}

export function getListCacheKey(
  url: string,
  revision = 'HEAD',
  depth: 'empty' | 'immediates' | 'infinity' = 'immediates',
  username = ''
): string {
  return JSON.stringify([url.replace(/\/+$/, ''), revision, depth, username]);
}

export function readCachedList(
  url: string,
  revision: string,
  depth: 'empty' | 'immediates' | 'infinity',
  username: string,
  read: () => Promise<SvnListResult>
): Promise<CachedReadResult<SvnListResult>> {
  return readWithPersistentCache({
    namespace: 'entries',
    key: getListCacheKey(url, revision, depth, username),
    path: url,
    read,
    validate: assertSuccessfulSvnRead,
  });
}

export function readCachedLog(
  path: string,
  key: string,
  read: () => Promise<SvnLogResult>
): Promise<CachedReadResult<SvnLogResult>> {
  return readWithPersistentCache({
    namespace: 'log',
    key,
    path,
    read,
    validate: assertSuccessfulSvnRead,
    ttlMs: 7 * 24 * 60 * 60 * 1000,
  });
}
