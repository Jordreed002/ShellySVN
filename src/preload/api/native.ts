import type { IpcRenderer } from 'electron';
import type { ElectronAPI } from '@shared/types';
import type { InvokeIpc } from './ipc';

export function createUpdaterApi(
  ipcRenderer: IpcRenderer,
  invokeIpc: InvokeIpc
): ElectronAPI['updater'] {
  return {
    getState: () => invokeIpc('updater:getState'),
    check: () => invokeIpc('updater:check'),
    download: () => invokeIpc('updater:download'),
    cancelDownload: () => invokeIpc('updater:cancelDownload'),
    restartAndInstall: () => invokeIpc('updater:restartAndInstall'),
    onStateChanged: (callback) => {
      const handler = (_: unknown, state: Parameters<typeof callback>[0]) => callback(state);
      ipcRenderer.on('updater:state', handler);
      return () => ipcRenderer.removeListener('updater:state', handler);
    },
  };
}

export function createLifecycleApi(
  ipcRenderer: IpcRenderer,
  invokeIpc: InvokeIpc
): ElectronAPI['lifecycle'] {
  return {
    getStaleWorkingCopyLocks: () => invokeIpc('lifecycle:getStaleWorkingCopyLocks'),
    removeStaleWorkingCopyLock: (workingCopyPath) =>
      invokeIpc('lifecycle:removeStaleWorkingCopyLock', workingCopyPath),
    getInterruptedWorkingCopyMutations: () =>
      invokeIpc('lifecycle:getInterruptedWorkingCopyMutations'),
    clearInterruptedWorkingCopyMutations: () =>
      invokeIpc('lifecycle:clearInterruptedWorkingCopyMutations'),
    getInterruptedMutationRecoveryPlans: () =>
      invokeIpc('lifecycle:getInterruptedMutationRecoveryPlans'),
    executeInterruptedMutationRecoveryPlan: (workingCopyPath) =>
      invokeIpc('lifecycle:executeInterruptedMutationRecoveryPlan', workingCopyPath),
    onStaleWorkingCopyLock: (callback) => {
      const handler = (_: unknown, info: unknown) =>
        callback(info as Parameters<typeof callback>[0]);
      ipcRenderer.on('lifecycle:staleWorkingCopyLock', handler);
      return () => ipcRenderer.removeListener('lifecycle:staleWorkingCopyLock', handler);
    },
    onInterruptedWorkingCopyMutations: (callback) => {
      const handler = (_: unknown, records: unknown) =>
        callback(records as Parameters<typeof callback>[0]);
      ipcRenderer.on('lifecycle:interruptedWorkingCopyMutations', handler);
      return () => ipcRenderer.removeListener('lifecycle:interruptedWorkingCopyMutations', handler);
    },
    onInterruptedMutationRecoveryPlan: (callback) => {
      const handler = (_: unknown, plan: unknown) =>
        callback(plan as Parameters<typeof callback>[0]);
      ipcRenderer.on('lifecycle:interruptedMutationRecoveryPlan', handler);
      return () => ipcRenderer.removeListener('lifecycle:interruptedMutationRecoveryPlan', handler);
    },
  };
}

export function createExternalApi(invokeIpc: InvokeIpc): ElectronAPI['external'] {
  return {
    openDiffTool: (tool, left, right) => invokeIpc('external:openDiffTool', tool, left, right),
    openWorkingCopyDiff: (input) => invokeIpc('external:openWorkingCopyDiff', input),
    openMergeTool: (tool, base, mine, theirs, merged) =>
      invokeIpc('external:openMergeTool', tool, base, mine, theirs, merged),
    openFolder: (path) => invokeIpc('external:openFolder', path),
    openFile: (path) => invokeIpc('external:openFile', path),
    revealPath: (path) => invokeIpc('external:revealPath', path),
    listEditors: (refresh) => invokeIpc('external:listEditors', refresh),
    openInEditor: (editorId, path) => invokeIpc('external:openInEditor', editorId, path),
  };
}

export function createExternalToolsApi(invokeIpc: InvokeIpc): ElectronAPI['externalTools'] {
  return {
    list: () => invokeIpc('externalTools:list'),
    register: (role) => invokeIpc('externalTools:register', role),
    update: (id, update) => invokeIpc('externalTools:update', id, update),
    remove: (id) => invokeIpc('externalTools:remove', id),
  };
}

