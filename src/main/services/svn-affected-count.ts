import type { SvnAffectedPathCount } from '@shared/types';
import { SaxesParser } from 'saxes';
import { requireSvnRevision } from '../utils/svn-revision';
import { withSvnTargets } from '../utils/svn-targets';
import { normalizeRepoUrl, parseRepoUrlIdentity } from '../utils/svn-url';
import { runSvn } from './svn-executor';

const MAX_COUNT_ENTRIES = 1_000;
const MAX_COUNT_OUTPUT_BYTES = 512 * 1024;
const COUNT_TIMEOUT_MS = 5_000;
const activeCounts = new Map<string, AbortController>();

export function cancelAffectedPathCount(jobId: string): boolean {
  const request = activeCounts.get(jobId);
  request?.abort();
  return request !== undefined;
}

/** Count complete entries from a bounded XML stream without constructing a listing. */
export async function countAffectedPaths(
  url: string,
  revision: string,
  jobId?: string
): Promise<SvnAffectedPathCount> {
  if (!parseRepoUrlIdentity(url)) throw new Error('An SVN repository URL is required');
  const target = normalizeRepoUrl(url);
  const args = withSvnTargets(
    ['list', '--xml', '--depth', 'infinity', '-r', requireSvnRevision(revision, 'list revision')],
    [target]
  );
  if (jobId && activeCounts.has(jobId)) throw new Error('Affected-path count is already running');

  const request = new AbortController();
  const budget = new AbortController();
  const timeout = AbortSignal.timeout(COUNT_TIMEOUT_MS);
  const signal = AbortSignal.any([request.signal, budget.signal, timeout]);
  const parser = new SaxesParser();
  const tags: string[] = [];
  let bytes = 0;
  let descendants = 0;
  let capped = false;
  let parseFailure: unknown;
  const limitReached = new Error('Affected-path count reached its limit');
  const invalidXml = () => new Error('SVN returned an invalid repository listing');
  parser.on('error', () => {
    throw invalidXml();
  });
  parser.on('doctype', () => {
    throw invalidXml();
  });
  parser.on('opentag', ({ name }) => {
    tags.push(name);
    if (tags.length > 24 || (tags.length === 1 && name !== 'lists')) throw invalidXml();
  });
  parser.on('closetag', ({ name }) => {
    if (name === 'entry' && tags.length === 3 && tags[1] === 'list') {
      if (descendants >= MAX_COUNT_ENTRIES) throw limitReached;
      descendants += 1;
    }
    tags.pop();
  });

  if (jobId) activeCounts.set(jobId, request);
  try {
    await runSvn(args, {
      signal,
      maxStdoutBytes: 0,
      maxStderrBytes: 64 * 1024,
      onStdout(chunk) {
        if (signal.aborted) return;
        try {
          bytes += Buffer.byteLength(chunk);
          if (bytes > MAX_COUNT_OUTPUT_BYTES) throw limitReached;
          parser.write(chunk);
        } catch (error) {
          if (error === limitReached) capped = true;
          else parseFailure = error;
          budget.abort();
        }
      },
    });
    request.signal.throwIfAborted();
    if (parseFailure) throw parseFailure;
    if (capped || timeout.aborted) return { descendants, complete: false };
    parser.close();
    return { descendants, complete: true };
  } catch (error) {
    request.signal.throwIfAborted();
    if (parseFailure) throw parseFailure;
    if (capped || timeout.aborted) return { descendants, complete: false };
    throw error;
  } finally {
    if (jobId) activeCounts.delete(jobId);
  }
}
