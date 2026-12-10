import type {
  SvnBlameResult,
  SvnCatResult,
  SvnDiffResult,
  SvnExecutionContext,
  SvnLogResult,
  SvnListResult,
  SvnStatusChar,
  SvnStatusResult,
  SvnStatusSummary,
  WorkingCopyHealthReport,
  FsStatusResult,
} from '@shared/types';

export interface FsSvnStatusEntry {
  status: SvnStatusChar;
  revision?: number;
  author?: string;
  fullPath: string;
}

export interface FsSvnStatusResult {
  directStatus: {
    [filename: string]: { status: SvnStatusChar; revision?: number; author?: string };
  };
  allEntries: FsSvnStatusEntry[];
}

export interface DeepStatusWorkerResult extends FsStatusResult {
  workingCopy: SvnStatusResult;
  summary: SvnStatusSummary;
  estimatedBytes: number;
}

export type WorkerJobName =
  | 'fs:folderSizes'
  | 'svn:deepStatus'
  | 'svn:fsStatus'
  | 'svn:workingCopyStatus'
  | 'svn:workingCopyHealth'
  | 'svn:diff'
  | 'svn:diffStreaming'
  | 'svn:diffUrls'
  | 'svn:log'
  | 'svn:parseList'
  | 'svn:blame'
  | 'svn:cat';

export interface StatusPayload {
  dirPath: string;
  svnCommand: string;
  context: SvnExecutionContext;
  depth?: 'empty' | 'files' | 'immediates' | 'infinity';
  showUpdates?: boolean;
  trustSslFailures?: boolean;
  trustedSslFailures?: string;
  credentials?: { username: string; password: string };
}

export type DeepStatusPayload = StatusPayload;

export interface FolderSizesPayload {
  folderPaths: string[];
}

export interface DiffPayload {
  path: string;
  revision?: string;
  svnCommand: string;
  context: SvnExecutionContext;
  trustSslFailures?: boolean;
  trustedSslFailures?: string;
  credentials?: { username: string; password: string };
}

export interface DiffUrlsPayload {
  leftUrl: string;
  rightUrl: string;
  svnCommand: string;
  context: SvnExecutionContext;
  trustSslFailures?: boolean;
  trustedSslFailures?: string;
  credentials?: { username: string; password: string };
}

export interface LogPayload {
  path: string;
  limit: number;
  startRev?: number;
  endRev?: number;
  useMergeHistory?: boolean;
  stopOnCopy?: boolean;
  strictNodeHistory?: boolean;
  includeAllRevisionProperties?: boolean;
  revisionProperties?: string[];
  svnCommand: string;
  context: SvnExecutionContext;
  trustSslFailures?: boolean;
  trustedSslFailures?: string;
  credentials?: { username: string; password: string };
}

export interface BlamePayload {
  path: string;
  startRevision?: number;
  endRevision?: number;
  svnCommand: string;
  context: SvnExecutionContext;
  trustSslFailures?: boolean;
  trustedSslFailures?: string;
  credentials?: { username: string; password: string };
}

export interface CatPayload {
  target: string;
  revision?: string;
  svnCommand: string;
  context: SvnExecutionContext;
  trustSslFailures?: boolean;
  trustedSslFailures?: string;
  credentials?: { username: string; password: string };
}

export type WorkerJobPayloadMap = {
  'svn:parseList': { xml: string; rootUrl: string };
  'fs:folderSizes': FolderSizesPayload;
  'svn:deepStatus': DeepStatusPayload;
  'svn:fsStatus': StatusPayload;
  'svn:workingCopyStatus': StatusPayload;
  'svn:workingCopyHealth': Pick<StatusPayload, 'dirPath' | 'svnCommand' | 'context'>;
  'svn:diff': DiffPayload;
  'svn:diffStreaming': DiffPayload;
  'svn:diffUrls': DiffUrlsPayload;
  'svn:log': LogPayload;
  'svn:blame': BlamePayload;
  'svn:cat': CatPayload;
};

export type WorkerJobResultMap = {
  'svn:parseList': SvnListResult;
  'fs:folderSizes': Record<string, number>;
  'svn:deepStatus': DeepStatusWorkerResult;
  'svn:fsStatus': FsSvnStatusResult;
  'svn:workingCopyStatus': SvnStatusResult;
  'svn:workingCopyHealth': WorkingCopyHealthReport;
  'svn:diff': SvnDiffResult;
  'svn:diffStreaming': SvnDiffResult;
  'svn:diffUrls': SvnDiffResult;
  'svn:log': SvnLogResult;
  'svn:blame': SvnBlameResult;
  'svn:cat': SvnCatResult;
};

export type WorkerPriority = 'interactive' | 'background';

export type WorkerProgressChannel =
  | 'svn:operation:progress'
  | 'svn:update:progress'
  | 'svn:checkout:progress';

export interface WorkerProgressEvent {
  channel: WorkerProgressChannel;
  payload: unknown;
}

export interface WorkerJobMessage<N extends WorkerJobName = WorkerJobName> {
  id: string;
  name: N;
  payload: WorkerJobPayloadMap[N];
}

export type WorkerParentMessage =
  | WorkerJobMessage
  | {
      type: 'cancel';
      id: string;
    };

export type WorkerChildMessage =
  | {
      type: 'svn-process';
      id?: never;
      pid: number;
      running: boolean;
    }
  | {
      type: 'result';
      id: string;
      result: WorkerJobResultMap[WorkerJobName];
    }
  | {
      type: 'progress';
      id: string;
      progress: WorkerProgressEvent;
    }
  | {
      type: 'error';
      id: string;
      error: string;
    };

export interface WorkerRunOptions {
  id?: string;
  priority?: WorkerPriority;
  timeoutMs?: number;
  onProgress?: (progress: WorkerProgressEvent) => void;
  joinExisting?: boolean;
}