export function createMonitorApi(invokeIpc: InvokeIpc): ElectronAPI['monitor'] {
  return {
    getWorkingCopies: () => invokeIpc('monitor:getWorkingCopies'),
    addWorkingCopy: (path) => invokeIpc('monitor:addWorkingCopy', path),
    removeWorkingCopy: (path) => invokeIpc('monitor:removeWorkingCopy', path),
    refreshStatus: (path) => invokeIpc('monitor:refreshStatus', path),
    startMonitoring: () => invokeIpc('monitor:startMonitoring'),
    stopMonitoring: () => invokeIpc('monitor:stopMonitoring'),
  };
}

export function createFsApi(ipcRenderer: IpcRenderer, invokeIpc: InvokeIpc): ElectronAPI['fs'] {
  return {
    listDirectory: (path) => invokeIpc('fs:listDirectory', path),
    listDrives: () => invokeIpc('fs:listDrives'),
    getDirectoryMetadata: (path, hasFiles) => invokeIpc('fs:getDirectoryMetadata', path, hasFiles),
    getParent: (path) => invokeIpc('fs:getParent', path),
    getStatus: (path) => invokeIpc('fs:getStatus', path),
    getDeepStatus: (path) => invokeIpc('fs:getDeepStatus', path),
    invalidateStatusSnapshot: (path) => invokeIpc('fs:invalidateStatusSnapshot', path),
    onDeepStatusProgress: (callback) => {
      const handler = (_: unknown, progress: unknown) =>
        callback(progress as Parameters<typeof callback>[0]);
      ipcRenderer.on('fs:deepStatus:progress', handler);
      return () => ipcRenderer.removeListener('fs:deepStatus:progress', handler);
    },
    applyStatus: (files, directStatus, allEntries) =>
      invokeIpc('fs:applyStatus', files, directStatus, allEntries),
    cancelScan: (path) => invokeIpc('fs:cancelScan', path).then(() => undefined),
    isVersioned: (path) => invokeIpc('fs:isVersioned', path),
    readFile: (path) => invokeIpc('fs:readFile', path),
    readImageAsBase64: (filePath) => invokeIpc('fs:readImageAsBase64', filePath),
    getFolderSizes: (folderPaths) => invokeIpc('fs:getFolderSizes', folderPaths),
    copyFile: (source, target) => invokeIpc('fs:copyFile', source, target),
    writeFile: (path, content) => invokeIpc('fs:writeFile', path, content),
    writeFileBase64: (path, contentBase64) => invokeIpc('fs:writeFileBase64', path, contentBase64),
    watch: (path, callback, options) => {
      const handler = (
        _: unknown,
        event: { path: string; eventType: string; changedPath: string }
      ) => callback(event);
      ipcRenderer.on('fs:watch:change', handler);
      void invokeIpc('fs:watch', path, options);

      return () => {
        ipcRenderer.removeListener('fs:watch:change', handler);
        void invokeIpc('fs:unwatch', path);
      };
    },
    unwatch: (path) => invokeIpc('fs:unwatch', path),
    exists: (path) => invokeIpc('fs:exists', path),
  };
}

export function createDialogApi(
  invokeIpc: InvokeIpc
): Omit<ElectronAPI['dialog'], 'getPathForFile'> {
  return {
    openDirectory: (defaultPath) => invokeIpc('dialog:openDirectory', defaultPath),
    openFile: (filters) => invokeIpc('dialog:openFile', filters),
    saveFile: (defaultName) => invokeIpc('dialog:saveFile', defaultName),
    showMessage: (options) => invokeIpc('dialog:showMessage', options),
    confirm: (options) => invokeIpc('dialog:confirm', options),
  };
}

export function createAppApi(invokeIpc: InvokeIpc): ElectronAPI['app'] {
  return {
    getVersion: () => invokeIpc('app:getVersion'),
    getPlatform: () => invokeIpc('app:getPlatform'),
    getHomePath: () => invokeIpc('app:getHomePath'),
    openExternal: (url) => invokeIpc('app:openExternal', url).then(() => undefined),
    clearCache: () => invokeIpc('app:clearCache'),
    getCacheSize: () => invokeIpc('app:getCacheSize'),
    getCacheBreakdown: () => invokeIpc('app:getCacheBreakdown'),
    clearCacheTypes: (types) => invokeIpc('app:clearCacheTypes', types),
    window: {
      minimize: () => invokeIpc('app:window:minimize'),
      maximize: () => invokeIpc('app:window:maximize'),
      close: () => invokeIpc('app:window:close'),
      isMaximized: () => invokeIpc('app:window:isMaximized'),
    },
  };
}
