import type { IpcRenderer } from 'electron';
import type {
  CancellableRequestOptions,
  CheckoutOptions,
  CheckoutProgress,
  ElectronAPI,
  SvnBlameResult,
  SvnChangelistResult,
  SvnExternalsResult,
  SvnListResult,
  SvnLockInfoResult,
  SvnLockListResult,
  SvnLockResult,
  SvnMutationNotification,
  SvnMutationFailureNotification,
  SvnMutationResult,
  SvnOperationProgress,
  SvnPatchResult,
  SvnShelveListResult,
  SvnUnlockResult,
  SvnWorkingCopyRepairProgress,
  SvnWorkingCopyRepairResult,
} from '@shared/types';
import { createOperationId, type InvokeIpc } from './ipc';

const activeCheckoutIds = new Set<string>();
const activeUpdateIds = new Set<string>();
const activeOperationIds = new Set<string>();

function latestId(ids: Set<string>): string | undefined {
  return Array.from(ids).at(-1);
}

function invokeCancellableWorkerJob<T>(
  invokeIpc: InvokeIpc,
  operationPrefix: string,
  options: CancellableRequestOptions | undefined,
  invoke: (workerJobId?: string) => Promise<T>
): Promise<T> {
  const signal = options?.signal;
  const nativeSignal =
    !options?.subscribeAbort && typeof signal?.addEventListener === 'function' ? signal : undefined;
  if (!options?.subscribeAbort && !nativeSignal) return invoke();
  const workerJobId = createOperationId(operationPrefix);
  let started = false;
  let aborted = nativeSignal?.aborted === true;
  const abortHandler = () => {
    aborted = true;
    if (started) void invokeIpc('svn:cancelWorkerJob', workerJobId).catch(() => undefined);
  };
  const unsubscribe = options?.subscribeAbort?.(abortHandler);
  nativeSignal?.addEventListener('abort', abortHandler, { once: true });
  const cleanup = () => {
    unsubscribe?.();
    nativeSignal?.removeEventListener('abort', abortHandler);
  };
  if (aborted) {
    cleanup();
    return Promise.reject(new Error('Operation cancelled'));
  }
  started = true;
  return invoke(workerJobId).finally(cleanup);
}

function invokeWithOperationProgress<T>(
  ipcRenderer: IpcRenderer,
  operationPrefix: string,
  onProgress: (progress: SvnOperationProgress) => void,
  invoke: (operationId: string) => Promise<T>
): Promise<T> {
  const operationId = createOperationId(operationPrefix);
  activeOperationIds.add(operationId);

  const handler = (_: unknown, progress: unknown) => {
    const operationProgress = progress as SvnOperationProgress;
    if (operationProgress.operationId === operationId) {
      onProgress({ ...operationProgress, operationId });
    }
  };

  ipcRenderer.on('svn:operation:progress', handler);

  return invoke(operationId).then(
    (result) => {
      ipcRenderer.removeListener('svn:operation:progress', handler);
      activeOperationIds.delete(operationId);
      return result;
    },
    (error) => {
      ipcRenderer.removeListener('svn:operation:progress', handler);
      activeOperationIds.delete(operationId);
      throw error;
    }
  );
}

