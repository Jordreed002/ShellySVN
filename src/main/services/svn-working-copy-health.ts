import type {
  BuildInterruptedMutationRecoveryPlanOptions,
  InterruptedMutationRecord,
  InterruptedMutationRecoveryPlan,
  InterruptedMutationRecoveryStep,
  InterruptedMutationRecoveryStepResult,
  PartialMutationDetection,
  PartialMutationEvidence,
  PartialMutationEvidenceKind,
  StaleWorkingCopyLockInfo,
  WorkingCopyHealthReport,
} from '@shared/types';
import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { assertPathApprovedForIpcAsync } from '../utils/approved-paths';
import { createSvnXmlParser } from '../utils/svn-xml';
import { withSvnTargets } from '../utils/svn-targets';
import { containedWorkingCopyPath } from '../utils/working-copy-path';
import { getSharedWorkerPool } from '../workers/WorkerPool';
import { resolveSvnExecution, runSvnText } from './svn-executor';
import { runSerializedWorkingCopyMutation } from './svn-mutation-queue';
import { resolveWcContextForOperation } from './wc-operation-context';

// Hardened factory (input size/depth guards, entity expansion disabled);
// options preserve the previous raw XMLParser configuration.
const xmlParser = createSvnXmlParser({
  parseAttributeValue: true,
});
const WORKING_COPY_HEALTH_TIMEOUT_MS = 5 * 60_000;

const activeHealthScans = new Map<string, AbortController>();

export function cancelWorkingCopyHealthScan(jobId: string): boolean {
  const controller = activeHealthScans.get(jobId);
  if (!controller) return false;
  controller.abort();
  return true;
}

