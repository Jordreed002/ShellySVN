// @vitest-environment node

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runResolvedSvn, type RunSvnResult } from '../../services/svn-runner';
import { runWorkingCopyHealth } from '../svn-health';

vi.mock('../../services/svn-runner', () => ({ runResolvedSvn: vi.fn() }));

const command = vi.mocked(runResolvedSvn);

function output(stdout: string, stdoutTruncated = false): RunSvnResult {
  return { stdout, stdoutTruncated, stderr: '', stderrTruncated: false, code: 0 };
}

describe('working-copy health worker', () => {
  let dirPath: string;

  beforeEach(async () => {
    dirPath = await mkdtemp(join(tmpdir(), 'shelly-health-worker-'));
    command.mockReset();
  });

  afterEach(async () => {
    await rm(dirPath, { recursive: true, force: true });
  });

  function run(signal = new AbortController().signal) {
    return runWorkingCopyHealth({ dirPath, svnCommand: 'svn', context: { sslVerify: true } }, signal);
  }

  it('streams more than 125,000 revisions and retains only affected path samples', async () => {
    const statusEntries = Array.from(
      { length: 101 },
      (_, index) => `<entry path="file-${index}"><wc-status item="missing"/></entry>`
    ).join('');
    command.mockImplementation(async ([name], options) => {
      if (name === 'status') {
        return output(`<status><target path=".">${statusEntries}</target></status>`);
      }
      expect(options.maxStdoutBytes).toBe(0);
      options.onStdout?.('<info><entry revi');
      options.onStdout?.('sion="10"><commit revision="1"/></entry>');
      for (let index = 0; index < 130; index += 1) {
        options.onStdout?.('<entry revision="11"/>'.repeat(1_000));
      }
      options.onStdout?.('<entry revision="12"/><entry revision="Resource is not under version control."/></info>');
      return output('', true);
    });

    const report = await run();

    expect(report).toMatchObject({ minimumRevision: 10, maximumRevision: 12 });
    expect(report.issues).toContainEqual(expect.objectContaining({ kind: 'mixed-revisions' }));
    const missing = report.issues.find((issue) => issue.kind === 'missing');
    expect(missing?.affectedPathCount).toBe(101);
    expect(missing?.paths).toHaveLength(100);
  });

  it('fails explicitly when the status capture was truncated and cancels the other probe', async () => {
    const infoCancelled = vi.fn();
    command.mockImplementation(async ([name], options) => {
      if (name === 'status') return output('<status><target path="."/></status>', true);
      return new Promise((_, reject) => {
        options.signal?.addEventListener('abort', () => {
          infoCancelled();
          reject(new Error('info cancelled'));
        }, { once: true });
      });
    });

    await expect(run()).rejects.toThrow('SVN status exceeded the working-copy health scan output limit');
    expect(infoCancelled).toHaveBeenCalledOnce();
  });

  it('rejects incomplete info XML instead of presenting a partial revision range', async () => {
    command.mockImplementation(async ([name], options) => {
      if (name === 'status') return output('<status><target path="."/></status>');
      options.onStdout?.('<info><entry revision="10"/>');
      return output('', true);
    });

    await expect(run()).rejects.toThrow('SVN returned an invalid working-copy info response');
  });
});
