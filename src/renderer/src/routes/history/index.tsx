import { createFileRoute } from '@tanstack/react-router';
import { RouteErrorBoundary } from '@renderer/components/ErrorBoundary';
import { HistorySurface } from '@renderer/components/history/HistorySurface';

export const Route = createFileRoute('/history/')({
  component: () => (
    <RouteErrorBoundary routeName="History">
      <HistorySurface />
    </RouteErrorBoundary>
  ),
  validateSearch: (search: Record<string, unknown>) => {
    return {
      path: (search.path as string) || '/',
    };
  },
});