export async function scanWorkingCopyHealth(
  path: string,
  jobId = `svn-health:${randomUUID()}`
): Promise<WorkingCopyHealthReport> {
  if (activeHealthScans.has(jobId)) throw new Error('Working-copy health scan is already running.');
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(WORKING_COPY_HEALTH_TIMEOUT_MS);
  const signal = AbortSignal.any([controller.signal, deadline]);
  activeHealthScans.set(jobId, controller);
  const cancelWorker = () => getSharedWorkerPool().cancel(jobId);
  try {
    const dirPath = await assertPathApprovedForIpcAsync(path, 'Working-copy health scan');
    signal.throwIfAborted();
    const { context: operationContext } = await resolveWcContextForOperation([], dirPath);
    const { svnCommand, context } = await resolveSvnExecution({ operationContext });
    signal.throwIfAborted();
    signal.addEventListener('abort', cancelWorker, { once: true });
    return await getSharedWorkerPool().run(
      'svn:workingCopyHealth',
      { dirPath, svnCommand, context },
      { id: jobId, priority: 'interactive' }
    );
  } catch (error) {
    if (deadline.aborted) {
      throw new Error('Working-copy health scan timed out after 5 minutes.', { cause: error });
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', cancelWorker);
    activeHealthScans.delete(jobId);
  }
}

/**
 * Detect a stale SVN working-copy administrative lock (backlog item #23).
 *
 * A healthy WC-NG working copy only has `<root>/.svn/lock` while an SVN
 * command holds the admin area; a leftover file after a crash or force-quit
 * makes every subsequent SVN command fail with "working copy locked" until
 * it is removed (`svn cleanup` also removes it). Only the file form is
 * reported: the legacy directory-shaped lock belongs to pre-1.7 layouts and
 * is intentionally out of scope.
 */
export async function detectStaleWorkingCopyLock(
  workingCopyPath: string
): Promise<StaleWorkingCopyLockInfo | null> {
  const lockPath = join(workingCopyPath, '.svn', 'lock');
  try {
    const stats = await lstat(lockPath);
    if (!stats.isFile()) return null;
  } catch {
    return null;
  }
  return {
    workingCopyPath,
    lockPath,
    detectedAt: new Date().toISOString(),
  };
}

/**
 * Remove a stale `.svn/lock` file after the renderer explicitly confirmed.
 *
 * The working-copy path must already be IPC-approved; the only path ever
 * deleted is the exact `<approved-root>/.svn/lock` file constructed here, and
 * only when it still exists as a regular file. Nothing is removed
 * automatically at detection time.
 */
export async function removeStaleWorkingCopyLock(path: string): Promise<{
  success: boolean;
  error?: string;
}> {
  const approvedPath = await assertPathApprovedForIpcAsync(path, 'Stale working-copy lock removal');
  const lockPath = join(approvedPath, '.svn', 'lock');
  try {
    const stats = await lstat(lockPath);
    if (!stats.isFile()) {
      return { success: false, error: 'No stale .svn/lock file found for this working copy.' };
    }
    await rm(lockPath, { force: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { success: false, error: 'No stale .svn/lock file found for this working copy.' };
    }
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
  return { success: true };
}

// ---------------------------------------------------------------------------
// Item #31 — interrupted-mutation recovery (partial update/commit detection)
// ---------------------------------------------------------------------------
//
// The evidence / detection / recovery-plan shapes live in @shared/types (they
// cross IPC on the lifecycle channels); re-exported here for compatibility
// with existing main-process imports.

export type {
  BuildInterruptedMutationRecoveryPlanOptions,
  InterruptedMutationRecoveryPlan,
  InterruptedMutationRecoveryStep,
  InterruptedMutationRecoveryStepKind,
  InterruptedMutationRecoveryStepResult,
  PartialMutationDetection,
  PartialMutationEvidence,
  PartialMutationEvidenceKind,
} from '@shared/types';

const MAX_EVIDENCE_PATHS_LISTED = 10;
const MAX_RECOVERY_STEP_OUTPUT_CHARS = 4_000;
const LOCKED_WORKING_COPY_PATTERN = /\bE155004\b|working copy.*\blocked\b|run 'svn cleanup'/i;
const INCOMPLETE_WORKING_COPY_PATTERN = /\bis incomplete\b|\bE155015\b/i;

function summarizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error || 'unknown error');
}

/**
 * Pull the interrupted-mutation markers out of a `svn status --xml` response:
 * `item="missing"` (versioned path never materialized / deleted mid-update)
 * and `item="incomplete"` (directory whose update was cut short).
 */
function parseInterruptedStatusMarkers(
  xml: string,
  root: string
): { missing: string[]; incomplete: string[] } {
  const parsed = xmlParser.parse(xml) as {
    status?: {
      target?: {
        entry?:
          | Array<{ '@_path'?: string; 'wc-status'?: { '@_item'?: string } }>
          | {
              '@_path'?: string;
              'wc-status'?: { '@_item'?: string };
            };
        changelist?:
          | Array<{ entry?: Array<{ '@_path'?: string; 'wc-status'?: { '@_item'?: string } }> }>
          | { entry?: Array<{ '@_path'?: string; 'wc-status'?: { '@_item'?: string } }> };
      };
    };
  };

  const rawEntries = parsed.status?.target?.entry;
  const entries = rawEntries ? (Array.isArray(rawEntries) ? rawEntries : [rawEntries]) : [];
  const changelists = parsed.status?.target?.changelist;
  for (const changelist of changelists
    ? Array.isArray(changelists)
      ? changelists
      : [changelists]
    : []) {
    for (const entry of changelist.entry ?? []) entries.push(entry);
  }

  const missing: string[] = [];
  const incomplete: string[] = [];
  for (const entry of entries) {
    const item = entry['wc-status']?.['@_item'];
    const resolved = containedWorkingCopyPath(root, entry['@_path'] ?? '');
    if (!resolved) continue;
    if (item === 'missing') missing.push(resolved);
    else if (item === 'incomplete') incomplete.push(resolved);
  }
  return { missing, incomplete };
}

/**
 * Scan a working copy for evidence that a mutation (update/commit) was
 * interrupted (backlog item #31). Evidence, in order of reliability:
 * 1. a leftover `.svn/lock` administrative file (reuses the item #23 detector),
 * 2. SVN itself refusing to operate — "working copy locked" / E155004,
 * 3. `svn status` markers: `missing` and `incomplete` entries,
 * 4. `svn info` reporting the working copy as incomplete.
 *
 * Read-only probes only, and deliberately no IPC-approval assert: like the
 * item #23 startup scan, this runs against recently used paths that may not be
 * approved yet. The mutating recovery executor below does assert approval.
 */
export async function detectPartialWorkingCopyMutation(
  workingCopyPath: string
): Promise<PartialMutationDetection> {
  const evidence: PartialMutationEvidence[] = [];
  const notes: string[] = [];
  const has = (kind: PartialMutationEvidenceKind) => evidence.some((item) => item.kind === kind);

  try {
    const stale = await detectStaleWorkingCopyLock(workingCopyPath);
    if (stale) {
      evidence.push({
        kind: 'stale-admin-lock',
        detail: `Leftover administrative lock file: ${stale.lockPath}`,
        paths: [stale.lockPath],
      });
    }
  } catch (error) {
    notes.push(`Lock probe failed: ${summarizeError(error)}`);
  }

  try {
    const statusXml = await runSvnText(
      withSvnTargets(['status', '--xml', '--no-ignore'], [workingCopyPath]),
      { cwd: workingCopyPath, maxStdoutBytes: 16 * 1024 * 1024, maxStderrBytes: 64 * 1024 }
    );
    if (typeof statusXml === 'string') {
      const { missing, incomplete } = parseInterruptedStatusMarkers(statusXml, workingCopyPath);
      if (missing.length > 0 && !has('missing-versioned-paths')) {
        evidence.push({
          kind: 'missing-versioned-paths',
          detail: `${missing.length} versioned path${missing.length === 1 ? '' : 's'} ${
            missing.length === 1 ? 'is' : 'are'
          } missing — consistent with an interrupted update.`,
          paths: missing.slice(0, MAX_EVIDENCE_PATHS_LISTED),
        });
      }
      if (incomplete.length > 0 && !has('incomplete-tree')) {
        evidence.push({
          kind: 'incomplete-tree',
          detail: `${incomplete.length} director${
            incomplete.length === 1 ? 'y was' : 'ies were'
          } left incomplete by a cut-short update.`,
          paths: incomplete.slice(0, MAX_EVIDENCE_PATHS_LISTED),
        });
      }
    }
  } catch (error) {
    const message = summarizeError(error);
    if (LOCKED_WORKING_COPY_PATTERN.test(message) && !has('stale-admin-lock')) {
      evidence.push({
        kind: 'stale-admin-lock',
        detail: 'SVN reports the working copy as locked (run "svn cleanup").',
        paths: [],
      });
    } else {
      notes.push(`svn status probe failed: ${message}`);
    }
  }

  try {
    await runSvnText(withSvnTargets(['info', '--xml'], [workingCopyPath]), {
      cwd: workingCopyPath,
      maxStdoutBytes: 16 * 1024 * 1024,
      maxStderrBytes: 64 * 1024,
    });
  } catch (error) {
    const message = summarizeError(error);
    if (INCOMPLETE_WORKING_COPY_PATTERN.test(message) && !has('incomplete-tree')) {
      evidence.push({
        kind: 'incomplete-tree',
        detail: 'svn info reports the working copy as incomplete.',
        paths: [],
      });
    } else if (LOCKED_WORKING_COPY_PATTERN.test(message) && !has('stale-admin-lock')) {
      evidence.push({
        kind: 'stale-admin-lock',
        detail: 'SVN reports the working copy as locked (run "svn cleanup").',
        paths: [],
      });
    } else {
      notes.push(`svn info probe failed: ${message}`);
    }
  }

  return {
    workingCopyPath,
    detectedAt: new Date().toISOString(),
    hasEvidence: evidence.length > 0,
    evidence,
    notes,
  };
}

function describeEvidence(evidence: PartialMutationEvidence[]): string {
  if (evidence.length === 0) return 'no current-state evidence';
  return evidence.map((item) => item.kind).join(', ');
}

/**
 * Compose the Phase 1 interruption journal with current-state detection into an
 * ordered, data-only remediation proposal (backlog item #31): the journal says
 * "a mutation was interrupted here", detection confirms the working copy still
 * shows the damage, and the proposal is `svn cleanup` first, then the retry
 * step the evidence supports, then a verification status. Proposals are never
 * executed here — see `executeInterruptedMutationRecoveryPlan`.
 */
export function buildInterruptedMutationRecoveryPlan(
  workingCopyPath: string,
  detection: PartialMutationDetection,
  journal?: InterruptedMutationRecord | null,
  options: BuildInterruptedMutationRecoveryPlanOptions = {}
): InterruptedMutationRecoveryPlan {
  const steps: InterruptedMutationRecoveryStep[] = [];
  const hasJournal = Boolean(journal);
  const suggestsUpdate = detection.evidence.some(
    (item) => item.kind === 'missing-versioned-paths' || item.kind === 'incomplete-tree'
  );

  if (detection.hasEvidence || hasJournal) {
    steps.push({
      kind: 'svn-cleanup',
      command: ['cleanup'],
      description:
        'Release leftover administrative locks and finish any interrupted bookkeeping. Idempotent: safe to re-run.',
    });

    const interruptedOperation = options.interruptedOperation ?? (suggestsUpdate ? 'update' : null);
    if (interruptedOperation === 'update') {
      steps.push({
        kind: 'retry-update',
        command: ['update'],
        description:
          'Re-run the update to fetch the paths the interrupted pass never materialized.',
      });
    } else if (interruptedOperation === 'commit') {
      steps.push({
        kind: 'retry-commit',
        command: ['status'],
        description:
          'List the local changes that were mid-commit, then re-run the commit (its message must be re-confirmed).',
      });
    }

    steps.push({
      kind: 'verify-status',
      command: ['status'],
      description: 'Verify the working copy is healthy again after recovery.',
    });
  }

  const evidenceSummary = describeEvidence(detection.evidence);
  const rationale = hasJournal
    ? `A mutation was interrupted on ${journal?.interruptedAt} (reason: ${journal?.reason}); the journal is corroborated by: ${evidenceSummary}.`
    : `Current working-copy state shows: ${evidenceSummary}.`;

  return {
    workingCopyPath,
    createdAt: new Date().toISOString(),
    source: hasJournal ? (detection.hasEvidence ? 'journal+detection' : 'journal') : 'detection',
    rationale,
    evidence: detection.evidence,
    steps,
  };
}

/**
 * Explicitly invoked executor for a proposed recovery plan (never automatic).
 * Every step runs serialized with other working-copy mutations, targets are
 * pinned to the IPC-approved working copy (step commands carry no paths of
 * their own, so a mismatched plan cannot redirect them), and execution stops
 * at the first failing step — the rest are reported as skipped. Re-running a
 * plan is safe: `svn cleanup`/`svn update`/`svn status` are idempotent on an
 * already-recovered working copy.
 */
export async function executeInterruptedMutationRecoveryPlan(
  workingCopyPath: string,
  plan: InterruptedMutationRecoveryPlan
): Promise<{
  workingCopyPath: string;
  steps: InterruptedMutationRecoveryStepResult[];
  allSucceeded: boolean;
}> {
  const approvedPath = await assertPathApprovedForIpcAsync(
    workingCopyPath,
    'Interrupted-mutation recovery'
  );

  return runSerializedWorkingCopyMutation(approvedPath, async () => {
    const results: InterruptedMutationRecoveryStepResult[] = [];
    let failed = false;

    for (const step of plan.steps) {
      const command = withSvnTargets(step.command, [approvedPath]);
      if (failed) {
        results.push({
          kind: step.kind,
          command,
          success: false,
          skipped: true,
          output: '',
          error: 'Skipped because an earlier recovery step failed.',
        });
        continue;
      }

      try {
        const output = await runSvnText(command, {
          cwd: approvedPath,
          maxStdoutBytes: 1024 * 1024,
          maxStderrBytes: 64 * 1024,
        });
        results.push({
          kind: step.kind,
          command,
          success: true,
          skipped: false,
          output: (output ?? '').slice(0, MAX_RECOVERY_STEP_OUTPUT_CHARS),
        });
      } catch (error) {
        failed = true;
        results.push({
          kind: step.kind,
          command,
          success: false,
          skipped: false,
          output: '',
          error: summarizeError(error),
        });
      }
    }

    return { workingCopyPath: approvedPath, steps: results, allSucceeded: !failed };
  });
}
