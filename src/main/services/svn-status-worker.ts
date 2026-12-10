import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'path';

import type {
  FsStatusResult,
  SvnStatusResult,
  SvnStatusSummary,
  UnicodePathWarnings,
} from '@shared/types';

import { collectStatusUnicodeWarnings } from '../utils/svn-status-warnings';
import { getSharedWorkerPool } from '../workers/WorkerPool';
import type { WorkerPriority } from '../workers/types';
import { getStatusService, type DeepStatusSnapshot } from './status-service';
import { resolveSvnExecution } from './svn-executor';

export type FsStatusDepth = 'empty' | 'files' | 'immediates' | 'infinity';

const activeFsStatusRequests = new Map<string, Promise<FsStatusResult>>();

interface RecursiveStatusRequest {
  id: string;
  controller: AbortController;
  result: Promise<DeepStatusSnapshot>;
  subscribers: number;
}

const recursiveStatusRequests = new Map<string, RecursiveStatusRequest>();
const localStatusControllers = new Map<string, AbortController>();

export function cancelLocalStatusRequest(jobId: string): boolean {
  const controller = localStatusControllers.get(jobId);
  if (!controller) return false;
  controller.abort(new Error('SVN operation cancelled'));
  return true;
}

async function joinRecursiveStatus(
  path: string,
  priority: WorkerPriority,
  signal?: AbortSignal
): Promise<DeepStatusSnapshot> {
  signal?.throwIfAborted();
  const statusService = getStatusService();
  const cached = statusService.getSnapshot(path);
  if (cached) return cached;

  const scan = statusService.trackScan(path);
  const key = JSON.stringify([scan.key, scan.generation]);
  let request = recursiveStatusRequests.get(key);
  if (!request) {
    const id = `recursive-status:${randomUUID()}`;
    const controller = new AbortController();
    const result = (async () => {
      const { svnCommand, context } = await resolveSvnExecution();
      controller.signal.throwIfAborted();
      const { workingCopy, summary, estimatedBytes, ...filesystem } =
        await getSharedWorkerPool().run(
          'svn:deepStatus',
          { dirPath: path, svnCommand, context },
          {
            id,
            priority,
          }
        );
      controller.signal.throwIfAborted();
      const snapshot = { filesystem, workingCopy, summary, estimatedBytes };
      if (scan.isCurrent()) statusService.setSnapshot(path, snapshot);
      return snapshot;
    })();
    request = { id, controller, result, subscribers: 0 };
    recursiveStatusRequests.set(key, request);
    const removeCompletedRequest = () => {
      if (recursiveStatusRequests.get(key)?.id === id) recursiveStatusRequests.delete(key);
    };
    void result.then(removeCompletedRequest, removeCompletedRequest);
  }

  request.subscribers += 1;
  let onAbort: (() => void) | undefined;
  try {
    const result = request.result;
    if (!signal) return await result;
    return await new Promise<DeepStatusSnapshot>((resolveResult, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      void result.then(resolveResult, reject);
    });
  } finally {
    scan.release();
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    request.subscribers -= 1;
    if (request.subscribers === 0 && recursiveStatusRequests.get(key) === request) {
      recursiveStatusRequests.delete(key);
      request.controller.abort(new Error('SVN operation cancelled'));
      getSharedWorkerPool().cancel(request.id);
    }
  }
}

export async function getWorkerDeepStatus(
  path: string,
  signal: AbortSignal
): Promise<FsStatusResult> {
  const { filesystem } = await joinRecursiveStatus(path, 'background', signal);
  return filesystem;
}

