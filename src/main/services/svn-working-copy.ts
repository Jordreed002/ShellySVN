import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, normalize, relative, win32 } from 'path';
import { shell, type IpcMainInvokeEvent } from 'electron';

import type {
  CheckoutProgress,
  SvnInfoResult,
  SvnCleanupPreview,
  SvnOperationRevision,
  SvnStatusResult,
  UpdateOptions,
  WorkingCopyUpgradeStatus,
  SvnWorkingCopyContext,
} from '@shared/types';
import { getAuthCache } from '../auth-cache';
import { executeHooksForType, HookScript } from '../hooks/HookExecutor';
import { getStore } from '../ipc/store';
import { getSslTrustCache } from '../ssl-trust-cache';
import { parseSvnInfoXml, parseSvnChildCommitsXml, type ChildCommitInfo } from '../svn/parsers';
import { debug } from '../utils/debug';
import { parseSvnStatusEntriesXml } from '../utils/svn-xml';
import { getSvnReadError, isNotAWorkingCopyError } from '../utils/svn-errors';
import { sendToRenderer } from '../utils/safe-renderer-send';
import { requireSvnRevision } from '../utils/svn-revision';
import {
  runWithSvnTargets,
  svnStatusTargetBatches,
  validateSvnTargets,
  withSvnTargets,
} from '../utils/svn-targets';
import {
  buildSvnDiskFullRecoveryHint,
  DEFAULT_STREAMED_SVN_OUTPUT_CAP_BYTES,
  extractSvnDiskFullDetails,
  runSvn,
  runSvnText,
  type SvnDiskFullErrorDetails,
} from './svn-executor';
import { runSerializedWorkingCopyMutation } from './svn-mutation-queue';
import { getWorkerSvnStatus, type WorkerSvnStatusOptions } from './svn-status-worker';

const activeUpdates = new Map<string, AbortController>();

async function getHooksForWorkingCopy(workingCopyPath: string): Promise<HookScript[]> {
  try {
    const store = await getStore();
    const stored = await store.get<Record<string, HookScript[]>>('shellysvn:hook-scripts');
    if (stored && stored[workingCopyPath]) {
      return stored[workingCopyPath];
    }
  } catch (error) {
    debug.error('[SVN] Failed to get hooks (continuing without hooks):', error);
  }
  return [];
}

function parseUpdatedRevision(output: string): number | null {
  const match = output.match(/(?:Updated to|At) revision (\d+)\./);
  return match ? parseInt(match[1], 10) : null;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error || '');
}

function isWorkingCopyUpgradeRequired(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return (
    message.includes('e155036') ||
    message.includes('working copy format is too old') ||
    message.includes('working copy is too old') ||
    message.includes('needs to be upgraded')
  );
}

function buildUpdateArgs(
  path: string,
  depth?: 'empty' | 'files' | 'immediates' | 'infinity',
  options?: UpdateOptions
): string[] {
  const args = ['update'];
  const revision = options?.revision?.trim();
  if (revision && revision.toUpperCase() !== 'HEAD') {
    args.push('-r', requireSvnRevision(revision, 'update revision'));
  }
  if (depth) args.push('--depth', depth);
  if (options?.ignoreExternals) args.push('--ignore-externals');
  if (options?.force) args.push('--force');
  return withSvnTargets(args, [path]);
}

function parseSvnProgressLine(line: string): { action: string | null; path: string | null } {
  const match = line.match(/^([AUCDGER ])\s+(.+)$/);
  if (!match) return { action: null, path: null };
  return { action: match[1].trim() || ' ', path: match[2].trim() };
}

function isWindowsAbsolutePath(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path);
}

function getWorkingCopyRelativePath(workingCopyRoot: string, localPath: string): string {
  if (isWindowsAbsolutePath(workingCopyRoot) && isWindowsAbsolutePath(localPath)) {
    const relativePath = win32.relative(
      win32.normalize(workingCopyRoot),
      win32.normalize(localPath)
    );
    if (!relativePath) return '.';
    if (
      relativePath === '..' ||
      relativePath.startsWith(`..\\`) ||
      win32.isAbsolute(relativePath)
    ) {
      throw new Error('Update target is outside the working copy');
    }
    return relativePath;
  }

  const relativePath = relative(workingCopyRoot, localPath);
  if (!relativePath) return '.';
  if (
    relativePath === '..' ||
    relativePath.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error('Update target is outside the working copy');
  }
  return relativePath;
}

