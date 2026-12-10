import type { QueryClient } from '@tanstack/react-query';

import type { SvnMutationNotification } from '@shared/types';

function localPathKey(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const caseAdjusted = /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
  return caseAdjusted.replace(/\/+$/, '');
}

export function invalidateAfterSvnMutation(
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
  notification: SvnMutationNotification
): Promise<unknown> {
  const affectedPaths = notification.localPaths.map(localPathKey);
  const repositoryMutation = notification.repositoryUrls.length > 0;
  return queryClient.invalidateQueries({
    predicate: ({ queryKey }) => {
      const scope = String(queryKey[0] || '');
      const workingCopyQuery = scope === 'repo-browser' && queryKey[1] === 'wc';
      const path = queryKey[workingCopyQuery ? 3 : 1];
      const localQuery =
        scope.startsWith('svn:') ||
        scope.startsWith('sidebar:') ||
        scope.startsWith('fs:') ||
        scope === 'diagnostics' ||
        scope === 'working-copy-health' ||
        scope === 'repo-browser:shelves' ||
        scope === 'svnCache:localStatus' ||
        scope.startsWith('changelist-suggestions:') ||
        workingCopyQuery;
      if (localQuery && typeof path === 'string') {
        const target = localPathKey(path);
        if (
          affectedPaths.some(
            (affected) =>
              target === affected ||
              target.startsWith(`${affected}/`) ||
              affected.startsWith(`${target}/`)
          )
        ) {
          return true;
        }
      }
      return (
        repositoryMutation &&
        (scope === 'repo-browser' ||
          scope === 'repo:list' ||
          scope === 'branches' ||
          scope.startsWith('svn:list') ||
          scope === 'svn:info' ||
          scope === 'svn:log')
      );
    },
  });
}
