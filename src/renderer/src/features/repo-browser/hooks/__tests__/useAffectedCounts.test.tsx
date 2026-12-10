/**
 * The lazy completion of affected-path counts (#69): loaded tree data first,
 * bounded server counts for directories never listed, "at least"
 * wording while either is unresolved.
 */

import React, { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RepoEntry } from '../../types';
import { useAffectedCounts } from '../useAffectedCounts';
import type { RemoteOpItem } from '../../lib/remoteOps';

function entry(path: string, kind: 'file' | 'dir' = 'file'): RepoEntry {
  return {
    name: path.split('/').pop() ?? path,
    path,
    url: `https://svn.example.com/repo/${path}`,
    kind,
    revision: 1,
    author: 'dev',
    date: '2026-08-01T00:00:00Z',
  };
}

const ITEMS: RemoteOpItem[] = [
  { path: 'loaded', name: 'loaded', url: 'https://svn.example.com/repo/loaded', kind: 'dir' },
  { path: 'unloaded', name: 'unloaded', url: 'https://svn.example.com/repo/unloaded', kind: 'dir' },
];

const countFn = vi.fn();

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

beforeEach(() => {
  countFn.mockReset();
  countFn.mockImplementation(() => new Promise(() => undefined));
});

describe('useAffectedCounts', () => {
  it('counts loaded subtrees directly and leaves unloaded directories to the server', () => {
    const { result } = renderHook(
      () =>
        useAffectedCounts(ITEMS, {
          rootUrl: 'https://svn.example.com/repo',
          childrenByPath: { loaded: [entry('loaded/x.ts'), entry('loaded/y.ts')] },
          childCountByPath: { unloaded: 50 },
          countFn,
        }),
      { wrapper: createWrapper() }
    );

    // 2 known descendants from cache; `unloaded` pending on the server.
    expect(result.current.counts).toEqual({ direct: 2, knownDescendants: 2, unloadedDirs: 1 });
  });

  it('folds the lazy listing in and clears the counting state', async () => {
    countFn.mockResolvedValue({ descendants: 47, complete: true });

    const { result } = renderHook(
      () =>
        useAffectedCounts(ITEMS, {
          rootUrl: 'https://svn.example.com/repo',
          childrenByPath: { loaded: [entry('loaded/x.ts')] },
          countFn,
        }),
      { wrapper: createWrapper() }
    );

    await waitFor(() => expect(result.current.counts.unloadedDirs).toBe(0));
    expect(result.current.counts.knownDescendants).toBe(1 + 47);
    expect(result.current.isCounting).toBe(false);
    expect(countFn).toHaveBeenCalledWith(
      'https://svn.example.com/repo/unloaded',
      'HEAD',
      expect.any(AbortSignal)
    );
  });

  it('keeps the "at least" wording when the server cannot be reached', async () => {
    countFn.mockRejectedValue(new Error('E175002: connection refused'));

    const { result } = renderHook(
      () =>
        useAffectedCounts(ITEMS, {
          rootUrl: 'https://svn.example.com/repo',
          childrenByPath: { loaded: [entry('loaded/x.ts')] },
          countFn,
        }),
      { wrapper: createWrapper() }
    );

    await waitFor(() => expect(result.current.isCounting).toBe(false));
    expect(result.current.counts.unloadedDirs).toBe(1);
  });

  it('keeps capped counts as lower bounds and probes at most four folders', async () => {
    const dirs = Array.from({ length: 5 }, (_, index) => {
      const path = `dir${index}`;
      return {
        path,
        name: path,
        url: `https://svn.example.com/repo/${path}`,
        kind: 'dir' as const,
      };
    });
    countFn.mockResolvedValue({ descendants: 1000, complete: false });
    const { result } = renderHook(
      () => useAffectedCounts(dirs, { rootUrl: 'https://svn.example.com/repo', countFn }),
      { wrapper: createWrapper() }
    );

    await waitFor(() => expect(result.current.isCounting).toBe(false));
    expect(countFn).toHaveBeenCalledTimes(4);
    expect(result.current.counts).toEqual({ direct: 5, knownDescendants: 4000, unloadedDirs: 5 });
  });

  it('cancels a subtree probe when the dialog unmounts', async () => {
    const abort = vi.fn();
    countFn.mockImplementation((_url: string, _revision: string, signal: AbortSignal) => {
      signal.addEventListener('abort', abort);
      return new Promise(() => undefined);
    });
    const { unmount } = renderHook(
      () => useAffectedCounts([ITEMS[0]], { rootUrl: 'https://svn.example.com/repo', countFn }),
      { wrapper: createWrapper() }
    );
    await waitFor(() => expect(countFn).toHaveBeenCalledTimes(1));
    unmount();
    expect(abort).toHaveBeenCalledOnce();
  });
});