async function canonicalizeLocalPath(path: string): Promise<string> {
  const normalizedPath = isWindowsAbsolutePath(path) ? win32.normalize(path) : normalize(path);
  try {
    return normalize(await realpath(normalizedPath));
  } catch {
    return normalizedPath;
  }
}

function appendLocalSegmentsToSvnUrl(baseUrl: string, relativePath: string): string {
  if (relativePath === '.') return baseUrl.replace(/\/+$/, '');
  const encodedPath = relativePath
    .split(/[/\\]+/)
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${baseUrl.replace(/\/+$/, '')}/${encodedPath}`;
}

async function getCachedTrustedSslFailuresForUrl(url: string): Promise<string | undefined> {
  if (!/^https:\/\//i.test(url)) return undefined;

  const cache = getSslTrustCache();
  await cache.ready();
  return cache.findForUrl(url)?.failures;
}

/** Validate the exact local update target and use its repository URL for both lookups. */
async function getUpdateNetworkOptions(path: string, signal?: AbortSignal) {
  const xml = await runSvnText(withSvnTargets(['info', '--xml'], [path]), { cwd: path, signal });
  const { url } = parseSvnInfoXml(xml);
  const [trust, auth] = url
    ? await Promise.allSettled([
        getCachedTrustedSslFailuresForUrl(url),
        Promise.resolve().then(() => getAuthCache().findForUrl(url)),
      ])
    : [];
  if (trust?.status === 'rejected') {
    debug.warn('[SSL] Failed to resolve cached trust for working copy:', trust.reason);
  }
  if (auth?.status === 'rejected') {
    debug.warn('[SVN] Failed to resolve cached credentials for working copy:', auth.reason);
  }
  const trustedSslFailures = trust?.status === 'fulfilled' ? trust.value : undefined;
  const match = auth?.status === 'fulfilled' ? auth.value : undefined;
  return {
    trustSslFailures: trustedSslFailures !== undefined,
    trustedSslFailures,
    credentials: match ? { username: match.username, password: match.password } : undefined,
  };
}

/** Cached credentials for a working copy's repository URL, if any. */
async function getCachedCredentialsForWorkingCopy(
  path: string
): Promise<{ username: string; password: string } | undefined> {
  try {
    const context = await getWorkingCopyContext(path);
    if (!context?.url) return undefined;
    const match = getAuthCache().findForUrl(context.url);
    return match ? { username: match.username, password: match.password } : undefined;
  } catch (error) {
    debug.warn('[SVN] Failed to resolve cached credentials for working copy:', error);
    return undefined;
  }
}

export async function getWorkingCopyContext(
  localPath: string,
  signal?: AbortSignal
): Promise<SvnWorkingCopyContext | null> {
  const requestedPath = await canonicalizeLocalPath(localPath);
  let currentPath = requestedPath;

  for (let attempts = 0; attempts < 50; attempts++) {
    signal?.throwIfAborted();
    try {
      const info = parseSvnInfoXml(
        await runSvnText(withSvnTargets(['info', '--xml'], [currentPath]), signal && { signal })
      );

      if (info.workingCopyRoot && info.repositoryRoot && info.url) {
        const [nearestVersionedPath, workingCopyRoot] = await Promise.all([
          canonicalizeLocalPath(currentPath),
          canonicalizeLocalPath(info.workingCopyRoot),
        ]);
        signal?.throwIfAborted();
        // Both checks are intentionally segment-aware. The first prevents an
        // ancestor probe from accepting a sibling prefix; the second catches a
        // symlink that escapes the administrative working-copy root.
        getWorkingCopyRelativePath(nearestVersionedPath, requestedPath);
        getWorkingCopyRelativePath(workingCopyRoot, nearestVersionedPath);
        const relativePath = getWorkingCopyRelativePath(nearestVersionedPath, requestedPath);
        return {
          workingCopyRoot,
          repositoryRoot: info.repositoryRoot.replace(/\/+$/, ''),
          repositoryUuid: info.repositoryUuid,
          url: appendLocalSegmentsToSvnUrl(info.url, relativePath),
          localPath: requestedPath,
          nearestVersionedPath,
          nearestVersionedUrl: info.url.replace(/\/+$/, ''),
          derived: relativePath !== '.',
        };
      }
    } catch {
      signal?.throwIfAborted();
      // Unversioned and sparse paths are expected here. Continue to the nearest
      // parent for which SVN can provide its actual (possibly switched) URL.
    }

    const parent = isWindowsAbsolutePath(currentPath)
      ? win32.dirname(currentPath)
      : dirname(currentPath);
    if (parent === currentPath) break;
    currentPath = parent;
  }

  return null;
}

async function readLocalStatus(
  path: string,
  options?: WorkerSvnStatusOptions
): Promise<SvnStatusResult> {
  try {
    return await (options ? getWorkerSvnStatus(path, options) : getWorkerSvnStatus(path));
  } catch (error) {
    debug.error('[SVN] Status error:', error);
    return {
      path,
      entries: [],
      revision: 0,
      ...getSvnReadError(error, { command: 'status', target: path }),
    };
  }
}

export function getStatus(path: string, workerJobId?: string): Promise<SvnStatusResult> {
  return readLocalStatus(path, workerJobId ? { jobId: workerJobId } : undefined);
}

export async function getRemoteStatus(
  path: string,
  workerJobId?: string
): Promise<SvnStatusResult> {
  try {
    const context = await getWorkingCopyContext(path);
    const repoUrl = context?.url;
    const authCache = getAuthCache();
    await authCache.ready();
    const credentialMatch = repoUrl ? authCache.findForUrl(repoUrl) : null;
    const trustedSslFailures = repoUrl
      ? await getCachedTrustedSslFailuresForUrl(repoUrl)
      : undefined;
    const options = {
      showUpdates: true,
      trustSslFailures: trustedSslFailures !== undefined,
      trustedSslFailures,
      credentials: credentialMatch
        ? { username: credentialMatch.username, password: credentialMatch.password }
        : undefined,
      ...(workerJobId ? { jobId: workerJobId } : {}),
    };
    return await getWorkerSvnStatus(path, options);
  } catch (error) {
    debug.error('[SVN] Remote status error:', error);
    return {
      path,
      entries: [],
      revision: 0,
      remoteChecked: true,
      ...getSvnReadError(error, { command: 'status --show-updates', target: path }),
    };
  }
}

/**
 * Turn a failed `svn info` into an upgrade verdict. Exported so callers that
 * already ran (and lost to) `svn info` can classify their own error instead of
 * paying for a second identical process.
 */
export function classifyWorkingCopyUpgradeError(
  path: string,
  error: unknown
): WorkingCopyUpgradeStatus {
  if (isWorkingCopyUpgradeRequired(error)) {
    return {
      path,
      required: true,
      reason:
        'This working copy was created by an older SVN client and must be upgraded before normal operations can continue.',
    };
  }

  // A path outside any checkout cannot need an upgrade, and saying so is not a
  // failure to report — the Explorer asks this of every folder it opens.
  if (isNotAWorkingCopyError(error)) {
    debug.log('[SVN] Upgrade status: not a working copy:', path);
    return { path, required: false };
  }

  debug.error('[SVN] Working copy upgrade status check failed:', error);
  return { path, required: false, error: getErrorMessage(error) };
}

export async function getWorkingCopyUpgradeStatus(path: string): Promise<WorkingCopyUpgradeStatus> {
  try {
    await runSvnText(withSvnTargets(['info', '--xml'], [path]));
    return { path, required: false };
  } catch (error) {
    return classifyWorkingCopyUpgradeError(path, error);
  }
}

export async function upgradeWorkingCopy(
  path: string
): Promise<{ success: boolean; output?: string; error?: string }> {
  try {
    const output = await runSvnText(['upgrade', path]);
    return { success: true, output };
  } catch (error) {
    const message = getErrorMessage(error);
    debug.error('[SVN] Working copy upgrade failed:', error);
    return { success: false, error: message };
  }
}

export async function getInfo(path: string, signal?: AbortSignal): Promise<SvnInfoResult> {
  try {
    const xml = await runSvnText(withSvnTargets(['info', '--xml'], [path]), signal && { signal });
    return parseSvnInfoXml(xml);
  } catch (error) {
    // Callers use `getInfo` to ask "is this versioned?", so an unversioned path
    // is an answer, not an error. Only real failures reach the error log.
    if (isNotAWorkingCopyError(error)) {
      debug.log('[SVN] Info: not a working copy:', path);
    } else {
      debug.error('[SVN] Info error:', error);
    }
    throw error;
  }
}

export async function getInfoUrl(url: string): Promise<SvnInfoResult> {
  try {
    const xml = await runSvnText(withSvnTargets(['info', '--xml', '--non-interactive'], [url]));
    return parseSvnInfoXml(xml);
  } catch (error) {
    debug.error('[SVN] Info URL error:', error);
    throw error;
  }
}

export async function update(
  path: string,
  depth?: 'empty' | 'files' | 'immediates' | 'infinity',
  options?: UpdateOptions
): Promise<{ success: boolean; revision: SvnOperationRevision; error?: string }> {
  return runSerializedWorkingCopyMutation(path, async () =>
    updateUnserialized(path, depth, options)
  );
}

async function updateUnserialized(
  path: string,
  depth?: 'empty' | 'files' | 'immediates' | 'infinity',
  options?: UpdateOptions
): Promise<{ success: boolean; revision: SvnOperationRevision; error?: string }> {
  let networkOptions: Awaited<ReturnType<typeof getUpdateNetworkOptions>>;
  try {
    networkOptions = await getUpdateNetworkOptions(path);
  } catch (error) {
    const errorMsg = (error as Error).message || '';
    debug.error('[SVN] Working copy validation failed for update:', path, errorMsg);
    return {
      success: false,
      revision: null,
      error:
        'Not a valid working copy. The selected path is not under SVN version control. ' +
        'Make sure you have checked out the repository and the .svn directory exists.',
    };
  }

  const hooks = await getHooksForWorkingCopy(path);
  const preResult = await executeHooksForType(hooks, 'pre-update', {
    workingCopyPath: path,
  });
  if (!preResult.allSucceeded) {
    return { success: false, revision: null, error: preResult.error || 'Pre-update hook blocked' };
  }

  try {
    const output = await runSvnText(buildUpdateArgs(path, depth, options), networkOptions);
    const result = {
      success: true,
      revision: parseUpdatedRevision(output),
    };

    executeHooksForType(hooks, 'post-update', {
      workingCopyPath: path,
      revision: result.revision,
    }).catch((err) => debug.error('[SVN] Post-update hook error:', err));

    return result;
  } catch (error) {
    const errorMsg = (error as Error).message || '';
    debug.error('[SVN] Update failed:', path, errorMsg);

    if (errorMsg.includes('E155007')) {
      return {
        success: false,
        revision: null,
        error: 'Not a working copy. The selected path is not under SVN version control.',
      };
    }
    if (errorMsg.includes('E155004')) {
      return {
        success: false,
        revision: null,
        error:
          'Working copy is locked. Try running "Cleanup" from the toolbar to resolve this issue.',
      };
    }
    if (errorMsg.includes('E155036')) {
      return {
        success: false,
        revision: null,
        error:
          'Working copy format is too old. Use the working copy upgrade prompt in ShellySVN before updating.',
      };
    }
    if (
      errorMsg.includes('E215004') ||
      errorMsg.includes('E170013') ||
      /authentication failed|no more credentials/i.test(errorMsg)
    ) {
      return {
        success: false,
        revision: null,
        error:
          'Authentication failed connecting to the repository. Check your credentials in Settings → Authentication and try again.',
      };
    }

    return { success: false, revision: null, error: `SVN update failed: ${errorMsg}` };
  }
}

export async function updateWithProgress(
  event: IpcMainInvokeEvent,
  updateId: string,
  path: string,
  depth?: 'empty' | 'files' | 'immediates' | 'infinity',
  options?: UpdateOptions
): Promise<{
  success: boolean;
  revision: SvnOperationRevision;
  error?: string;
  output?: string;
  diskFull?: SvnDiskFullErrorDetails;
}> {
  const controller = new AbortController();
  activeUpdates.set(updateId, controller);
  try {
    return await runSerializedWorkingCopyMutation(path, async () =>
      updateWithProgressUnserialized(event, updateId, path, controller, depth, options)
    );
  } finally {
    if (activeUpdates.get(updateId) === controller) activeUpdates.delete(updateId);
  }
}

async function updateWithProgressUnserialized(
  event: IpcMainInvokeEvent,
  updateId: string,
  path: string,
  controller: AbortController,
  depth?: 'empty' | 'files' | 'immediates' | 'infinity',
  options?: UpdateOptions
): Promise<{
  success: boolean;
  revision: SvnOperationRevision;
  error?: string;
  output?: string;
  diskFull?: SvnDiskFullErrorDetails;
}> {
  let filesProcessed = 0;
  let currentFile = '';
  let lastProgressTime = 0;
  let streamedRevision: number | null = null;
  let revisionBuffer = '';
  let lineBuffer = '';
  const processedPaths = new Set<string>();
  const progressThrottleMs = 250;

  const sendProgress = (progress: CheckoutProgress) => {
    sendToRenderer(event.sender, 'svn:update:progress', { updateId, ...progress });
  };

  try {
    if (controller.signal.aborted) throw new Error('SVN update cancelled');
    const networkOptions = await getUpdateNetworkOptions(path, controller.signal);

    if (controller.signal.aborted) throw new Error('SVN update cancelled');
    const hooks = await getHooksForWorkingCopy(path);
    const preResult = await executeHooksForType(hooks, 'pre-update', {
      workingCopyPath: path,
    });
    if (!preResult.allSucceeded) {
      const error = preResult.error || 'Pre-update hook blocked';
      sendProgress({ status: 'error', filesProcessed, error });
      return { success: false, revision: null, error };
    }
    if (controller.signal.aborted) throw new Error('SVN update cancelled');

    const result = await runSvn(buildUpdateArgs(path, depth, options), {
      ...networkOptions,
      signal: controller.signal,
      maxStdoutBytes: DEFAULT_STREAMED_SVN_OUTPUT_CAP_BYTES,
      maxStderrBytes: DEFAULT_STREAMED_SVN_OUTPUT_CAP_BYTES,
      onStdout: (chunk) => {
        revisionBuffer = (revisionBuffer + chunk).slice(-2000);
        streamedRevision = parseUpdatedRevision(revisionBuffer) ?? streamedRevision;

        lineBuffer += chunk;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? '';
        for (const line of lines) {
          const parsed = parseSvnProgressLine(line);
          if (!parsed.path || processedPaths.has(parsed.path)) continue;

          processedPaths.add(parsed.path);
          filesProcessed++;
          currentFile = parsed.path;
          const now = Date.now();
          if (now - lastProgressTime >= progressThrottleMs) {
            lastProgressTime = now;
            sendProgress({
              status: 'running',
              currentFile,
              filesProcessed,
            });
          }
        }
      },
    });

    const revision = streamedRevision ?? parseUpdatedRevision(result.stdout);
    sendProgress({
      status: 'completed',
      currentFile,
      filesProcessed,
      revision,
    });

    executeHooksForType(hooks, 'post-update', {
      workingCopyPath: path,
      revision,
    }).catch((error) => debug.error('[SVN] Post-update hook error:', error));

    return { success: true, revision, output: result.stdout };
  } catch (error) {
    const message = getErrorMessage(error);
    const cancelled = message.toLowerCase().includes('cancelled');
    // Disk-full parity with checkout (item #30): the typed details carry the
    // actionable recovery hint instead of a raw stderr dump.
    const diskFull = extractSvnDiskFullDetails(error);
    const failure = diskFull
      ? {
          ...diskFull,
          operationKind: 'update' as const,
          targetPath: path,
          recoveryHint: buildSvnDiskFullRecoveryHint('update', path),
        }
      : undefined;
    const failureMessage = failure ? failure.recoveryHint : message;
    sendProgress({
      status: cancelled ? 'cancelled' : 'error',
      currentFile,
      filesProcessed,
      error: failureMessage,
    });
    return {
      success: false,
      revision: null,
      error: failureMessage,
      ...(failure ? { diskFull: failure } : {}),
    };
  }
}

export function cancelUpdate(updateId: string): { success: boolean; error?: string } {
  const controller = activeUpdates.get(updateId);
  if (!controller) {
    return { success: false, error: 'No active update found with that ID' };
  }

  controller.abort();
  activeUpdates.delete(updateId);
  debug.log(`[SVN] Cancelled update: ${updateId}`);
  return { success: true };
}

export function cancelAllUpdates(): number {
  const controllers = Array.from(activeUpdates.values());
  for (const controller of controllers) controller.abort();
  activeUpdates.clear();
  return controllers.length;
}

/**
 * Last-commit info (revision/author/date) for each immediate child of a
 * directory, read from the working copy (offline). Used for the Explorer's
 * last-activity column. Returns {} on failure.
 */
export async function getChildCommits(path: string): Promise<Record<string, ChildCommitInfo>> {
  try {
    const xml = await runSvnText(
      withSvnTargets(['info', '--xml', '--depth', 'immediates'], [path])
    );
    return parseSvnChildCommitsXml(xml, path);
  } catch (error) {
    if (isNotAWorkingCopyError(error)) {
      debug.log('[SVN] Child commits: not a working copy:', path);
    } else {
      debug.warn('[SVN] getChildCommits failed:', error);
    }
    return {};
  }
}

export async function updateItem(
  localPath: string
): Promise<{ success: boolean; revision: SvnOperationRevision; error?: string }> {
  return runSerializedWorkingCopyMutation(localPath, async () => updateItemUnserialized(localPath));
}

async function updateItemUnserialized(
  localPath: string
): Promise<{ success: boolean; revision: SvnOperationRevision; error?: string }> {
  try {
    const context = await getWorkingCopyContext(localPath);
    if (!context) {
      return { success: false, revision: null, error: 'Not inside a working copy' };
    }

    const trustedSslFailures = context.url
      ? await getCachedTrustedSslFailuresForUrl(context.url)
      : undefined;
    const credentials = await getCachedCredentialsForWorkingCopy(localPath);
    const hooks = await getHooksForWorkingCopy(context.workingCopyRoot);
    const preResult = await executeHooksForType(hooks, 'pre-update', {
      workingCopyPath: context.workingCopyRoot,
    });
    if (!preResult.allSucceeded) {
      return {
        success: false,
        revision: null,
        error: preResult.error || 'Pre-update hook blocked',
      };
    }
    const output = await runSvnText(['update', '--parents', '--depth', 'infinity', localPath], {
      trustSslFailures: trustedSslFailures !== undefined,
      trustedSslFailures,
      credentials,
    });

    const revision = parseUpdatedRevision(output);
    executeHooksForType(hooks, 'post-update', {
      workingCopyPath: context.workingCopyRoot,
      revision,
    }).catch((error) => debug.error('[SVN] Post-update hook error:', error));

    return {
      success: true,
      revision,
    };
  } catch (error) {
    return {
      success: false,
      revision: null,
      error: (error as Error)?.message || 'Update failed',
    };
  }
}

export async function updateToRevision(
  workingCopyRoot: string,
  repoUrl: string,
  localPath: string,
  depth: 'empty' | 'files' | 'immediates' | 'infinity' = 'infinity',
  setDepthSticky: boolean = false
): Promise<{ success: boolean; revision: SvnOperationRevision; error?: string }> {
  return runSerializedWorkingCopyMutation(workingCopyRoot, async () =>
    updateToRevisionUnserialized(workingCopyRoot, repoUrl, localPath, depth, setDepthSticky)
  );
}

async function updateToRevisionUnserialized(
  workingCopyRoot: string,
  repoUrl: string,
  localPath: string,
  depth: 'empty' | 'files' | 'immediates' | 'infinity',
  setDepthSticky: boolean
): Promise<{ success: boolean; revision: SvnOperationRevision; error?: string }> {
  try {
    const relativePath = getWorkingCopyRelativePath(workingCopyRoot, localPath);

    debug.log('[updateToRevision] workingCopyRoot:', workingCopyRoot);
    debug.log('[updateToRevision] repoUrl:', repoUrl);
    debug.log('[updateToRevision] localPath:', localPath);
    debug.log('[updateToRevision] relativePath:', relativePath);
    debug.log('[updateToRevision] depth:', depth);
    debug.log('[updateToRevision] setDepthSticky:', setDepthSticky);

    const authCache = getAuthCache();
    const credentialMatch = repoUrl ? authCache.findForUrl(repoUrl) : null;
    const trustedSslFailures = repoUrl
      ? await getCachedTrustedSslFailuresForUrl(repoUrl)
      : undefined;
    const credentials = credentialMatch
      ? { username: credentialMatch.username, password: credentialMatch.password }
      : undefined;
    if (credentials) {
      debug.log('[updateToRevision] Using cached credentials for realm:', credentialMatch?.realm);
    }

    const hooks = await getHooksForWorkingCopy(workingCopyRoot);
    const preResult = await executeHooksForType(hooks, 'pre-update', {
      workingCopyPath: workingCopyRoot,
    });
    if (!preResult.allSucceeded) {
      return {
        success: false,
        revision: null,
        error: preResult.error || 'Pre-update hook blocked',
      };
    }

    const args = ['update'];
    args.push('--parents');
    if (setDepthSticky) {
      args.push('--set-depth', depth);
    } else {
      args.push('--depth', depth);
    }

    debug.log('[updateToRevision] Running svn with args:', args);
    const output = await runSvnText(withSvnTargets(args, [relativePath]), {
      cwd: workingCopyRoot,
      trustSslFailures: trustedSslFailures !== undefined,
      trustedSslFailures,
      credentials,
    });

    const revision = parseUpdatedRevision(output);
    executeHooksForType(hooks, 'post-update', {
      workingCopyPath: workingCopyRoot,
      revision,
    }).catch((error) => debug.error('[SVN] Post-update hook error:', error));

    return {
      success: true,
      revision,
    };
  } catch (error) {
    return {
      success: false,
      revision: null,
      error: (error as Error)?.message || 'Update failed',
    };
  }
}

export async function revert(
  paths: string[],
  depth: import('@shared/types').SvnRevertDepth = 'infinity'
): Promise<{ success: boolean }> {
  validateSvnTargets(paths, 'Revert target');
  return runSerializedWorkingCopyMutation(paths[0], async () => {
    await runWithSvnTargets(['revert', '--depth', depth], paths, runSvnText);
    return { success: true };
  });
}

export async function previewRevert(
  paths: string[],
  depth: import('@shared/types').SvnRevertDepth = 'infinity'
): Promise<import('@shared/types').SvnRevertPreview> {
  validateSvnTargets(paths, 'Revert target');
  const unaffectedItems = new Set(['normal', 'none', 'unversioned', 'ignored', 'external']);
  const affectedPaths = new Set<string>();
  for (const batch of svnStatusTargetBatches(paths)) {
    const xml = await runSvnText(withSvnTargets(['status', '--xml', '--depth', depth], batch));
    for (const entry of parseSvnStatusEntriesXml(xml)) {
      if (!unaffectedItems.has(entry.item)) affectedPaths.add(entry.path);
    }
  }
  return { depth, paths: Array.from(affectedPaths).toSorted() };
}

/**
 * Unschedule an accidental `svn add` for the given paths, recursively. The files
 * stay on disk (becoming unversioned again); only the pending addition is undone.
 */
export async function unversion(paths: string[]): Promise<{ success: boolean }> {
  validateSvnTargets(paths, 'Unversion target');
  return runSerializedWorkingCopyMutation(paths[0], async () => {
    await runWithSvnTargets(['revert', '--depth', 'infinity'], paths, runSvnText);
    return { success: true };
  });
}

/** Preflight the whole selection before moving any local-only content. */
async function inspectExclusionTargets(targets: string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const target of targets) {
    const xml = await runSvnText(
      withSvnTargets(['status', '--xml', '--no-ignore', '--depth', 'infinity'], [target])
    );
    if (!xml.includes('<status') || !xml.includes('</status>')) {
      throw new Error('Could not verify working-copy status before exclusion.');
    }
    for (const entry of parseSvnStatusEntriesXml(xml, true)) {
      const unchanged = ['normal', 'none', 'external', 'unversioned', 'ignored'];
      if (
        !unchanged.includes(entry.item) ||
        (entry.props && !['normal', 'none'].includes(entry.props)) ||
        entry.treeConflicted
      ) {
        throw new Error(
          `Cannot exclude ${target}: local versioned changes exist at ${entry.path}. Commit, shelve, or revert them first.`
        );
      }
      if (entry.item === 'unversioned' || entry.item === 'ignored') found.add(entry.path);
    }
  }
  return Array.from(found).sort((a, b) => b.length - a.length);
}

async function exclusionPathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Exclude clean versioned targets, preserving anything SVN leaves on disk. */
export async function excludeFromWorkingCopy(
  paths: string | string[]
): Promise<{ success: boolean; error?: string }> {
  const targets = Array.isArray(paths) ? paths : [paths];
  if (targets.length === 0) {
    return { success: false, error: 'Nothing selected to remove from the working copy' };
  }
  validateSvnTargets(targets, 'Sparse exclude target');
  return runSerializedWorkingCopyMutation(targets[0], async () => {
    let localOnlyPaths: string[];
    try {
      localOnlyPaths = await inspectExclusionTargets(targets);
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
    for (const localOnlyPath of localOnlyPaths) {
      if (!(await exclusionPathExists(localOnlyPath))) continue;
      try {
        await shell.trashItem(localOnlyPath);
      } catch (error) {
        return {
          success: false,
          error: `Nothing was removed from the working copy: local-only files inside it could not be moved to the trash first (${
            (error as Error)?.message || 'Unknown filesystem error'
          }).`,
        };
      }
    }

    try {
      await runSvnText(withSvnTargets(['update', '--set-depth', 'exclude'], targets));
    } catch (error) {
      return {
        success: false,
        error: (error as Error)?.message || 'Failed to exclude from working copy',
      };
    }

    // A successful exit does not prove SVN removed the target. In particular,
    // it preserves versioned files edited while the update was in progress.
    // Never trash that content to make the view match the requested depth.
    for (const target of targets) {
      if (await exclusionPathExists(target)) {
        return {
          success: false,
          error: `SVN did not fully exclude ${target}. Remaining local files were preserved. Check working-copy status before retrying.`,
        };
      }
    }
    return { success: true };
  });
}

export async function add(paths: string[]): Promise<{ success: boolean }> {
  validateSvnTargets(paths, 'Add target');
  return runSerializedWorkingCopyMutation(paths[0], async () => {
    await runWithSvnTargets(['add'], paths, runSvnText);
    return { success: true };
  });
}

export async function remove(paths: string[]): Promise<{ success: boolean }> {
  validateSvnTargets(paths, 'Delete target');
  return runSerializedWorkingCopyMutation(paths[0], async () => {
    const localOnlyPaths = new Set<string>();
    const statusPathKey = (path: string) =>
      process.platform === 'win32' || isWindowsAbsolutePath(path)
        ? win32.normalize(path).toLowerCase()
        : normalize(path);

    for (const batch of svnStatusTargetBatches(paths)) {
      try {
        const status = await runSvn(
          withSvnTargets(['status', '--xml', '--no-ignore', '--depth', 'empty'], batch)
        );
        if (status.stderr.trim()) throw new Error(status.stderr.trim());
        if (status.stdoutTruncated || !status.stdout.trimEnd().endsWith('</status>')) {
          throw new Error('SVN returned incomplete status output.');
        }
        for (const entry of parseSvnStatusEntriesXml(status.stdout, true)) {
          if (entry.item === 'unversioned' || entry.item === 'ignored') {
            localOnlyPaths.add(statusPathKey(entry.path));
          }
        }
      } catch (error) {
        throw new Error(`Cannot safely delete the selection: ${getErrorMessage(error)}`);
      }
    }

    const svnPaths: string[] = [];
    for (const path of paths) {
      if (localOnlyPaths.has(statusPathKey(path))) {
        await shell.trashItem(path);
      } else {
        svnPaths.push(path);
      }
    }

    if (svnPaths.length > 0) {
      await runWithSvnTargets(['delete', '--force'], svnPaths, runSvnText);
    }

    return { success: true };
  });
}

export async function cleanup(
  path: string,
  options: import('@shared/types').SvnCleanupOptions = {}
): Promise<{ success: boolean }> {
  validateSvnTargets([path], 'Cleanup target');
  return runSerializedWorkingCopyMutation(path, async () => {
    const args = ['cleanup'];
    if (options.removeUnversioned) args.push('--remove-unversioned');
    if (options.removeIgnored) args.push('--remove-ignored');
    if (options.vacuumPristines) args.push('--vacuum-pristines');
    if (options.includeExternals) args.push('--include-externals');
    await runSvnText(withSvnTargets(args, [path]));
    return { success: true };
  });
}

export async function previewCleanup(path: string): Promise<SvnCleanupPreview> {
  validateSvnTargets([path], 'Cleanup target');
  const xml = await runSvnText(
    withSvnTargets(['status', '--xml', '--no-ignore', '--depth', 'infinity'], [path])
  );
  const preview: SvnCleanupPreview = { unversioned: [], ignored: [] };
  for (const entry of parseSvnStatusEntriesXml(xml)) {
    if (entry.item === 'unversioned') preview.unversioned.push(entry.path);
    if (entry.item === 'ignored') preview.ignored.push(entry.path);
  }
  preview.unversioned.sort();
  preview.ignored.sort();
  return preview;
}

export async function move(
  src: string,
  dst: string
): Promise<{ success: boolean; output?: string }> {
  validateSvnTargets([src, dst], 'Move target');
  return runSerializedWorkingCopyMutation(src, async () => {
    const output = await runSvnText(withSvnTargets(['move'], [src, dst]));
    return { success: true, output };
  });
}

export async function copy(
  src: string,
  dst: string
): Promise<{ success: boolean; output?: string }> {
  validateSvnTargets([src, dst], 'Copy target');
  return runSerializedWorkingCopyMutation(src, async () => {
    const output = await runSvnText(withSvnTargets(['copy'], [src, dst]));
    return { success: true, output };
  });
}
