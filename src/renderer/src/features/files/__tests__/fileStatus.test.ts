import { describe, expect, it } from 'vitest';
import type { FileInfo, FsStatusResult, SvnStatusChar } from '@shared/types';

import {
  applyDeepStatus,
  buildFolderChangeCounts,
  statusSnapshotToDeepStatus,
} from '../fileStatus';

const PERF_BUDGET_MULTIPLIER =
  process.env.npm_lifecycle_event === 'test:coverage' || process.argv.includes('--coverage')
    ? 3
    : 1;
const ENFORCE_STRICT_PERF = process.env.SHELLYSVN_STRICT_PERF === '1';

function file(path: string, isDirectory = false): FileInfo {
  return {
    name: path.split(/[/\\]/).pop() || path,
    path,
    isDirectory,
    size: 0,
    modifiedTime: '2026-05-06T00:00:00.000Z',
  };
}

function deepStatus(entries: Array<{ fullPath: string; status: SvnStatusChar }>): FsStatusResult {
  return {
    directStatus: {},
    allEntries: entries,
  };
}

describe('fileStatus', () => {
  it('rolls up cached Windows paths and property-only modifications', () => {
    const files = [file('C:\\Repo\\Clients', true)];
    const snapshot = statusSnapshotToDeepStatus({
      path: 'c:/repo',
      revision: 0,
      entries: [
        { path: 'c:/repo/clients/a.txt', status: 'M', isDirectory: false },
        { path: 'Clients/b.txt', status: ' ', propsStatus: 'M', isDirectory: false },
        { path: 'Clients/untracked.txt', status: '?', isDirectory: false },
      ],
    });

    expect(applyDeepStatus(files, snapshot)[0].svnStatus?.status).toBe('M');
    expect(buildFolderChangeCounts(files, snapshot).get('c:/repo/clients')).toBe(2);
  });

  it('aggregates descendant status onto visible folders', () => {
    const result = applyDeepStatus(
      [file('C:\\repo\\src', true), file('C:\\repo\\docs', true), file('C:\\repo\\README.md')],
      deepStatus([
        { fullPath: 'C:\\repo\\src\\app.ts', status: 'M' },
        { fullPath: 'C:\\repo\\src\\nested\\conflict.ts', status: 'C' },
        { fullPath: 'C:\\repo\\docs\\guide.md', status: '?' },
      ])
    );

    expect(result[0].svnStatus?.status).toBe('C');
    expect(result[1].svnStatus?.status).toBe('?');
    expect(result[2].svnStatus).toBeUndefined();
  });

  it('uses worker folder summaries without traversing the full status entries', () => {
    const src = file('C:\\repo\\Src', true);
    const docs = file('C:\\repo\\Docs', true);
    const status: FsStatusResult = {
      directStatus: {},
      get allEntries() {
        throw new Error('A folder summary should not traverse the changed entries');
      },
      folderSummaries: {
        'c:/repo/src': { status: 'C', changeCount: 2 },
        'c:/repo/docs': { status: '?', changeCount: 0 },
      },
    };

    expect(applyDeepStatus([src, docs], status).map((entry) => entry.svnStatus?.status)).toEqual([
      'C',
      '?',
    ]);
    expect(Array.from(buildFolderChangeCounts([src, docs], status))).toEqual([['c:/repo/src', 2]]);
  });

  it('indexes large deep-status results within the target budget', () => {
    const folders = Array.from({ length: 250 }, (_, index) => file(`/repo/folder-${index}`, true));
    const files = Array.from({ length: 50000 }, (_, index) => ({
      fullPath: `/repo/folder-${index % folders.length}/nested/file-${index}.ts`,
      status: (index % 997 === 0 ? 'C' : index % 2 === 0 ? 'M' : ' ') as SvnStatusChar,
    }));

    const startedAt = performance.now();
    const result = applyDeepStatus(folders, deepStatus(files));
    const durationMs = performance.now() - startedAt;

    expect(result.some((entry) => entry.svnStatus?.status === 'C')).toBe(true);
    if (ENFORCE_STRICT_PERF) {
      expect(durationMs).toBeLessThan(120 * PERF_BUDGET_MULTIPLIER);
    }
  });
});
