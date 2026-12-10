import { useMemo } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useLocalStatusSnapshot } from '@renderer/hooks/useLocalStatusSnapshot';
import { statusSnapshotToDeepStatus } from '@renderer/features/files/fileStatus';
import { RECURSIVE_STATUS_QUERY_TIMEOUT_MS } from '@renderer/lib/queryTimeout';
import {
  fsGetDeepStatus,
  fsGetDirectoryMetadata,
  fsGetStatus,
  fsListDirectory,
  svnChildCommits,
} from '@renderer/lib/queryKeys';

export const FILE_CACHE_TIME = 5 * 60 * 1000;
export const STATUS_STALE_TIME = 30 * 1000;

const DEEP_STATUS_STALE_TIME = 2 * 60 * 1000;

export function useFileExplorerDirectoryData(path: string) {
  const {
    data: rawFiles,
    isLoading: isLoadingFiles,
    isPlaceholderData: isListingFromPreviousPath,
    error,
    refetch,
  } = useQuery({
    queryKey: fsListDirectory(path),
    queryFn: () => window.api.fs.listDirectory(path),
    enabled: !!path,
    staleTime: FILE_CACHE_TIME,
    gcTime: FILE_CACHE_TIME,
    // Approval errors require a native user gesture. Automatic retries only
    // repeat the same rejected IPC call and make the main-process log noisy.
    retry: false,
    // Keep the previous folder's listing visible while the next loads, so
    // navigating between folders doesn't flash an empty list.
    placeholderData: keepPreviousData,
  });

  const {
    data: directoryMetadata,
    error: metadataError,
    isFetching: isLoadingMetadata,
    refetch: refetchMetadata,
  } = useQuery({
    queryKey: fsGetDirectoryMetadata(path, Boolean(rawFiles?.length)),
    queryFn: () => window.api.fs.getDirectoryMetadata(path, Boolean(rawFiles?.length)),
    enabled: !!path && path !== 'DRIVES://' && !!rawFiles && !isListingFromPreviousPath && !error,
    staleTime: STATUS_STALE_TIME,
    retry: false,
  });

  const isKnownVersioned = directoryMetadata?.isVersioned === true;
  const {
    data: statusData,
    error: shallowStatusError,
    isFetching: isLoadingShallowStatus,
    refetch: refetchShallowStatus,
  } = useQuery({
    queryKey: fsGetStatus(path),
    queryFn: () => window.api.fs.getStatus(path),
    enabled: isKnownVersioned,
    staleTime: STATUS_STALE_TIME,
    retry: false,
  });

  const {
    data: liveDeepStatus,
    error: deepStatusError,
    isFetching: isLoadingDeep,
  } = useQuery({
    queryKey: fsGetDeepStatus(path),
    queryFn: () => window.api.fs.getDeepStatus(path),
    enabled: !!path && path !== 'DRIVES://' && isKnownVersioned && !!rawFiles,
    staleTime: DEEP_STATUS_STALE_TIME,
    meta: { timeoutMs: RECURSIVE_STATUS_QUERY_TIMEOUT_MS },
    refetchOnWindowFocus: false,
    retry: false,
  });
  const statusSnapshot = useLocalStatusSnapshot(path, isKnownVersioned && !liveDeepStatus)?.data;
  const cachedDeepStatus = useMemo(
    () =>
      isKnownVersioned && statusSnapshot && !liveDeepStatus
        ? statusSnapshotToDeepStatus(statusSnapshot)
        : undefined,
    [isKnownVersioned, statusSnapshot, liveDeepStatus]
  );
  const deepStatusData = liveDeepStatus ?? cachedDeepStatus;

  // Last-commit info per immediate child (offline) for the last-activity column.
  const { data: childCommits } = useQuery({
    queryKey: svnChildCommits(path),
    queryFn: () => window.api.svn.childCommits(path),
    enabled: !!path && path !== 'DRIVES://' && isKnownVersioned && !!rawFiles,
    staleTime: STATUS_STALE_TIME,
    retry: false,
    placeholderData: keepPreviousData,
  });

  const isVersioned = path === 'DRIVES://' ? false : directoryMetadata?.isVersioned;
  const parentPath = path === 'DRIVES://' ? null : directoryMetadata?.parentPath;
  const svnInfo = directoryMetadata?.svnInfo;
  const workingCopyUpgradeStatus = directoryMetadata?.workingCopyUpgradeStatus;
  const workingCopyContext = directoryMetadata?.workingCopyContext;
  const effectiveRepoRoot = svnInfo?.repositoryRoot || workingCopyContext?.repositoryRoot;
  const effectiveUrl = svnInfo?.url || workingCopyContext?.url;

  return {
    childCommits,
    deepStatusData,
    deepStatusError,
    directoryMetadata,
    effectiveRepoRoot,
    effectiveUrl,
    error,
    isLoadingDeep,
    isLoadingFiles,
    isLoadingStatus: isLoadingMetadata || isLoadingShallowStatus,
    isShowingCachedDeepStatus: Boolean(cachedDeepStatus),
    isVersioned,
    parentPath,
    rawFiles,
    refetch,
    retrySvnDetails: metadataError ? refetchMetadata : refetchShallowStatus,
    svnDetailsError: metadataError ?? (isKnownVersioned ? shallowStatusError : null),
    statusData,
    svnInfo,
    workingCopyContext,
    workingCopyUpgradeStatus,
  };
}
