import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { summarizeSvnStatus } from '@shared/svn-status-summary';
import type { SvnStatusResult } from '@shared/types';

const mockState = vi.hoisted(() => ({
  resolveSvnExecution: vi.fn(),
  run: vi.fn(),
  cancel: vi.fn(),
  readdir: vi.fn(),
}));

vi.mock('../svn-executor', () => ({
  resolveSvnExecution: mockState.resolveSvnExecution,
}));

vi.mock('../../workers/WorkerPool', () => ({
  getSharedWorkerPool: () => ({ run: mockState.run, cancel: mockState.cancel }),
}));

vi.mock('fs/promises', () => ({
  default: { readdir: mockState.readdir },
  readdir: mockState.readdir,
}));

import { getStatusService } from '../status-service';
import {
  cancelLocalStatusRequest,
  getWorkerDeepStatus,
  getWorkerFsStatus,
  getWorkerSvnStatus,
  getWorkerSvnStatusSummary,
} from '../svn-status-worker';

const EMPTY_STATUS = { directStatus: {}, allEntries: [] };
const mockReaddir = mockState.readdir;
const workingCopyStatus = { path: '/repo', revision: 1, entries: [] };

function deepResult(workingCopy: SvnStatusResult = workingCopyStatus) {
  return {
    ...EMPTY_STATUS,
    workingCopy,
    summary: summarizeSvnStatus(workingCopy.entries),
    estimatedBytes: 1024,
  };
}

