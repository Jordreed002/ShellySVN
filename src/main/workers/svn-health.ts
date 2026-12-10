import type {
  SvnStatusEntry,
  WorkingCopyHealthIssue,
  WorkingCopyHealthReport,
  WorkingCopyHealthSeverity,
} from '@shared/types';
import { parseSvnStatusXml, SVN_XML_LIMITS } from '@shared/svn-parsers';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { SaxesParser } from 'saxes';
import { runResolvedSvn } from '../services/svn-runner';
import { withSvnTargets } from '../utils/svn-targets';
import { containedWorkingCopyPath } from '../utils/working-copy-path';
import type { WorkerJobPayloadMap } from './types';

const LARGE_LOCAL_FILE_BYTES = 50 * 1024 * 1024;
const MAX_LOCAL_FILES_TO_STAT = 500;
const MAX_DIRECTORIES_TO_SCAN = 5_000;
const MAX_ISSUE_PATHS = 100;
const MAX_STATUS_BYTES = 32 * 1024 * 1024;
const MAX_INFO_BYTES = 512 * 1024 * 1024;

interface RevisionRange {
  minimumRevision: number | null;
  maximumRevision: number | null;
}

/** Only entry revisions describe the working copy. Commit revisions describe history. */
function createRevisionRangeParser() {
  let minimumRevision: number | null = null;
  let maximumRevision: number | null = null;
  let depth = 0;
  let bytes = 0;
  const parser = new SaxesParser();
  parser.on('error', (cause) => {
    throw new Error('SVN returned an invalid working-copy info response.', { cause });
  });
  parser.on('doctype', () => {
    throw new Error('SVN returned an unexpected working-copy info document type.');
  });
  parser.on('opentag', ({ name, attributes }) => {
    depth += 1;
    if (depth > SVN_XML_LIMITS.maxDepth || (depth === 1 && name !== 'info')) {
      throw new Error('SVN returned an invalid working-copy info response.');
    }
    if (depth !== 2 || name !== 'entry' || !/^\d+$/.test(attributes.revision ?? '')) return;
    const revision = Number(attributes.revision);
    if (!Number.isSafeInteger(revision)) return;
    minimumRevision = minimumRevision === null ? revision : Math.min(minimumRevision, revision);
    maximumRevision = maximumRevision === null ? revision : Math.max(maximumRevision, revision);
  });
  parser.on('closetag', () => {
    depth -= 1;
  });

  return {
    write(chunk: string) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_INFO_BYTES) {
        throw new Error('SVN working-copy info exceeded the health scan output limit.');
      }
      parser.write(chunk);
    },
    finish(): RevisionRange {
      parser.close();
      return { minimumRevision, maximumRevision };
    },
  };
}

function issue(
  kind: WorkingCopyHealthIssue['kind'],
  severity: WorkingCopyHealthSeverity,
  title: string,
  detail: string,
  paths: string[]
): WorkingCopyHealthIssue {
  return {
    id: kind,
    kind,
    severity,
    title,
    detail,
    paths: paths.slice(0, MAX_ISSUE_PATHS),
    affectedPathCount: paths.length,
  };
}

function deriveWorkingCopyHealth(
  workingCopyPath: string,
  entries: SvnStatusEntry[],
  { minimumRevision, maximumRevision }: RevisionRange,
  largeLocalFiles: Array<{ path: string; ignored: boolean }> = [],
  nestedWorkingCopies: string[] = []
): WorkingCopyHealthReport {
  const pathsFor = (predicate: (entry: SvnStatusEntry) => boolean) =>
    entries.filter(predicate).map((entry) => entry.path);
  const conflicts = pathsFor((entry) => entry.status === 'C');
  const missing = pathsFor((entry) => entry.status === '!');
  const obstructed = pathsFor((entry) => entry.status === '~');
  const switched = pathsFor((entry) => entry.switched === true);
  const externals = pathsFor((entry) => entry.status === 'X');
  const localLocks = pathsFor((entry) => entry.lock !== undefined);
  const unversioned = pathsFor((entry) => entry.status === '?');
  const ignored = pathsFor((entry) => entry.status === 'I');
  const issues: WorkingCopyHealthIssue[] = [];

  if (conflicts.length)
    issues.push(
      issue(
        'conflict',
        'danger',
        'Unresolved conflicts',
        `${conflicts.length} path${conflicts.length === 1 ? '' : 's'} must be resolved.`,
        conflicts
      )
    );
  if (missing.length)
    issues.push(
      issue(
        'missing',
        'warning',
        'Missing versioned paths',
        `${missing.length} versioned path${missing.length === 1 ? ' is' : 's are'} absent locally.`,
        missing
      )
    );
  if (obstructed.length)
    issues.push(
      issue(
        'obstructed',
        'danger',
        'Obstructed working-copy paths',
        'Filesystem nodes do not match the repository node kind.',
        obstructed
      )
    );
  if (switched.length)
    issues.push(
      issue(
        'switched',
        'warning',
        'Switched paths',
        `${switched.length} path${switched.length === 1 ? ' points' : 's point'} at a different repository URL.`,
        switched
      )
    );
  if (externals.length)
    issues.push(
      issue(
        'external',
        'info',
        'SVN externals present',
        `${externals.length} external working cop${externals.length === 1 ? 'y is' : 'ies are'} managed separately.`,
        externals
      )
    );
  if (
    minimumRevision !== null &&
    maximumRevision !== null &&
    minimumRevision !== maximumRevision
  )
    issues.push(
      issue(
        'mixed-revisions',
        'warning',
        'Mixed working-copy revisions',
        `Nodes span r${minimumRevision}–r${maximumRevision}.`,
        []
      )
    );
  if (localLocks.length)
    issues.push(
      issue(
        'local-lock',
        'info',
        'Locally locked paths',
        `${localLocks.length} path${localLocks.length === 1 ? ' has' : 's have'} working-copy lock metadata.`,
        localLocks
      )
    );
  const largeUnversioned = largeLocalFiles.filter((file) => !file.ignored).map((file) => file.path);
  const largeIgnored = largeLocalFiles.filter((file) => file.ignored).map((file) => file.path);
  if (largeUnversioned.length)
    issues.push(
      issue(
        'large-unversioned',
        'warning',
        'Large unversioned files',
        'Large local files may be accidental build artifacts.',
        largeUnversioned
      )
    );
  if (largeIgnored.length)
    issues.push(
      issue(
        'large-ignored',
        'info',
        'Large ignored files',
        'Ignored files consume significant working-copy disk space.',
        largeIgnored
      )
    );
  if (nestedWorkingCopies.length)
    issues.push(
      issue(
        'nested-working-copy',
        'warning',
        'Nested working copies',
        'Nested SVN administrative roots can make parent operations incomplete or surprising.',
        nestedWorkingCopies
      )
    );

  return {
    workingCopyPath,
    scannedAt: new Date().toISOString(),
    minimumRevision,
    maximumRevision,
    counts: {
      changes: entries.filter((entry) => ![' ', 'I', 'X'].includes(entry.status)).length,
      conflicts: conflicts.length,
      switched: switched.length,
      externals: externals.length,
      unversioned: unversioned.length,
      ignored: ignored.length,
    },
    issues,
  };
}

