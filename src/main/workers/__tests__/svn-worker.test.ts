// @vitest-environment node

import { chmod, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { normalizeStatusPath } from '@shared/svn-status-folders';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkerPool } from '../WorkerPool';
import type { LogPayload, StatusPayload } from '../types';

let tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shellysvn-svn-worker-test-'));
  tempDirs.push(dir);
  return dir;
}

async function createFakeSvnCommand(scriptBody: string): Promise<string> {
  const dir = await createTempDir();
  const scriptPath = join(dir, 'fake-svn.cjs');
  await writeFile(scriptPath, scriptBody);

  if (process.platform === 'win32') {
    const commandPath = join(dir, 'fake-svn.cmd');
    await writeFile(commandPath, `@echo off\r\n"${process.execPath}" "%~dp0fake-svn.cjs" %*\r\n`);
    return commandPath;
  }

  const commandPath = join(dir, 'fake-svn');
  await writeFile(commandPath, `#!/bin/sh\nexec "${process.execPath}" "$0.cjs" "$@"\n`);
  await chmod(commandPath, 0o755);
  return commandPath;
}

function makeStatusPayload(dirPath: string, svnCommand: string): StatusPayload {
  return {
    dirPath,
    svnCommand,
    context: {
      proxySettings: {
        enabled: false,
        host: '',
        port: 0,
        username: '',
        password: '',
        bypassForLocal: true,
      },
      connectionTimeout: 0,
      sslVerify: true,
      clientCertificatePath: '',
      svnConfigPath: '',
    },
  };
}