describe('svn-status-worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStatusService().clear();
    mockState.resolveSvnExecution.mockResolvedValue({
      svnCommand: 'svn',
      context: {},
    });
  });

  it('coalesces identical active filesystem status requests', async () => {
    let finishStatus: ((result: typeof EMPTY_STATUS) => void) | undefined;
    mockState.run.mockReturnValue(
      new Promise<typeof EMPTY_STATUS>((resolve) => {
        finishStatus = resolve;
      })
    );

    const first = getWorkerFsStatus('/repo/project', 'immediates');
    const duplicate = getWorkerFsStatus('/repo/project', 'immediates');

    await vi.waitFor(() => expect(mockState.run).toHaveBeenCalledTimes(1));
    expect(mockState.resolveSvnExecution).toHaveBeenCalledTimes(1);

    finishStatus?.(EMPTY_STATUS);
    await expect(Promise.all([first, duplicate])).resolves.toEqual([EMPTY_STATUS, EMPTY_STATUS]);
  });

  it('allows a fresh request after the previous request settles', async () => {
    mockState.run.mockResolvedValue(EMPTY_STATUS);

    await getWorkerFsStatus('/repo/project', 'immediates');
    await getWorkerFsStatus('/repo/project', 'immediates');

    expect(mockState.run).toHaveBeenCalledTimes(2);
  });

  it('allows a retry after a shared request fails', async () => {
    mockState.run
      .mockRejectedValueOnce(new Error('status failed'))
      .mockResolvedValueOnce(EMPTY_STATUS);

    const first = getWorkerFsStatus('/repo/retry', 'immediates');
    const duplicate = getWorkerFsStatus('/repo/retry', 'immediates');

    await expect(Promise.all([first, duplicate])).rejects.toThrow('status failed');
    await expect(getWorkerFsStatus('/repo/retry', 'immediates')).resolves.toEqual(EMPTY_STATUS);
    expect(mockState.run).toHaveBeenCalledTimes(2);
  });

  it('does not start a status summary scan cancelled during path approval', async () => {
    const approval = Promise.withResolvers<string>();
    const preparePath = vi.fn(() => approval.promise);
    const request = getWorkerSvnStatusSummary('/repo', { jobId: 'summary', preparePath });
    const cancelled = expect(request).rejects.toThrow('SVN operation cancelled');

    expect(preparePath).toHaveBeenCalledExactlyOnceWith('/repo');
    expect(cancelLocalStatusRequest('summary')).toBe(true);
    approval.resolve('/approved-repo');
    await cancelled;
    expect(mockState.resolveSvnExecution).not.toHaveBeenCalled();
    expect(mockState.run).not.toHaveBeenCalled();
    expect(cancelLocalStatusRequest('summary')).toBe(false);
  });

  it('does not coalesce different paths or depths', async () => {
    mockState.run.mockResolvedValue(EMPTY_STATUS);

    await Promise.all([
      getWorkerFsStatus('/repo/first', 'immediates'),
      getWorkerFsStatus('/repo/second', 'immediates'),
      getWorkerFsStatus('/repo/first', 'infinity'),
    ]);

    expect(mockState.run).toHaveBeenCalledTimes(3);
  });

  it('runs one recursive job for both status views and keeps it alive when one request closes', async () => {
    const deep = deepResult();
    const worker = Promise.withResolvers<typeof deep>();
    mockState.run.mockReturnValue(worker.promise);
    const folders = getWorkerDeepStatus('/repo/', new AbortController().signal);
    const sidebar = getWorkerSvnStatus('/repo');
    const changes = getWorkerSvnStatus('/repo', { jobId: 'changes' });
    await vi.waitFor(() => expect(mockState.run).toHaveBeenCalledTimes(1));

    const cancelled = expect(changes).rejects.toThrow('SVN operation cancelled');
    expect(cancelLocalStatusRequest('changes')).toBe(true);
    await cancelled;
    expect(mockState.cancel).not.toHaveBeenCalled();

    worker.resolve(deep);
    await expect(folders).resolves.toEqual(EMPTY_STATUS);
    await expect(sidebar).resolves.toEqual(workingCopyStatus);
    expect(cancelLocalStatusRequest('changes')).toBe(false);
  });

  it('cancels the worker when the last subscriber leaves', async () => {
    const worker = Promise.withResolvers();
    mockState.run.mockReturnValue(worker.promise);
    const changes = getWorkerSvnStatus('/repo', { jobId: 'only-changes' });
    await vi.waitFor(() => expect(mockState.run).toHaveBeenCalledTimes(1));

    const cancelled = expect(changes).rejects.toThrow('SVN operation cancelled');
    expect(cancelLocalStatusRequest('only-changes')).toBe(true);
    await cancelled;
    expect(mockState.cancel).toHaveBeenCalledWith(mockState.run.mock.calls[0][2].id);
    worker.reject(new Error('Worker cancelled'));
  });

  it('starts a new recursive job after status invalidation', async () => {
    const older = Promise.withResolvers();
    const newer = Promise.withResolvers();
    mockState.run.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const controller = new AbortController();
    const oldFolders = getWorkerDeepStatus('/repo', controller.signal);
    getStatusService().invalidatePath('/repo/file');
    const newSidebar = getWorkerSvnStatus('/repo');
    await vi.waitFor(() => expect(mockState.run).toHaveBeenCalledTimes(2));

    newer.resolve(deepResult({ ...workingCopyStatus, revision: 2 }));
    await expect(newSidebar).resolves.toMatchObject({ revision: 2 });
    older.resolve(deepResult());
    await expect(oldFolders).resolves.toEqual(EMPTY_STATUS);
    await expect(getWorkerSvnStatus('/repo')).resolves.toMatchObject({ revision: 2 });
    expect(mockState.run).toHaveBeenCalledTimes(2);
  });

  it('keeps sharing a recursive job when another working copy changes', async () => {
    const deep = deepResult();
    const worker = Promise.withResolvers<typeof deep>();
    mockState.run.mockReturnValue(worker.promise);
    const folders = getWorkerDeepStatus('/repo', new AbortController().signal);
    getStatusService().invalidatePath('/repo-other/file');
    const sidebar = getWorkerSvnStatus('/repo');
    await vi.waitFor(() => expect(mockState.run).toHaveBeenCalledTimes(1));

    worker.resolve(deep);
    await expect(folders).resolves.toEqual(EMPTY_STATUS);
    await expect(sidebar).resolves.toEqual(workingCopyStatus);
    expect(mockState.run).toHaveBeenCalledTimes(1);
  });

  it('reuses completed folder, working-copy and summary projections until invalidated', async () => {
    const first = deepResult({
      ...workingCopyStatus,
      entries: [{ path: '/repo/file.txt', status: 'M', isDirectory: false }],
    });
    mockState.run
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(deepResult({ ...workingCopyStatus, revision: 2 }));

    const signal = new AbortController().signal;
    await expect(getWorkerDeepStatus('/repo/', signal)).resolves.toEqual(EMPTY_STATUS);
    await expect(getWorkerSvnStatus('/repo')).resolves.toMatchObject({
      entries: first.workingCopy.entries,
      revision: 1,
    });
    await expect(getWorkerSvnStatusSummary('/repo')).resolves.toMatchObject({ changes: 1 });
    expect(mockState.run).toHaveBeenCalledExactlyOnceWith(
      'svn:deepStatus',
      expect.any(Object),
      expect.any(Object)
    );

    getStatusService().invalidatePath('/repo/file.txt');
    await expect(getWorkerSvnStatus('/repo')).resolves.toMatchObject({ revision: 2 });
    expect(mockState.run).toHaveBeenCalledTimes(2);
  });

  it('keeps fresh preflights and remote status separate from completed local snapshots', async () => {
    mockState.run
      .mockResolvedValueOnce(deepResult())
      .mockResolvedValueOnce({ ...workingCopyStatus, revision: 2 })
      .mockResolvedValueOnce({ ...workingCopyStatus, revision: 3 });

    await expect(getWorkerSvnStatus('/repo')).resolves.toMatchObject({ revision: 1 });
    await expect(getWorkerSvnStatus('/repo', { fresh: true })).resolves.toMatchObject({
      revision: 2,
    });
    await expect(getWorkerSvnStatus('/repo', { showUpdates: true })).resolves.toMatchObject({
      revision: 3,
      remoteChecked: true,
    });
    await expect(getWorkerSvnStatus('/repo')).resolves.toMatchObject({ revision: 1 });
    expect(mockState.run.mock.calls.map(([name]) => name)).toEqual([
      'svn:deepStatus',
      'svn:workingCopyStatus',
      'svn:workingCopyStatus',
    ]);
  });
});

