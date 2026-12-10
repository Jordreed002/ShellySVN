import type {
  FileInfo,
  FsStatusResult,
  SvnStatusChar,
  SvnStatusEntry,
  SvnStatusResult,
} from '@shared/types';
import {
  getWorstSvnStatus,
  isCountedFolderChange,
  normalizeStatusPath,
} from '@shared/svn-status-folders';

export { normalizeStatusPath };

export function fileInfoToEntry(file: FileInfo): SvnStatusEntry {
  return {
    path: file.path,
    remoteUrl: file.svnStatus?.remoteUrl,
    status: file.svnStatus?.status || ' ',
    revision: file.svnStatus?.revision,
    author: file.svnStatus?.author,
    date: file.svnStatus?.date,
    isDirectory: file.isDirectory,
  };
}

export function statusSnapshotToDeepStatus(snapshot: SvnStatusResult): FsStatusResult {
  const root = snapshot.path.replace(/[\\/]+$/, '');
  return {
    directStatus: {},
    allEntries: snapshot.entries.map((entry) => ({
      fullPath: /^(?:[a-z]:[\\/]|[\\/])/i.test(entry.path)
        ? entry.path
        : entry.path === '.'
          ? snapshot.path
          : `${root}/${entry.path}`,
      status: entry.status === ' ' && entry.propsStatus === 'M' ? 'M' : entry.status,
      revision: entry.revision,
      author: entry.author,
    })),
  };
}

function buildFolderStatusIndex(
  files: FileInfo[],
  deepStatus: FsStatusResult
): Map<string, SvnStatusChar> {
  const folderPaths = new Set(
    files.filter((file) => file.isDirectory).map((file) => normalizeStatusPath(file.path))
  );
  const folderStatus = new Map<string, SvnStatusChar>();

  if (folderPaths.size === 0 || deepStatus.allEntries.length === 0) {
    return folderStatus;
  }

  for (const entry of deepStatus.allEntries) {
    let parentPath = normalizeStatusPath(entry.fullPath);
    const status = entry.status;

    while (parentPath) {
      const separatorIndex = parentPath.lastIndexOf('/');
      if (separatorIndex === -1) break;

      parentPath = parentPath.slice(0, separatorIndex);
      if (folderPaths.has(parentPath)) {
        folderStatus.set(parentPath, getWorstSvnStatus(folderStatus.get(parentPath) || ' ', status));
      }
    }
  }

  return folderStatus;
}

/**
 * Count changed items nested under each immediate folder, from the recursive
 * deep-status result. Returns a map of normalized folder path -> change count.
 */
export function buildFolderChangeCounts(
  files: FileInfo[],
  deepStatus: FsStatusResult
): Map<string, number> {
  const summaries = deepStatus.folderSummaries;
  if (summaries) {
    const counts = new Map<string, number>();
    for (const file of files) {
      if (!file.isDirectory) continue;
      const path = normalizeStatusPath(file.path);
      const count = summaries[path]?.changeCount;
      if (count) counts.set(path, count);
    }
    return counts;
  }

  const folderPaths = new Set(
    files.filter((file) => file.isDirectory).map((file) => normalizeStatusPath(file.path))
  );
  const counts = new Map<string, number>();

  if (folderPaths.size === 0 || deepStatus.allEntries.length === 0) {
    return counts;
  }

  for (const entry of deepStatus.allEntries) {
    // Unversioned/ignored/external/remote entries aren't pending changes.
    if (!isCountedFolderChange(entry.status)) continue;

    let parentPath = normalizeStatusPath(entry.fullPath);
    const seen = new Set<string>();
    while (parentPath) {
      const separatorIndex = parentPath.lastIndexOf('/');
      if (separatorIndex === -1) break;
      parentPath = parentPath.slice(0, separatorIndex);
      // Only count once per ancestor folder, and only for visible immediate folders.
      if (folderPaths.has(parentPath) && !seen.has(parentPath)) {
        seen.add(parentPath);
        counts.set(parentPath, (counts.get(parentPath) || 0) + 1);
      }
    }
  }

  return counts;
}

export function applyDeepStatus(files: FileInfo[], deepStatus: FsStatusResult): FileInfo[] {
  const summaries = deepStatus.folderSummaries;
  const folderStatus = summaries ? undefined : buildFolderStatusIndex(files, deepStatus);

  return files.map((file) => {
    if (file.isDirectory) {
      const path = normalizeStatusPath(file.path);
      const worstStatus = summaries?.[path]?.status ?? folderStatus?.get(path) ?? ' ';
      if (worstStatus !== ' ') {
        return {
          ...file,
          svnStatus: {
            ...file.svnStatus,
            path: file.path,
            status: getWorstSvnStatus(file.svnStatus?.status || ' ', worstStatus),
            isDirectory: true,
          },
        };
      }
    }
    return file;
  });
}