afterEach(async () => {
  const dirs = tempDirs;
  tempDirs = [];
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('svn worker', () => {
  it('runs both working-copy health probes in the worker and returns a compact report', async () => {
    const workingCopy = await createTempDir();
    const svnCommand = await createFakeSvnCommand(`
      const xml = process.argv[2] === 'status'
        ? '<status><target path="."><entry path="missing.txt"><wc-status item="missing"/></entry></target></status>'
        : '<info><entry revision="12"/><entry revision="14"/></info>';
      process.stdout.write(xml);
    `);
    const pool = new WorkerPool({ maxWorkers: 1 });
    try {
      const report = await pool.run(
        'svn:workingCopyHealth',
        makeStatusPayload(workingCopy, svnCommand),
        { timeoutMs: 10_000 }
      );
      expect(report).toMatchObject({
        minimumRevision: 12,
        maximumRevision: 14,
        counts: { changes: 1 },
      });
      expect(report.issues).toContainEqual(
        expect.objectContaining({ kind: 'missing', paths: [join(workingCopy, 'missing.txt')] })
      );
    } finally {
      await pool.shutdown();
    }
  });

  it('parses listing XML and constructs encoded child URLs in the actual worker', async () => {
    const pool = new WorkerPool({ maxWorkers: 1 });
    const rootUrl = 'svn://svn.example.test/repo';
    const xml = `<lists><list path="${rootUrl}">
      <entry kind="dir"><name>Répo Dir</name><commit revision="12"><author>alice</author></commit></entry>
      <entry kind="file"><name>a%20b.txt</name><size>3</size><commit revision="13"><author>bob</author></commit></entry>
    </list></lists>`;
    try {
      const result = await pool.run('svn:parseList', { xml, rootUrl }, { timeoutMs: 10_000 });
      expect(result.path).toBe(rootUrl);
      expect(result.entries.map(({ name, path, url }) => ({ name, path, url }))).toEqual([
        { name: 'Répo Dir', path: `${rootUrl}/R%C3%A9po%20Dir`, url: `${rootUrl}/R%C3%A9po%20Dir` },
        { name: 'a%20b.txt', path: `${rootUrl}/a%2520b.txt`, url: `${rootUrl}/a%2520b.txt` },
      ]);
    } finally {
      await pool.shutdown();
    }
  });

  it('returns both status formats from one recursive scan in the actual worker', async () => {
    const workingCopy = await createTempDir();
    const changedPath = join(workingCopy, 'changed.txt');
    const addedPath = join(workingCopy, 'added.txt');
    const childPath = join(workingCopy, 'child');
    const missingPath = join(childPath, 'deeper', 'missing.txt');
    const unversionedPath = join(childPath, 'unversioned.txt');
    const svnCommand = await createFakeSvnCommand(`
process.stdout.write(${JSON.stringify(`<?xml version="1.0" encoding="UTF-8"?>
<status>
  <target path="${workingCopy}">
    <entry path="${changedPath}">
      <wc-status item="normal" props="modified" revision="12">
        <commit revision="34">
          <author>alice</author>
        </commit>
      </wc-status>
    </entry>
    <entry path="${missingPath}">
      <wc-status item="missing" props="none" revision="12"/>
    </entry>
    <entry path="${unversionedPath}">
      <wc-status item="unversioned" props="none"/>
    </entry>
  </target>
  <changelist name="review">
    <entry path="${addedPath}">
      <wc-status item="added" props="none" revision="12"/>
    </entry>
  </changelist>
</status>`)});
`);
    const pool = new WorkerPool({ maxWorkers: 1 });

    try {
      await expect(
        pool.run('svn:deepStatus', makeStatusPayload(workingCopy, svnCommand), {
          id: 'actual-worker-status-shape',
        })
      ).resolves.toMatchObject({
        directStatus: {
          [basename(changedPath)]: {
            status: 'M',
            revision: 34,
            author: 'alice',
          },
          [basename(addedPath)]: { status: 'A', revision: 12 },
        },
        allEntries: [
          {
            status: 'M',
            revision: 34,
            author: 'alice',
            fullPath: changedPath,
          },
          { status: '!', revision: 12, fullPath: missingPath },
          { status: '?', fullPath: unversionedPath },
          { status: 'A', revision: 12, fullPath: addedPath },
        ],
        folderSummaries: {
          [normalizeStatusPath(childPath)]: { status: '!', changeCount: 1 },
        },
        summary: { changes: 3, hasMissing: true, problems: { missing: 1 } },
        estimatedBytes: expect.any(Number),
        workingCopy: {
          entries: [
            { path: changedPath, status: ' ', propsStatus: 'M' },
            { path: missingPath, status: '!' },
            { path: unversionedPath, status: '?' },
            { path: addedPath, status: 'A', changelist: 'review' },
          ],
        },
      });
    } finally {
      await pool.shutdown();
    }
  });

  it('returns Unicode path warnings in both recursive status projections', async () => {
    const workingCopy = await createTempDir();
    const expected = join(workingCopy, 'caf\u00e9.txt');
    const onDisk = join(workingCopy, 'cafe\u0301.txt');
    await writeFile(onDisk, '');
    const svnCommand = await createFakeSvnCommand(`
process.stdout.write(${JSON.stringify(`<status><target path="${workingCopy}">
  <entry path="${expected}"><wc-status item="missing" props="none"/></entry>
</target></status>`)});
`);
    const pool = new WorkerPool({ maxWorkers: 1 });

    try {
      const result = await pool.run('svn:deepStatus', makeStatusPayload(workingCopy, svnCommand));
      const warnings = {
        normalizationMismatches: [{ expected, onDisk, expectedForm: 'NFC', onDiskForm: 'NFD' }],
        caseCollisions: [],
      };
      expect(result.unicodeWarnings).toEqual(warnings);
      expect(result.workingCopy.unicodeWarnings).toEqual(warnings);
    } finally {
      await pool.shutdown();
    }
  });

  it('redacts secret values from actual worker command failures', async () => {
    const workingCopy = await createTempDir();
    const svnCommand = await createFakeSvnCommand(`
process.stderr.write('svn failed password=hunter2 token=abc123\\n');
process.exit(1);
`);
    const pool = new WorkerPool({ maxWorkers: 1 });

    try {
      let error: Error | null = null;
      try {
        await pool.run('svn:fsStatus', makeStatusPayload(workingCopy, svnCommand), {
          id: 'actual-worker-redaction',
        });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }

      expect(error?.message).toContain('password=[REDACTED]');
      expect(error?.message).toContain('token=[REDACTED]');
      expect(error?.message).not.toContain('hunter2');
      expect(error?.message).not.toContain('abc123');
    } finally {
      await pool.shutdown();
    }
  });

  it('builds advanced log arguments and preserves custom revision properties', async () => {
    const workingCopy = await createTempDir();
    const expectedArgs = [
      'log',
      '--xml',
      '-v',
      '-l',
      '25',
      '-r',
      '10:20',
      '--use-merge-history',
      '--stop-on-copy',
      '--with-revprop',
      'review:status',
      '--non-interactive',
      '--',
      workingCopy,
    ];
    const svnCommand = await createFakeSvnCommand(`
const actual = process.argv.slice(2);
const expected = ${JSON.stringify(expectedArgs)};
if (JSON.stringify(actual) !== JSON.stringify(expected)) {
  process.stderr.write('Unexpected arguments: ' + JSON.stringify(actual));
  process.exit(2);
}
process.stdout.write(${JSON.stringify(`<?xml version="1.0" encoding="UTF-8"?>
<log>
  <logentry revision="20">
    <author>alice</author>
    <date>2026-07-23T10:00:00.000000Z</date>
    <msg>Reviewed change</msg>
    <revprops><property name="review:status">approved</property></revprops>
  </logentry>
</log>`)});
`);
    const payload: LogPayload = {
      path: workingCopy,
      limit: 25,
      startRev: 10,
      endRev: 20,
      useMergeHistory: true,
      stopOnCopy: true,
      strictNodeHistory: true,
      revisionProperties: ['review:status'],
      svnCommand,
      context: {
        proxySettings: {
          enabled: false,
          host: '',
          port: 0,
          username: '',
          password: '',
          bypassForLocal: true,
        },
        connectionTimeout: 0,
        sslVerify: true,
        clientCertificatePath: '',
        svnConfigPath: '',
      },
    };
    const pool = new WorkerPool({ maxWorkers: 1 });

    try {
      const result = await pool.run('svn:log', payload, { id: 'advanced-log-options' });
      expect(result).toEqual(
        expect.objectContaining({
          entries: [
            expect.objectContaining({
              revision: 20,
              revisionProperties: { 'review:status': 'approved' },
            }),
          ],
        })
      );
    } finally {
      await pool.shutdown();
    }
  });

  it('reads HEAD history in the worker and peg-escapes local log targets', async () => {
    const workingCopy = await createTempDir();
    const pegTarget = join(workingCopy, 'pic@2.png');
    const expectedArgs = [
      'log',
      '--xml',
      '-v',
      '-l',
      '5',
      '-r',
      'HEAD:0',
      '--non-interactive',
      '--',
      `${pegTarget}@`,
    ];
    const svnCommand = await createFakeSvnCommand(`
const actual = process.argv.slice(2);
const expected = ${JSON.stringify(expectedArgs)};
if (JSON.stringify(actual) !== JSON.stringify(expected)) {
  process.stderr.write('Unexpected arguments: ' + JSON.stringify(actual));
  process.exit(2);
}
process.stdout.write('<?xml version="1.0" encoding="UTF-8"?><log></log>');
`);
    const payload: LogPayload = {
      path: pegTarget,
      limit: 5,
      svnCommand,
      context: {
        proxySettings: {
          enabled: false,
          host: '',
          port: 0,
          username: '',
          password: '',
          bypassForLocal: true,
        },
        connectionTimeout: 0,
        sslVerify: true,
        clientCertificatePath: '',
        svnConfigPath: '',
      },
    };
    const pool = new WorkerPool({ maxWorkers: 1 });

    try {
      await expect(pool.run('svn:log', payload, { id: 'peg-escaped-log-target' })).resolves.toEqual(
        expect.objectContaining({ entries: [] })
      );
    } finally {
      await pool.shutdown();
    }
  });
});
