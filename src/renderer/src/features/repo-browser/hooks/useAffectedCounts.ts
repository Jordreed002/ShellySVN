/**
 * Affected-path counts start with the loaded tree and probe a bounded number
 * of unloaded subtrees. Partial counts remain lower bounds.
 */

import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { SvnAffectedPathCount } from '@shared/types';
import { svnReadCancellation } from '@renderer/lib/queryTimeout';

import { computeAffectedCounts, type AffectedCounts, type RemoteOpItem } from '../lib/remoteOps';
import { joinRepoUrl, pegToRevisionArg, REPO_BROWSER_QUERY_ROOT } from './queryKeys';
import type { PegRevision, RepoEntry } from '../types';

export interface UseAffectedCountsOptions {
  /** Repository root URL; unloaded directories are listed beneath it. */
  rootUrl: string;
  /** Applied while counting, so a pegged view counts the pegged tree. */
  peg?: PegRevision;
  /** Children keyed by repository-relative parent path (`undefined` = not listed). */
  childrenByPath?: Readonly<Record<string, RepoEntry[] | undefined>>;
  /** Server-side child counts from earlier `svn list` calls. */
  childCountByPath?: Readonly<Record<string, number | undefined>>;
  /** Injection seam for tests. */
  countFn?: (url: string, revision: string, signal: AbortSignal) => Promise<SvnAffectedPathCount>;
}

export interface UseAffectedCountsResult {
  counts: AffectedCounts;
  /** True while unloaded directories are being counted on the server. */
  isCounting: boolean;
}

function affectedCountsQueryKey(rootUrl: string, path: string, revision: string) {
  return [REPO_BROWSER_QUERY_ROOT, 'affected-count', rootUrl, path, revision] as const;
}

const MAX_AFFECTED_COUNT_PROBES = 4;

export function useAffectedCounts(
  items: readonly RemoteOpItem[],
  { rootUrl, peg, childrenByPath, childCountByPath, countFn }: UseAffectedCountsOptions
): UseAffectedCountsResult {
  const revision = pegToRevisionArg(peg ?? { kind: 'head' });

  const { base, unloadedPaths } = useMemo(() => {
    const unloadedPaths: string[] = [];
    const base = computeAffectedCounts(items, { childrenByPath, childCountByPath }, (path) =>
      unloadedPaths.push(path)
    );
    return { base, unloadedPaths };
  }, [items, childrenByPath, childCountByPath]);

  const unloadedDirs = useMemo(
    () =>
      unloadedPaths
        // An opaque count may contain already selected or counted descendants.
        // Leave it unresolved if a selection overlaps the subtree.
        .filter((path) =>
          items.every((item) => item.path === path || !item.path.startsWith(path ? `${path}/` : ''))
        )
        .slice(0, MAX_AFFECTED_COUNT_PROBES),
    [items, unloadedPaths]
  );

  const queries = useQueries({
    queries: unloadedDirs.map((path) => ({
      queryKey: affectedCountsQueryKey(rootUrl, path, revision),
      queryFn: ({ signal }): Promise<SvnAffectedPathCount> => {
        const url = joinRepoUrl(rootUrl, path);
        return countFn
          ? countFn(url, revision, signal)
          : window.api.svn.countAffectedPaths(url, revision, svnReadCancellation(signal));
      },
      staleTime: 30_000,
      retry: false,
    })),
  });

  const lazyCounts = useMemo(() => {
    let descendants = 0;
    let resolved = 0;
    let pending = false;
    for (const query of queries) {
      if (query.isFetching) pending = true;
      const count = query.data;
      if (count) {
        descendants += count.descendants;
        if (count.complete) resolved += 1;
      }
    }
    return { descendants, resolved, pending };
  }, [queries]);

  /*
   * Partial, failed, pending and unprobed directories keep the lower-bound wording.
   */
  const counts: AffectedCounts = useMemo(() => {
    const unresolved = Math.max(0, base.unloadedDirs - lazyCounts.resolved);
    return {
      direct: base.direct,
      knownDescendants: base.knownDescendants + lazyCounts.descendants,
      unloadedDirs: unresolved,
    };
  }, [base, lazyCounts]);

  const isCounting = lazyCounts.pending;

  return { counts, isCounting };
}
