import type {
  FsStatusResult,
  SvnStatusChar,
  SvnStatusResult,
  SvnStatusSummary,
} from '@shared/types';
import { getWorstSvnStatus } from '@shared/svn-status-folders';

export const DEEP_STATUS_CACHE_TTL_MS = 2 * 60 * 1000;
export const DEEP_STATUS_CACHE_MAX_ENTRIES = 500;
export const DEEP_STATUS_CACHE_MAX_BYTES = 128 * 1024 * 1024;

export interface DeepStatusSnapshot {
  filesystem: FsStatusResult;
  workingCopy: SvnStatusResult;
  summary: SvnStatusSummary;
  estimatedBytes: number;
}

interface DeepStatusCacheEntry {
  snapshot: DeepStatusSnapshot;
  cachedAt: number;
}

interface ActiveScanGeneration {
  generation: number;
  users: number;
}

function normalizeStatusPath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isSameOrDescendantPath(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

export class StatusService {
  private readonly deepStatusCache = new Map<string, DeepStatusCacheEntry>();
  private readonly activeScanGenerations = new Map<string, ActiveScanGeneration>();
  private cachedBytes = 0;

  constructor(
    private readonly maxEntries = DEEP_STATUS_CACHE_MAX_ENTRIES,
    private readonly maxBytes = DEEP_STATUS_CACHE_MAX_BYTES
  ) {}

  trackScan(path: string) {
    const key = normalizeStatusPath(path);
    let active = this.activeScanGenerations.get(key);
    if (!active) {
      active = { generation: 0, users: 0 };
      this.activeScanGenerations.set(key, active);
    }
    const tracked = active;
    const { generation } = tracked;
    tracked.users += 1;
    return {
      key,
      generation,
      isCurrent: () => tracked.generation === generation,
      release: () => {
        tracked.users -= 1;
        if (tracked.users === 0) this.activeScanGenerations.delete(key);
      },
    };
  }

  getDeepStatus(path: string, maxAgeMs = DEEP_STATUS_CACHE_TTL_MS): FsStatusResult | null {
    return this.getSnapshot(path, maxAgeMs)?.filesystem ?? null;
  }

  getSnapshot(path: string, maxAgeMs = DEEP_STATUS_CACHE_TTL_MS): DeepStatusSnapshot | null {
    const cacheKey = normalizeStatusPath(path);
    const cached = this.deepStatusCache.get(cacheKey);
    if (!cached) return null;

    const age = Date.now() - cached.cachedAt;
    if (age > DEEP_STATUS_CACHE_TTL_MS) {
      this.removeSnapshot(cacheKey);
      return null;
    }
    if (age > maxAgeMs) return null;

    this.deepStatusCache.delete(cacheKey);
    this.deepStatusCache.set(cacheKey, cached);
    return cached.snapshot;
  }

  setSnapshot(path: string, snapshot: DeepStatusSnapshot): void {
    const cacheKey = normalizeStatusPath(path);
    this.removeSnapshot(cacheKey);
    if (snapshot.estimatedBytes > this.maxBytes) return;
    const now = Date.now();
    for (const [key, cached] of this.deepStatusCache) {
      if (now - cached.cachedAt > DEEP_STATUS_CACHE_TTL_MS) this.removeSnapshot(key);
    }
    this.deepStatusCache.set(cacheKey, {
      snapshot,
      cachedAt: now,
    });
    this.cachedBytes += snapshot.estimatedBytes;

    while (this.deepStatusCache.size > this.maxEntries || this.cachedBytes > this.maxBytes) {
      const oldestKey = this.deepStatusCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeSnapshot(oldestKey);
    }
  }

  private removeSnapshot(key: string): void {
    const cached = this.deepStatusCache.get(key);
    if (!cached) return;
    this.cachedBytes -= cached.snapshot.estimatedBytes;
    this.deepStatusCache.delete(key);
  }

  getCachedPathStatus(path: string): SvnStatusChar | null {
    const normalizedPath = normalizeStatusPath(path);
    let worstStatus: SvnStatusChar = ' ';
    let matched = false;

    const now = Date.now();
    for (const [key, cached] of this.deepStatusCache) {
      if (now - cached.cachedAt > DEEP_STATUS_CACHE_TTL_MS) {
        this.removeSnapshot(key);
        continue;
      }
      if (
        !isSameOrDescendantPath(normalizedPath, key) &&
        !isSameOrDescendantPath(key, normalizedPath)
      )
        continue;
      for (const entry of cached.snapshot.filesystem.allEntries) {
        const entryPath = normalizeStatusPath(entry.fullPath);
        if (entryPath === normalizedPath || entryPath.startsWith(`${normalizedPath}/`)) {
          matched = true;
          worstStatus = getWorstSvnStatus(worstStatus, entry.status);
        }
      }
    }

    return matched ? worstStatus : null;
  }

  invalidatePath(path: string): void {
    this.invalidatePaths([path]);
  }

  invalidatePaths(paths: string[]): void {
    const affectedPaths = paths.map(normalizeStatusPath);
    const isAffected = (path: string) =>
      affectedPaths.some(
        (affected) =>
          isSameOrDescendantPath(path, affected) || isSameOrDescendantPath(affected, path)
      );
    for (const path of this.deepStatusCache.keys()) {
      if (isAffected(path)) this.removeSnapshot(path);
    }
    for (const [path, scan] of this.activeScanGenerations) {
      if (isAffected(path)) scan.generation += 1;
    }
  }

  clear(): void {
    for (const scan of this.activeScanGenerations.values()) scan.generation += 1;
    this.deepStatusCache.clear();
    this.cachedBytes = 0;
  }

  getStateForTests() {
    return {
      deepStatusCacheSize: this.deepStatusCache.size,
      cachedPaths: Array.from(this.deepStatusCache.keys()),
      cachedBytes: this.cachedBytes,
      maxEntries: this.maxEntries,
    };
  }
}

let statusService: StatusService | null = null;

export function getStatusService(): StatusService {
  statusService ??= new StatusService();
  return statusService;
}

export function resetStatusServiceForTests(service: StatusService | null = null): void {
  statusService = service;
}
