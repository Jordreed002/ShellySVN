import React, { type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFileExplorerDirectoryData } from '../src/components/files/useFileExplorerDirectoryData';
import { createAppQueryClient, DEFAULT_QUERY_TIMEOUT_MS } from '../src/lib/queryTimeout';
import { fsGetDirectoryMetadata, fsListDirectory } from '../src/lib/queryKeys';

const listDirectory = vi.fn();
const getDirectoryMetadata = vi.fn();
const getStatus = vi.fn();
const getDeepStatus = vi.fn();
const childCommits = vi.fn();
const getCachedStatus = vi.fn();

function createWrapper(
  retry = false,
  initialize?: (client: ReturnType<typeof createAppQueryClient>) => void
) {
  const queryClient = createAppQueryClient({
    defaultOptions: {
      queries: {
        retry,
        retryDelay: 0,
        gcTime: 0,
      },
    },
  });
  initialize?.(queryClient);

  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  childCommits.mockResolvedValue({});
  getCachedStatus.mockResolvedValue(null);
  getStatus.mockResolvedValue({ directStatus: {}, allEntries: [] });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      fs: {
        getDeepStatus,
        getDirectoryMetadata,
        getStatus,
        listDirectory,
      },
      svn: {
        childCommits,
      },
      svnCache: {
        get: getCachedStatus,
      },
    },
  });
});