async function findLargeLocalFiles(
  entries: SvnStatusEntry[]
): Promise<Array<{ path: string; ignored: boolean }>> {
  const candidates = entries
    .filter((entry) => entry.status === '?' || entry.status === 'I')
    .slice(0, MAX_LOCAL_FILES_TO_STAT);
  const results = await Promise.all(
    candidates.map(async (entry) => {
      try {
        // lstat deliberately avoids following a local symlink beyond the approved root.
        const metadata = await lstat(entry.path);
        return metadata.isFile() && metadata.size >= LARGE_LOCAL_FILE_BYTES
          ? { path: entry.path, ignored: entry.status === 'I' }
          : null;
      } catch {
        return null;
      }
    })
  );
  return results.filter((result): result is { path: string; ignored: boolean } => result !== null);
}

async function findNestedWorkingCopies(root: string, signal: AbortSignal): Promise<string[]> {
  const queue = [root];
  const found: string[] = [];
  for (let index = 0; index < queue.length && index < MAX_DIRECTORIES_TO_SCAN; index += 1) {
    signal.throwIfAborted();
    const directory = queue[index];
    let children;
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    if (
      directory !== root &&
      children.some((child) => child.isDirectory() && child.name === '.svn')
    ) {
      found.push(directory);
      continue;
    }
    for (const child of children) {
      if (queue.length >= MAX_DIRECTORIES_TO_SCAN) break;
      if (child.isDirectory() && child.name !== '.svn') queue.push(join(directory, child.name));
    }
  }
  return found;
}

export async function runWorkingCopyHealth(
  { dirPath, svnCommand, context }: WorkerJobPayloadMap['svn:workingCopyHealth'],
  parentSignal: AbortSignal
): Promise<WorkingCopyHealthReport> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, parentSignal]);
  const options = { svnCommand, context, cwd: dirPath, signal, maxStderrBytes: 64 * 1024 };
  const revisions = createRevisionRangeParser();
  let revisionError: unknown;

  const status = runResolvedSvn(
    withSvnTargets(['status', '--xml', '--no-ignore', '--depth', 'infinity'], [dirPath]),
    { ...options, maxStdoutBytes: MAX_STATUS_BYTES }
  ).then(({ stdout, stdoutTruncated }) => {
    if (stdoutTruncated) {
      throw new Error('SVN status exceeded the working-copy health scan output limit.');
    }
    if (!stdout.trimEnd().endsWith('</status>')) {
      throw new Error('SVN returned an invalid working-copy status response.');
    }
    const parsed = parseSvnStatusXml(stdout, dirPath);
    if (parsed.parseError) throw new Error('SVN returned an invalid working-copy status response.');
    return parsed.entries.filter((entry) => {
      const path = containedWorkingCopyPath(dirPath, entry.path);
      if (!path) return false;
      entry.path = path;
      return true;
    });
  });

  const info = runResolvedSvn(
    withSvnTargets(['info', '--xml', '--depth', 'infinity'], [dirPath]),
    {
      ...options,
      maxStdoutBytes: 0,
      onStdout(chunk) {
        if (signal.aborted) return;
        try {
          revisions.write(chunk);
        } catch (error) {
          revisionError = error;
          controller.abort();
        }
      },
    }
  ).then(() => {
    if (revisionError) throw revisionError;
    return revisions.finish();
  });

  const probes = [status, info, findNestedWorkingCopies(dirPath, signal)] as const;
  try {
    const [entries, range, nestedWorkingCopies] = await Promise.all(probes);
    signal.throwIfAborted();
    const largeLocalFiles = await findLargeLocalFiles(entries);
    signal.throwIfAborted();
    return deriveWorkingCopyHealth(dirPath, entries, range, largeLocalFiles, nestedWorkingCopies);
  } catch (error) {
    controller.abort();
    await Promise.allSettled(probes);
    throw revisionError ?? error;
  }
}
