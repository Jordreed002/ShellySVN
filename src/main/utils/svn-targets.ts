import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { debug } from './debug';

/**
 * Target escaping for every `svn` invocation that receives positional
 * targets (working-copy paths or repository URLs).
 *
 * Two argv-level ambiguities must be neutralized for every multi-target op:
 *
 * 1. Option-like targets — a file named `-file` or `--force` would otherwise
 *    be consumed as an svn option. `withSvnTargets` always inserts the `--`
 *    option terminator before the first target.
 * 2. Peg-revision syntax — svn splits every target at its last `@` and tries
 *    to read the tail as a peg revision (`name@rev`). A file named `pic@2.png`
 *    therefore needs an explicit empty peg appended (`pic@2.png@`), unless the
 *    tail already is the peg the caller intended (`trunk@42`) or the `@` can
 *    never form a peg tail (confined to a URL's `user@host` authority).
 */

export function validateSvnTargets(targets: string[], label = 'SVN target'): void {
  if (targets.length === 0) throw new Error(`At least one ${label.toLowerCase()} is required`);
  for (const target of targets) {
    if (!target.trim()) throw new Error(`${label} must not be empty`);
    if (/[\u0000\r\n]/.test(target))
      throw new Error(`${label} contains invalid control characters`);
  }
}

const SVN_URL_TARGET = /^(?:https?|svn(?:\+ssh)?|file):\/\//i;
// What svn accepts as an explicit peg/operative revision specifier. ASCII
// digits only — `\d` never matches non-ASCII decimal digits, so locale
// digit forms are rejected instead of silently changing meaning.
const PEG_REVISION = /^(?:\d+|HEAD|BASE|COMMITTED|PREV|\{[^{}\r\n]+\})$/i;

/**
 * End index (exclusive) of the authority component (`user@host:port`) of a
 * URL-shaped target, located with generic RFC 3986 syntax so the scan works
 * for every svn scheme — including ones `new URL` cannot parse.
 */
function urlAuthorityEnd(target: string): number {
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(target);
  if (!scheme) return -1;
  const authorityStart = scheme[0].length;
  const delimiter = target.slice(authorityStart).search(/[/?#]/);
  return delimiter === -1 ? target.length : authorityStart + delimiter;
}

/**
 * Append empty-peg escapes so no `@` inside a filename can be parsed as a
 * peg revision:
 * - targets without `@`, and targets already carrying an explicit (possibly
 *   empty) trailing peg, pass through unchanged;
 * - URL targets whose `@` characters are all confined to the authority
 *   (`svn+ssh://user@host/...`) pass through unchanged;
 * - URL targets that already end in an explicit peg (`...trunk@42`,
 *   `...trunk@{2020-01-01}`) keep it;
 * - anything else — local paths with `@` (`pic@2.png`), URLs with `@` in the
 *   path, query or fragment with a non-peg tail, and malformed URL-shaped
 *   strings — gets a trailing `@` (empty peg), which svn always reads as
 *   "default revision for this target".
 */
export function escapeLocalPegTargets(targets: string[]): string[] {
  return targets.map((target) => {
    if (!target.includes('@') || target.endsWith('@')) return target;

    if (SVN_URL_TARGET.test(target)) {
      const authorityEnd = urlAuthorityEnd(target);
      if (authorityEnd > 0 && target.indexOf('@', authorityEnd) === -1) return target;
      const tail = target.slice(target.lastIndexOf('@') + 1);
      if (PEG_REVISION.test(tail)) return target;
    }

    return `${target}@`;
  });
}

/** Append positional targets after SVN's option terminator. */
export function withSvnTargets(args: string[], targets: string[]): string[] {
  return [...args, '--', ...escapeLocalPegTargets(targets)];
}

// Leave room for Windows quoting, the executable, and options added by the runner.
const MAX_INLINE_ARGUMENT_CHARACTERS = 20_000;

function argumentCharacters(argument: string): number {
  return argument.length + (argument.match(/["\\]/g)?.length ?? 0) + 3;
}

/** Run one command, using SVN's target file when the list would make argv too long. */
export async function runWithSvnTargets<T>(
  args: string[],
  targets: string[],
  run: (command: string[]) => Promise<T>
): Promise<T> {
  const command = withSvnTargets(args, targets);
  const fits = (argv: string[]) =>
    argv.reduce((length, argument) => length + argumentCharacters(argument), 0) <=
    MAX_INLINE_ARGUMENT_CHARACTERS;
  if (fits(command)) {
    return run(command);
  }

  validateSvnTargets(targets);
  // SVN decodes target files in the native locale and strips line-edge whitespace.
  // Keep the first target and any path that might not round-trip in argv.
  const inline = targets.slice(0, 1);
  const fileTargets: string[] = [];
  for (const target of targets.slice(1)) {
    if (!/^[ -~]+$/.test(target) || target.trim() !== target) inline.push(target);
    else fileTargets.push(target);
  }
  if (!fits(withSvnTargets(args, inline))) {
    throw new Error('Too many paths require command-line encoding for one SVN operation.');
  }
  const directory = await mkdtemp(join(tmpdir(), 'shellysvn-targets-'));
  try {
    const file = join(directory, 'targets.txt');
    await writeFile(file, escapeLocalPegTargets(fileTargets).join('\n') + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    return await run(withSvnTargets([...args, '--targets', file], inline));
  } finally {
    await rm(directory, { recursive: true, force: true }).catch((error: unknown) =>
      debug.warn('[SVN] Could not remove temporary target list:', error)
    );
  }
}

/** SVN status has no --targets option. Bound the argv and the amount of XML per probe. */
export function svnStatusTargetBatches(targets: string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let characters = 0;
  for (const target of targets) {
    const size = argumentCharacters(target) + 1;
    if (
      batch.length &&
      (batch.length === 128 || characters + size > MAX_INLINE_ARGUMENT_CHARACTERS)
    ) {
      batches.push(batch);
      batch = [];
      characters = 0;
    }
    batch.push(target);
    characters += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}