describe('useFileExplorerDirectoryData', () => {
  it('does not issue filesystem IPC before a location is selected', () => {
    const { result } = renderHook(() => useFileExplorerDirectoryData(''), {
      wrapper: createWrapper(),
    });

    expect(result.current.rawFiles).toBeUndefined();
    expect(listDirectory).not.toHaveBeenCalled();
    expect(getDirectoryMetadata).not.toHaveBeenCalled();
  });

  it('does not automatically repeat a directory approval denial', async () => {
    listDirectory.mockRejectedValue(
      new Error('Directory listing is only allowed inside a folder selected through ShellySVN.')
    );

    const { result } = renderHook(() => useFileExplorerDirectoryData('/legacy-folder'), {
      // Prove the hook overrides a retrying application-level default.
      wrapper: createWrapper(true),
    });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(listDirectory).toHaveBeenCalledTimes(1);
  });

  it('loads local files, metadata, and deep status for versioned paths', async () => {
    const files = [{ path: 'C:/repo/file.txt', name: 'file.txt', isDirectory: false }];
    const statusData = { directStatus: {}, allEntries: [] };
    const svnInfo = {
      repositoryRoot: 'https://svn.example.com/repo',
      url: 'https://svn.example.com/repo/trunk',
      workingCopyRoot: 'C:/repo',
    };
    const workingCopyContext = {
      repositoryRoot: 'https://fallback.example.com/repo',
      url: 'https://fallback.example.com/repo/trunk',
      workingCopyRoot: 'C:/repo',
    };

    listDirectory.mockResolvedValue(files);
    getStatus.mockResolvedValue(statusData);
    getDirectoryMetadata.mockResolvedValue({
      isVersioned: true,
      parentPath: 'C:/',
      svnInfo,
      workingCopyContext,
      workingCopyUpgradeStatus: { required: false },
    });
    getDeepStatus.mockResolvedValue([{ path: 'C:/repo', status: 'M' }]);

    const { result } = renderHook(() => useFileExplorerDirectoryData('C:/repo'), {
      wrapper: createWrapper(),
    });

    await waitFor(() =>
      expect(result.current.deepStatusData).toEqual([{ path: 'C:/repo', status: 'M' }])
    );

    expect(result.current.rawFiles).toBe(files);
    await waitFor(() => expect(result.current.statusData).toBe(statusData));
    expect(result.current.svnInfo).toBe(svnInfo);
    expect(result.current.workingCopyContext).toBe(workingCopyContext);
    expect(result.current.effectiveRepoRoot).toBe('https://svn.example.com/repo');
    expect(result.current.effectiveUrl).toBe('https://svn.example.com/repo/trunk');
    expect(getDirectoryMetadata).toHaveBeenCalledWith('C:/repo', true);
    expect(getDeepStatus).toHaveBeenCalledWith('C:/repo');
  });

  it('keeps files available through a metadata timeout and retries the failed request', async () => {
    const path = '/repo';
    const files = [{ path: '/repo/file.txt', name: 'file.txt', isDirectory: false }];
    listDirectory.mockResolvedValue(files);
    getDirectoryMetadata
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce({ isVersioned: false });
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useFileExplorerDirectoryData(path), {
      wrapper: createWrapper(),
    });

    try {
      await act(async () => vi.advanceTimersByTimeAsync(10));
      expect(result.current.rawFiles).toEqual(files);
      expect(result.current.isLoadingStatus).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(DEFAULT_QUERY_TIMEOUT_MS + 10));
      expect(result.current.rawFiles).toEqual(files);
      expect(result.current.error).toBeNull();
      expect(result.current.svnDetailsError).toMatchObject({ name: 'QueryTimeoutError' });

      await act(async () => {
        await result.current.retrySvnDetails();
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(result.current.svnDetailsError).toBeNull();
      expect(getDirectoryMetadata).toHaveBeenCalledTimes(2);
      expect(listDirectory).toHaveBeenCalledTimes(1);
      expect(getStatus).not.toHaveBeenCalled();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('keeps repository info and files available when the shallow scan fails', async () => {
    const files = [{ path: '/repo/file.txt', name: 'file.txt', isDirectory: false }];
    const status = { directStatus: {}, allEntries: [] };
    listDirectory.mockResolvedValue(files);
    getDirectoryMetadata.mockResolvedValue({ isVersioned: true, parentPath: '/' });
    getStatus.mockRejectedValueOnce(new Error('Status scan failed')).mockResolvedValueOnce(status);
    getDeepStatus.mockResolvedValue(status);
    const { result } = renderHook(() => useFileExplorerDirectoryData('/repo'), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.svnDetailsError?.message).toBe('Status scan failed'));
    expect(result.current.rawFiles).toEqual(files);
    expect(result.current.error).toBeNull();
    expect(result.current.isVersioned).toBe(true);
    expect(result.current.parentPath).toBe('/');
    await act(async () => {
      await result.current.retrySvnDetails();
    });
    await waitFor(() => expect(result.current.statusData).toEqual(status));
    expect(getDirectoryMetadata).toHaveBeenCalledTimes(1);
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('does not run checkout-only reads against a folder navigated to from a checkout', async () => {
    // The previous folder's checkout status must never enable SVN reads for the new path.
    listDirectory.mockResolvedValue([{ path: '/plain/a.txt', name: 'a.txt', isDirectory: false }]);
    getDirectoryMetadata.mockImplementation(async (requested: string) =>
      requested === '/repo'
        ? { isVersioned: true, parentPath: '/', svnInfo: null }
        : { isVersioned: false, parentPath: '/', svnInfo: null }
    );
    getDeepStatus.mockResolvedValue([]);
    childCommits.mockResolvedValue({});

    const { rerender } = renderHook(
      ({ path }: { path: string }) => useFileExplorerDirectoryData(path),
      {
        wrapper: createWrapper(),
        initialProps: { path: '/repo' },
      }
    );

    await waitFor(() => expect(getDeepStatus).toHaveBeenCalledWith('/repo'));

    rerender({ path: '/plain' });

    await waitFor(() => expect(getDirectoryMetadata).toHaveBeenCalledWith('/plain', true));
    await waitFor(() => expect(getDeepStatus).toHaveBeenCalledTimes(1));

    expect(getDeepStatus).not.toHaveBeenCalledWith('/plain');
    expect(getStatus).not.toHaveBeenCalledWith('/plain');
    expect(childCommits).not.toHaveBeenCalledWith('/plain');
  });

  it('shows the last recursive result while the live scan is pending and replaces it on success', async () => {
    const path = 'C:/repo';
    const changed = { path: 'Clients/nested/file.txt', status: 'M', isDirectory: false };
    listDirectory.mockResolvedValue([
      { name: 'Clients', path: 'C:/repo/Clients', isDirectory: true },
    ]);
    getDirectoryMetadata.mockResolvedValue({ isVersioned: true });
    getCachedStatus.mockResolvedValue({ data: { path, entries: [changed] } });
    const live = { directStatus: {}, allEntries: [] };
    let finishScan!: (result: typeof live) => void;
    getDeepStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        finishScan = resolve;
      })
    );
    const { result } = renderHook(() => useFileExplorerDirectoryData(path), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isShowingCachedDeepStatus).toBe(true));
    expect(result.current.isLoadingDeep).toBe(true);
    expect(result.current.deepStatusData?.allEntries).toEqual([
      expect.objectContaining({ fullPath: 'C:/repo/Clients/nested/file.txt', status: 'M' }),
    ]);
    await act(async () => finishScan(live));
    await waitFor(() => expect(result.current.deepStatusData).toEqual(live));
    expect(result.current.isShowingCachedDeepStatus).toBe(false);
  });

  it('keeps a recursive scan running beyond the ordinary query deadline', async () => {
    vi.useFakeTimers();
    const path = '/repo';
    const live = { directStatus: {}, allEntries: [] };
    getDeepStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => setTimeout(() => resolve(live), DEFAULT_QUERY_TIMEOUT_MS + 100))
    );
    const { result, unmount } = renderHook(() => useFileExplorerDirectoryData(path), {
      wrapper: createWrapper(false, (client) => {
        client.setQueryData(fsListDirectory(path), []);
        client.setQueryData(fsGetDirectoryMetadata(path, false), { isVersioned: true });
      }),
    });

    try {
      expect(getDeepStatus).toHaveBeenCalledWith(path);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEFAULT_QUERY_TIMEOUT_MS + 1);
      });
      expect(result.current.isLoadingDeep).toBe(true);
      expect(result.current.deepStatusError).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(result.current.deepStatusData).toEqual(live);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('does not request metadata or deep status for the drives root', async () => {
    listDirectory.mockResolvedValue([]);

    const { result } = renderHook(() => useFileExplorerDirectoryData('DRIVES://'), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isLoadingFiles).toBe(false));

    expect(result.current.isVersioned).toBe(false);
    expect(result.current.parentPath).toBeNull();
    expect(getDirectoryMetadata).not.toHaveBeenCalled();
    expect(getDeepStatus).not.toHaveBeenCalled();
  });
});