/*
 * Unicode warnings (backlog item 29). macOS disks commonly store filenames
 * decomposed (NFD) while SVN records composed (NFC) text — and vice versa —
 * so recorded paths are compared with on-disk readdir names. On
 * case-insensitive filesystems, versioned entries differing only by case
 * collide on disk. Detection and reporting only: the result gains a single
 * additive, optional `unicodeWarnings` field.
 */
describe('svn-status-worker — unicode warnings', () => {
  const CAFE_NFC = 'caf\u00e9.txt';
  const CAFE_NFD = 'cafe\u0301.txt';
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.clearAllMocks();
    getStatusService().clear();
    mockState.resolveSvnExecution.mockResolvedValue({
      svnCommand: 'svn',
      context: {},
    });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
      writable: true,
    });
  });

  function stubPlatform(platform: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', {
      value: platform,
      configurable: true,
      writable: true,
    });
  }

  it('reports normalization mismatches against on-disk readdir names', async () => {
    stubPlatform('darwin');
    mockState.run.mockResolvedValue({
      directStatus: { [CAFE_NFC]: { status: '!' } },
      allEntries: [{ status: '!' as const, fullPath: `/repo/${CAFE_NFC}` }],
    });
    mockReaddir.mockResolvedValue(['other.txt', CAFE_NFD] as never);

    const result = await getWorkerFsStatus('/repo', 'immediates');

    expect(mockReaddir).toHaveBeenCalledWith('/repo');
    // The worker re-spells the on-disk path with host-native join() output.
    expect(result.unicodeWarnings).toEqual({
      normalizationMismatches: [
        {
          expected: `/repo/${CAFE_NFC}`,
          onDisk: join('/repo', CAFE_NFD),
          expectedForm: 'NFC',
          onDiskForm: 'NFD',
        },
      ],
      caseCollisions: [],
    });
  });

  it('reports case collisions between versioned entries on case-insensitive platforms', async () => {
    stubPlatform('darwin');
    mockState.run.mockResolvedValue({
      directStatus: {},
      allEntries: [
        { status: ' ' as const, fullPath: '/repo/Readme.md' },
        { status: '!' as const, fullPath: '/repo/README.md' },
      ],
    });

    const result = await getWorkerFsStatus('/repo', 'immediates');

    expect(result.unicodeWarnings).toEqual({
      normalizationMismatches: [],
      caseCollisions: [{ pathA: '/repo/Readme.md', pathB: '/repo/README.md' }],
    });
  });

  it('skips case-collision detection on case-sensitive platforms', async () => {
    stubPlatform('linux');
    mockState.run.mockResolvedValue({
      directStatus: {},
      allEntries: [
        { status: ' ' as const, fullPath: '/repo/Readme.md' },
        { status: ' ' as const, fullPath: '/repo/README.md' },
      ],
    });

    const result = await getWorkerFsStatus('/repo', 'immediates');

    expect(result.unicodeWarnings).toBeUndefined();
    expect('unicodeWarnings' in result).toBe(false);
  });

  it('leaves the result shape untouched and skips readdir for clean ASCII scans', async () => {
    stubPlatform('darwin');
    mockState.run.mockResolvedValue({
      directStatus: { 'file.txt': { status: 'M' } },
      allEntries: [{ status: 'M' as const, fullPath: '/repo/file.txt' }],
    });

    const result = await getWorkerFsStatus('/repo', 'immediates');

    // Fast pre-filter: pure-ASCII scans never hit the filesystem.
    expect(mockReaddir).not.toHaveBeenCalled();
    expect(result).toEqual({
      directStatus: { 'file.txt': { status: 'M' } },
      allEntries: [{ status: 'M', fullPath: '/repo/file.txt' }],
    });
    expect('unicodeWarnings' in result).toBe(false);
  });

  it('survives readdir failures without dropping the status result', async () => {
    stubPlatform('darwin');
    mockState.run.mockResolvedValue({
      directStatus: { [CAFE_NFC]: { status: '!' } },
      allEntries: [{ status: '!' as const, fullPath: `/repo/${CAFE_NFC}` }],
    });
    mockReaddir.mockRejectedValue(new Error('EACCES: permission denied') as never);

    const result = await getWorkerFsStatus('/repo', 'immediates');

    expect(result.unicodeWarnings).toBeUndefined();
    expect('unicodeWarnings' in result).toBe(false);
  });

  it('attaches unicode warnings to fresh status results with relative entry paths', async () => {
    stubPlatform('darwin');
    mockState.run.mockResolvedValue({
      path: '/repo',
      revision: 1,
      entries: [{ path: CAFE_NFC, status: '!' as const }],
    });
    mockReaddir.mockResolvedValue([CAFE_NFD] as never);

    const result = await getWorkerSvnStatus('/repo', { fresh: true });

    // Relative svn entries are absolutized with host-native join().
    expect(mockReaddir).toHaveBeenCalledWith(join('/repo'));
    expect(result.unicodeWarnings).toEqual({
      normalizationMismatches: [
        {
          expected: join('/repo', CAFE_NFC),
          onDisk: join('/repo', CAFE_NFD),
          expectedForm: 'NFC',
          onDiskForm: 'NFD',
        },
      ],
      caseCollisions: [],
    });
  });

  it('keeps remoteChecked on enriched show-updates results', async () => {
    stubPlatform('darwin');
    mockState.run.mockResolvedValue({
      path: '/repo',
      revision: 1,
      entries: [
        { path: 'Readme.md', status: ' ' as const },
        { path: 'README.md', status: '!' as const },
      ],
    });

    const result = await getWorkerSvnStatus('/repo', { showUpdates: true });

    expect(result.remoteChecked).toBe(true);
    expect(result.unicodeWarnings?.caseCollisions).toEqual([
      { pathA: join('/repo', 'Readme.md'), pathB: join('/repo', 'README.md') },
    ]);
  });
});
