import { useQuery } from '@tanstack/react-query';
import type { SvnStatusResult } from '@shared/types';

export function useLocalStatusSnapshot(path: string, enabled: boolean) {
  return useQuery({
    queryKey: ['svnCache:localStatus', path],
    queryFn: async () => (await window.api.svnCache?.get<SvnStatusResult>('status', path)) ?? null,
    enabled: enabled && !!path,
    retry: false,
  }).data;
}
