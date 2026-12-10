import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { SvnStatusResult } from '@shared/types';
import { ModificationsView } from '../ModificationsView';

it('opens immediately and shows saved modifications until the live SVN scan finishes', async () => {
  const path = '/wc';
  let finishScan!: (result: SvnStatusResult) => void;
  const status = vi.fn(
    () =>
      new Promise<SvnStatusResult>((resolve) => {
        finishScan = resolve;
      })
  );
  const get = vi.fn().mockResolvedValue({
    data: {
      path,
      entries: [{ path: '/wc/nested/changed.txt', status: 'M', isDirectory: false }],
    },
  });
  vi.stubGlobal('api', { svn: { status }, svnCache: { get } });
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <ModificationsView
        path={path}
        onClose={vi.fn()}
        onDiff={vi.fn()}
        onLog={vi.fn()}
        onReveal={vi.fn()}
        onResolve={vi.fn()}
      />
    </QueryClientProvider>
  );

  try {
    const dialog = within(screen.getByRole('dialog', { name: 'Check for modifications' }));
    expect(dialog.getByText(/Reading working-copy status/)).toBeTruthy();
    expect(await dialog.findByRole('button', { name: 'Modified 1' })).toBeTruthy();
    expect(dialog.getByText(/Showing the last scan/)).toBeTruthy();
    expect(status).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith('status', path);

    await act(async () => finishScan({ path, revision: 0, entries: [] }));
    expect(await dialog.findByText('Working copy is clean')).toBeTruthy();
  } finally {
    view.unmount();
    client.clear();
    vi.unstubAllGlobals();
  }
});
