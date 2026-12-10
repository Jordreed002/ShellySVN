import type { SvnStatusEntry, SvnStatusProblemKind, SvnStatusSummary } from './types';

const DAY_MS = 24 * 60 * 60 * 1_000;
const NON_CHANGE = new Set([' ', '?', 'I', 'X']);

export function statusSummaryCacheKey(path: string): string {
  return JSON.stringify(['summary', path]);
}

function normalizedStatusPath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLocaleLowerCase() : normalized;
}

/** Shares the status problem rules between detailed rows and compact counts. */
export function visitSvnStatusProblems(
  entries: readonly SvnStatusEntry[],
  visit: (kind: SvnStatusProblemKind, entry: SvnStatusEntry, lockAgeDays: number) => void,
  staleLockDays = 14,
  now = Date.now()
): void {
  const coveredPaths = new Set<string>();
  for (const entry of entries) {
    if (entry.status === '!' || entry.treeConflict) {
      coveredPaths.add(normalizedStatusPath(entry.path));
    }
  }

  for (const entry of entries) {
    if (entry.treeConflict) {
      visit('tree-conflict', entry, 0);
    } else if (entry.status === 'C') {
      visit('text-conflict', entry, 0);
    } else if (entry.status === '!') {
      // A remote deletion is reconciled by update. Suppress its lock warning
      // too, as with a remotely deleted path in the detailed problems view.
      if (entry.remoteStatus === 'D') continue;
      let parent = normalizedStatusPath(entry.path);
      let covered = false;
      for (let slash = parent.lastIndexOf('/'); slash >= 0; slash = parent.lastIndexOf('/')) {
        parent = parent.slice(0, slash);
        if (coveredPaths.has(parent)) {
          covered = true;
          break;
        }
      }
      if (covered) continue;
      visit('missing', entry, 0);
    }

    if (entry.lock) {
      const lockedAt = Date.parse(entry.lock.date);
      const lockAgeDays = Number.isNaN(lockedAt) ? 0 : (now - lockedAt) / DAY_MS;
      if (lockAgeDays > staleLockDays) visit('stale-lock', entry, lockAgeDays);
    }
  }
}

export function summarizeSvnStatus(entries: readonly SvnStatusEntry[]): SvnStatusSummary {
  const result: SvnStatusSummary = {
    changes: 0,
    conflicts: 0,
    hasMissing: false,
    problems: { 'text-conflict': 0, 'tree-conflict': 0, missing: 0, 'stale-lock': 0 },
  };
  for (const entry of entries) {
    if (entry.status === '!') result.hasMissing = true;
    if (entry.status === 'C') result.conflicts += 1;
    if (!NON_CHANGE.has(entry.status) || entry.propsStatus === 'M') result.changes += 1;
  }
  visitSvnStatusProblems(entries, (kind) => {
    result.problems[kind] += 1;
  });
  return result;
}