export function getWorkerFsStatus(
  dirPath: string,
  depth: FsStatusDepth = 'immediates'
): Promise<FsStatusResult> {
  const jobId = `fs-status:${depth}:${dirPath}`;
  const activeRequest = activeFsStatusRequests.get(jobId);
  if (activeRequest) return activeRequest;

  const request = (async () => {
    const { svnCommand, context } = await resolveSvnExecution();
    const result = await getSharedWorkerPool().run(
      'svn:fsStatus',
      {
        dirPath,
        svnCommand,
        context,
        depth,
      },
      {
        id: jobId,
        priority: 'interactive',
        joinExisting: true,
      }
    );
    return withUnicodeWarnings(
      result,
      result.allEntries.map((entry) => entry.fullPath)
    );
  })();

  activeFsStatusRequests.set(jobId, request);
  const removeCompletedRequest = () => {
    if (activeFsStatusRequests.get(jobId) === request) {
      activeFsStatusRequests.delete(jobId);
    }
  };
  void request.then(removeCompletedRequest, removeCompletedRequest);
  return request;
}

export interface WorkerSvnStatusOptions {
  showUpdates?: boolean;
  trustSslFailures?: boolean;
  trustedSslFailures?: string;
  credentials?: { username: string; password: string };
  jobId?: string;
  fresh?: boolean;
}

/**
 * Attaches `unicodeWarnings` to a finished status result — additively and
 * only when there is something to report, so the existing output shape is
 * untouched otherwise.
 */
async function withUnicodeWarnings<T extends object>(
  result: T,
  scanPaths: string[]
): Promise<T & { unicodeWarnings?: UnicodePathWarnings }> {
  const warnings = await collectStatusUnicodeWarnings(scanPaths);
  return warnings ? { ...result, unicodeWarnings: warnings } : result;
}

/** Absolutizes root-relative svn status entry paths ('.', 'src/x', ...). */
function toAbsoluteScanPaths(rootDir: string, entryPaths: string[]): string[] {
  const absolute: string[] = [];
  for (const entryPath of entryPaths) {
    if (!entryPath || entryPath === '.') continue;
    absolute.push(isAbsolute(entryPath) ? entryPath : join(rootDir, entryPath));
  }
  return absolute;
}

export async function getWorkerSvnStatus(
  path: string,
  options: WorkerSvnStatusOptions = {}
): Promise<SvnStatusResult> {
  if (
    !options.fresh &&
    !options.showUpdates &&
    !options.trustSslFailures &&
    !options.trustedSslFailures &&
    !options.credentials
  ) {
    const { workingCopy } = await getLocalSnapshot(path, options.jobId);
    return { ...workingCopy, path };
  }

  const { svnCommand, context } = await resolveSvnExecution();
  const result = await getSharedWorkerPool().run(
    'svn:workingCopyStatus',
    {
      dirPath: path,
      svnCommand,
      context,
      showUpdates: options.showUpdates,
      trustSslFailures: options.trustSslFailures,
      trustedSslFailures: options.trustedSslFailures,
      credentials: options.credentials,
    },
    {
      id:
        options.jobId ??
        (options.fresh
          ? undefined
          : options.showUpdates
            ? `svn-status-remote:${path}`
            : `svn-status:${path}`),
      priority: 'interactive',
      joinExisting: !options.fresh,
    }
  );

  const scanPaths = toAbsoluteScanPaths(
    path,
    result.entries.map((entry) => entry.path)
  );
  const enriched = await withUnicodeWarnings(result, scanPaths);

  return options.showUpdates ? { ...enriched, remoteChecked: true } : enriched;
}

export async function getWorkerSvnStatusSummary(
  path: string,
  options?: Pick<WorkerSvnStatusOptions, 'jobId'> & {
    preparePath?: (path: string) => Promise<string>;
  }
): Promise<SvnStatusSummary> {
  const { summary } = await getLocalSnapshot(path, options?.jobId, options?.preparePath);
  return summary;
}

async function getLocalSnapshot(
  path: string,
  jobId?: string,
  preparePath?: (path: string) => Promise<string>
): Promise<DeepStatusSnapshot> {
  const controller = jobId ? new AbortController() : undefined;
  if (jobId && controller) localStatusControllers.set(jobId, controller);
  try {
    const scanPath = preparePath ? await preparePath(path) : path;
    const snapshot = await joinRecursiveStatus(scanPath, 'interactive', controller?.signal);
    controller?.signal.throwIfAborted();
    return snapshot;
  } finally {
    if (jobId && localStatusControllers.get(jobId) === controller)
      localStatusControllers.delete(jobId);
  }
}