export function createSvnApi(ipcRenderer: IpcRenderer, invokeIpc: InvokeIpc): ElectronAPI['svn'] {
  return {
    capabilities: () => invokeIpc('svn:capabilities'),
    onMutation: (callback) => {
      const handler = (_: unknown, notification: unknown) =>
        callback(notification as SvnMutationNotification);
      ipcRenderer.on('svn:mutation', handler);
      return () => ipcRenderer.removeListener('svn:mutation', handler);
    },
    onMutationFailed: (callback) => {
      const handler = (_: unknown, notification: unknown) =>
        callback(notification as SvnMutationFailureNotification);
      ipcRenderer.on('svn:mutationFailed', handler);
      return () => ipcRenderer.removeListener('svn:mutationFailed', handler);
    },
    getActiveWorkingCopyMutations: () => invokeIpc('svn:getActiveWorkingCopyMutations'),
    onWorkingCopyMutationStateChanged: (callback) => {
      const handler = (_: unknown, paths: unknown) => callback(paths as string[]);
      ipcRenderer.on('svn:workingCopyMutationStateChanged', handler);
      return () => ipcRenderer.removeListener('svn:workingCopyMutationStateChanged', handler);
    },
    nativeAuth: {
      list: (patterns?) => invokeIpc('svn:nativeAuth:list', patterns),
      remove: (patterns) => invokeIpc('svn:nativeAuth:remove', patterns),
    },
    verifyCredentials: (url, username, password) =>
      invokeIpc('svn:verifyCredentials', url, username, password),
    cat: (target, revision?, options?) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-cat', options, (workerJobId) =>
        invokeIpc('svn:cat', target, revision, workerJobId)
      ),
    status: (path, options?) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-status', options, (workerJobId) =>
        invokeIpc('svn:status', path, workerJobId)
      ),
    statusSummary: (path, options?) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-status-summary', options, (workerJobId) =>
        invokeIpc('svn:statusSummary', path, workerJobId)
      ),
    statusRemote: (path, options?) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-status-remote', options, (workerJobId) =>
        invokeIpc('svn:statusRemote', path, workerJobId)
      ),
    workingCopyUpgradeStatus: (path) => invokeIpc('svn:workingCopyUpgradeStatus', path),
    upgradeWorkingCopy: (path) => invokeIpc('svn:upgradeWorkingCopy', path),
    log: (path, limit?, startRev?, endRev?, useMergeHistory?, options?) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-log', options, (workerJobId) => {
        const { signal: _signal, subscribeAbort: _subscribeAbort, ...serializableOptions } =
          options ?? {};
        return invokeIpc(
          'svn:log',
          path,
          limit,
          startRev,
          endRev,
          useMergeHistory,
          workerJobId,
          serializableOptions
        );
      }),
    mergeInfo: (source, target, kind) => invokeIpc('svn:mergeInfo', source, target, kind),
    mergeReadiness: (sourceUrl, targetPath) =>
      invokeIpc('svn:mergeReadiness', sourceUrl, targetPath),
    revisionImpact: (target, limit?, revision?) =>
      invokeIpc('svn:revisionImpact', target, limit, revision),
    compareBranches: (leftUrl, rightUrl) => invokeIpc('svn:compareBranches', leftUrl, rightUrl),
    info: (path) => invokeIpc('svn:info', path),
    infoUrl: (url) => invokeIpc('svn:infoUrl', url),
    getWorkingCopyContext: (path) => invokeIpc('svn:getWorkingCopyContext', path),
    diff: (path, revision?, options?) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-diff', options, (workerJobId) =>
        invokeIpc('svn:diff', path, revision, workerJobId)
      ),
    diffUrls: (leftUrl, rightUrl, options?) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-diff-urls', options, (workerJobId) =>
        invokeIpc('svn:diffUrls', leftUrl, rightUrl, workerJobId)
      ),
    diffStreaming: (path, revision?, options?) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-diff-streaming', options, (workerJobId) =>
        invokeIpc('svn:diffStreaming', path, revision, workerJobId)
      ),
    update: (path, depth?, options?) => invokeIpc('svn:update', path, depth, options),
    updateWithProgress: (path, onProgress, depth?, options?) => {
      const updateId = createOperationId('update');
      activeUpdateIds.add(updateId);

      const handler = (_: unknown, progress: unknown) => {
        const updateProgress = progress as CheckoutProgress & { updateId?: string };
        if (!updateProgress.updateId || updateProgress.updateId === updateId) {
          onProgress({ ...updateProgress, operationId: updateId });
        }
      };

      ipcRenderer.on('svn:update:progress', handler);

      const promise = invokeIpc('svn:updateWithProgress', updateId, path, depth, options);

      const operation = promise.then(
        (result) => {
          ipcRenderer.removeListener('svn:update:progress', handler);
          activeUpdateIds.delete(updateId);
          return result;
        },
        (error) => {
          ipcRenderer.removeListener('svn:update:progress', handler);
          activeUpdateIds.delete(updateId);
          throw error;
        }
      );
      return Object.assign(operation, { operationId: updateId });
    },
    cancelUpdate: (operationId?) => {
      const updateId = operationId ?? latestId(activeUpdateIds);
      if (!updateId) {
        return Promise.resolve({ success: false, error: 'No active update' });
      }
      return invokeIpc('svn:cancelUpdate', updateId);
    },
    updateItem: (path) => invokeIpc('svn:updateItem', path),
    updateToRevision: (workingCopyRoot, url, localPath, depth?, setDepthSticky?) =>
      invokeIpc('svn:updateToRevision', workingCopyRoot, url, localPath, depth, setDepthSticky),
    commit: (paths, message, unversionedPaths) =>
      unversionedPaths === undefined
        ? invokeIpc('svn:commit', paths, message)
        : invokeIpc('svn:commit', paths, message, unversionedPaths),
    commitWithProgress: (paths, message, onProgress, unversionedPaths) =>
      invokeWithOperationProgress(ipcRenderer, 'commit', onProgress, (operationId) =>
        unversionedPaths === undefined
          ? invokeIpc('svn:commitWithProgress', operationId, paths, message)
          : invokeIpc('svn:commitWithProgress', operationId, paths, message, unversionedPaths)
      ),
    cancelOperation: (operationId?) => {
      const activeOperationId = operationId ?? latestId(activeOperationIds);
      if (!activeOperationId) {
        return Promise.resolve({ success: false, error: 'No active SVN operation' });
      }
      return invokeIpc('svn:cancelOperation', activeOperationId);
    },
    revert: (paths, depth?) => invokeIpc('svn:revert', paths, depth),
    revertPreview: (paths, depth?) => invokeIpc('svn:revertPreview', paths, depth),
    unversion: (paths) => invokeIpc('svn:unversion', paths),
    exclude: (paths) => invokeIpc('svn:exclude', paths),
    childCommits: (path) => invokeIpc('svn:childCommits', path),
    add: (paths) => invokeIpc('svn:add', paths),
    delete: (paths) => invokeIpc('svn:delete', paths),
    cleanup: (path, options?) => invokeIpc('svn:cleanup', path, options),
    cleanupPreview: (path) => invokeIpc('svn:cleanupPreview', path),
    repairWorkingCopy: (plan, onProgress?) => {
      if (!onProgress) {
        return invokeIpc('svn:repairWorkingCopy', plan) as Promise<SvnWorkingCopyRepairResult>;
      }
      const handler = (_: unknown, progress: unknown) =>
        onProgress(progress as SvnWorkingCopyRepairProgress);
      ipcRenderer.on('svn:repairProgress', handler);
      return (
        invokeIpc('svn:repairWorkingCopy', plan) as Promise<SvnWorkingCopyRepairResult>
      ).finally(() => ipcRenderer.removeListener('svn:repairProgress', handler));
    },
    lock: (path, message?) => invokeIpc('svn:lock', path, message),
    unlock: (path, force?) => invokeIpc('svn:unlock', path, force),
    lockInfo: (path) => invokeIpc('svn:lockInfo', path) as Promise<SvnLockInfoResult>,
    lockForce: (path, message?) =>
      invokeIpc('svn:lockForce', path, message) as Promise<SvnLockResult>,
    unlockForce: (path) => invokeIpc('svn:unlockForce', path) as Promise<SvnUnlockResult>,
    lockList: (path) => invokeIpc('svn:lockList', path) as Promise<SvnLockListResult>,
    lockRecord: (path) => invokeIpc('svn:lockRecord', path),
    stealLock: (path, comment?, confirmation?) =>
      invokeIpc('svn:stealLock', path, comment, confirmation),
    breakLock: (path, confirmation?) => invokeIpc('svn:breakLock', path, confirmation),
    setLockComment: (path, comment, confirmation?) =>
      invokeIpc('svn:setLockComment', path, comment, confirmation),
    checkout: (url, path, revision?, depth?, options?) =>
      invokeIpc('svn:checkout', url, path, revision, depth, options),
    checkoutWithProgress: (
      url: string,
      path: string,
      onProgress: (progress: CheckoutProgress) => void,
      revision?: string,
      depth?: 'empty' | 'files' | 'immediates' | 'infinity',
      options?: CheckoutOptions
    ) => {
      const checkoutId = createOperationId('checkout');
      activeCheckoutIds.add(checkoutId);

      const handler = (_: unknown, progress: unknown) => {
        const checkoutProgress = progress as CheckoutProgress & { checkoutId?: string };
        if (!checkoutProgress.checkoutId || checkoutProgress.checkoutId === checkoutId) {
          onProgress({ ...checkoutProgress, operationId: checkoutId });
        }
      };

      ipcRenderer.on('svn:checkout:progress', handler);

      const promise = invokeIpc(
        'svn:checkoutWithProgress',
        checkoutId,
        url,
        path,
        revision,
        depth,
        options
      );

      return promise.then(
        (result) => {
          ipcRenderer.removeListener('svn:checkout:progress', handler);
          activeCheckoutIds.delete(checkoutId);
          return result;
        },
        (error) => {
          ipcRenderer.removeListener('svn:checkout:progress', handler);
          activeCheckoutIds.delete(checkoutId);
          throw error;
        }
      );
    },
    cancelCheckout: (operationId?) => {
      const checkoutId = operationId ?? latestId(activeCheckoutIds);
      if (!checkoutId) {
        return Promise.resolve({ success: false, error: 'No active checkout' });
      }
      return invokeIpc('svn:cancelCheckout', checkoutId);
    },
    export: (url, path, revision?, options?) =>
      invokeIpc('svn:export', url, path, revision, options),
    exportWithProgress: (url, path, onProgress, revision?, options?) =>
      invokeWithOperationProgress(ipcRenderer, 'export', onProgress, (operationId) =>
        invokeIpc('svn:exportWithProgress', operationId, url, path, revision, options)
      ),
    import: (path, url, message, options?) =>
      invokeIpc('svn:import', path, url, message, options),
    importWithProgress: (path, url, message, onProgress, options?) =>
      invokeWithOperationProgress(ipcRenderer, 'import', onProgress, (operationId) =>
        invokeIpc('svn:importWithProgress', operationId, path, url, message, options)
      ),
    resolve: (path, resolution, depth?) =>
      depth
        ? invokeIpc('svn:resolve', path, resolution, depth)
        : invokeIpc('svn:resolve', path, resolution),
    switch: (path, url, revision?) => invokeIpc('svn:switch', path, url, revision),
    validateSwitchOrRelocate: (input) => invokeIpc('svn:validateSwitchOrRelocate', input),
    copy: (src, dst, message, authSessionId?) =>
      authSessionId
        ? invokeIpc('svn:copy', src, dst, message, authSessionId)
        : invokeIpc('svn:copy', src, dst, message),
    remoteCreateFolder: (parentUrl, folderName, message, authSessionId?) =>
      invokeIpc('svn:remoteCreateFolder', parentUrl, folderName, message, authSessionId),
    remoteDelete: (url, message, authSessionId?) =>
      invokeIpc('svn:remoteDelete', url, message, authSessionId),
    remoteMove: (srcUrl, dstUrl, message, authSessionId?) =>
      invokeIpc('svn:remoteMove', srcUrl, dstUrl, message, authSessionId),
    merge: (source, target, revisions?, ranges?, options?) =>
      invokeIpc('svn:merge', source, target, revisions, ranges, options),
    mergeWithProgress: (source, target, onProgress, revisions?, ranges?, options?) =>
      invokeWithOperationProgress(ipcRenderer, 'merge', onProgress, (operationId) =>
        invokeIpc('svn:mergeWithProgress', operationId, source, target, revisions, ranges, options)
      ),
    relocate: (from, to, path) => invokeIpc('svn:relocate', from, to, path),
    changelist: {
      add: (paths, changelist) => invokeIpc('svn:changelist:add', paths, changelist),
      remove: (paths) => invokeIpc('svn:changelist:remove', paths),
      list: (path) => invokeIpc('svn:changelist:list', path) as Promise<SvnChangelistResult>,
      delete: (name, path) => invokeIpc('svn:changelist:delete', name, path),
    },
    move: (src, dst) => invokeIpc('svn:move', src, dst),
    copyLocal: (src, dst) => invokeIpc('svn:copyLocal', src, dst),
    shelve: {
      list: (path) => invokeIpc('svn:shelve:list', path) as Promise<SvnShelveListResult>,
      save: (name, path, message?) => invokeIpc('svn:shelve:save', name, path, message),
      apply: (name, path) => invokeIpc('svn:shelve:apply', name, path),
      delete: (name, path) => invokeIpc('svn:shelve:delete', name, path),
      rename: (name, path, newName) => invokeIpc('svn:shelve:rename', name, path, newName),
      diff: (name, path, against?) =>
        invokeIpc('svn:shelve:diff', name, path, against ?? 'working-copy'),
      export: (name, path, outputPath) => invokeIpc('svn:shelve:export', name, path, outputPath),
      import: (portableShelfPath, targetWorkingCopyPath) =>
        invokeIpc('svn:shelve:import', portableShelfPath, targetWorkingCopyPath),
    },
    proplist: (path, options?) => invokeIpc('svn:proplist', path, options),
    propget: (target, name, options?) => invokeIpc('svn:propget', target, name, options),
    propset: (path, name, value) => invokeIpc('svn:propset', path, name, value),
    propdel: (path, name) => invokeIpc('svn:propdel', path, name),
    propsetRemote: (url, name, value, message) =>
      invokeIpc('svn:propsetRemote', url, name, value, message),
    propdelRemote: (url, name, message) => invokeIpc('svn:propdelRemote', url, name, message),
    revpropget: (target, name, revision) => invokeIpc('svn:revpropget', target, name, revision),
    revpropset: (target, name, value, revision) =>
      invokeIpc('svn:revpropset', target, name, value, revision),
    revpropdel: (target, name, revision) => invokeIpc('svn:revpropdel', target, name, revision),
    getRevprop: (url, revision, propName) => invokeIpc('svn:getRevprop', url, revision, propName),
    editRevprop: (url, revision, propName, newValue, confirmation?) =>
      invokeIpc('svn:editRevprop', url, revision, propName, newValue, confirmation),
    blame: (path, startRevision?, endRevision?, options?) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-blame', options, (workerJobId) =>
        invokeIpc('svn:blame', path, startRevision, endRevision, workerJobId)
      ) as Promise<SvnBlameResult>,
    list: (url, revision?, depth?, authSessionId?) =>
      invokeIpc('svn:list', url, revision, depth, authSessionId) as Promise<SvnListResult>,
    countAffectedPaths: (url, revision, options) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-affected-count', options, (jobId) =>
        invokeIpc('svn:countAffectedPaths', url, revision, jobId)
      ),
    patch: {
      create: (paths, outputPath) =>
        invokeIpc('svn:patch:create', paths, outputPath) as Promise<{
          success: boolean;
          output: string;
        }>,
      apply: (patchPath, targetPath, dryRun?, options?) =>
        invokeIpc(
          'svn:patch:apply',
          patchPath,
          targetPath,
          dryRun,
          options
        ) as Promise<SvnPatchResult>,
    },
    externals: {
      list: (path) => invokeIpc('svn:externals:list', path) as Promise<SvnExternalsResult>,
      add: (workingCopyPath, external) =>
        invokeIpc('svn:externals:add', workingCopyPath, external) as Promise<SvnMutationResult>,
      edit: (workingCopyPath, externalPath, external) =>
        invokeIpc(
          'svn:externals:edit',
          workingCopyPath,
          externalPath,
          external
        ) as Promise<SvnMutationResult>,
      remove: (workingCopyPath, externalPath) =>
        invokeIpc(
          'svn:externals:remove',
          workingCopyPath,
          externalPath
        ) as Promise<SvnMutationResult>,
      update: (workingCopyPath, externalPath?) =>
        invokeIpc(
          'svn:externals:update',
          workingCopyPath,
          externalPath
        ) as Promise<SvnMutationResult>,
    },
    diagnostics: (workingCopyPath) => invokeIpc('svn:diagnostics', workingCopyPath),
    getRepositoryLayout: (url, authSessionId?) =>
      invokeIpc('svn:getRepositoryLayout', url, authSessionId),
    analyzePristine: (workingCopyPath, options?) =>
      invokeIpc('svn:analyzePristine', workingCopyPath, options),
    scanSecrets: (paths, options?) => invokeIpc('svn:scanSecrets', paths, options),
    detectWcRelinks: () => invokeIpc('svn:detectWcRelinks'),
    applyWcRelink: (proposal) => invokeIpc('svn:applyWcRelink', proposal),
    workingCopyHealth: (workingCopyPath, options) =>
      invokeCancellableWorkerJob(invokeIpc, 'svn-health', options, (workerJobId) =>
        workerJobId
          ? invokeIpc('svn:workingCopyHealth', workingCopyPath, workerJobId)
          : invokeIpc('svn:workingCopyHealth', workingCopyPath)
      ),
    createSampleRepository: () => invokeIpc('svn:createSampleRepository'),
    commandTimeline: () => invokeIpc('svn:commandTimeline'),
    clearCommandTimeline: () => invokeIpc('svn:commandTimeline:clear'),
    trustServerCertificate: (url, errorText) =>
      invokeIpc('svn:trustServerCertificate', url, errorText),
    rejectServerCertificate: (url, errorText) =>
      invokeIpc('svn:rejectServerCertificate', url, errorText),
  };
}
