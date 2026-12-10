import { beforeEach, describe, expect, it, vi } from 'vitest';

const runSvn = vi.hoisted(() => vi.fn());
vi.mock('../svn-executor', () => ({ runSvn }));

import { cancelAffectedPathCount, countAffectedPaths } from '../svn-affected-count';

const url = 'https://svn.example.com/repo';
const entry = '<entry kind="file"><name>sample</name></entry>';

beforeEach(() => {
  runSvn.mockReset();
});

describe('countAffectedPaths', () => {
  it('counts complete XML entries across stream chunks without retaining stdout', async () => {
    runSvn.mockImplementation(async (_args, { onStdout }) => {
      onStdout('<lists><list><ent');
      onStdout(`ry kind="dir"><name>dir</name></entry>${entry}</list></lists>`);
    });
    await expect(countAffectedPaths(url, '9')).resolves.toEqual({
      descendants: 2,
      complete: true,
    });
    expect(runSvn).toHaveBeenCalledWith(
      ['list', '--xml', '--depth', 'infinity', '-r', '9', '--', url],
      expect.objectContaining({ maxStdoutBytes: 0 })
    );
  });

  it('aborts the command after the entry cap and returns a lower bound', async () => {
    runSvn.mockImplementation(async (_args, { onStdout, signal }) => {
      onStdout(`<lists><list>${entry.repeat(1001)}`);
      expect(signal.aborted).toBe(true);
      throw new Error('SVN operation cancelled');
    });
    await expect(countAffectedPaths(url, 'HEAD')).resolves.toEqual({
      descendants: 1000,
      complete: false,
    });
  });

  it('cancels an active command by request ID without returning a partial count', async () => {
    runSvn.mockImplementation(
      (_args, { signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        )
    );
    const request = countAffectedPaths(url, 'HEAD', 'affected-1');
    expect(cancelAffectedPathCount('affected-1')).toBe(true);
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelAffectedPathCount('affected-1')).toBe(false);
  });
});
