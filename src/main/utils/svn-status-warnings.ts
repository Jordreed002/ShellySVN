import { readdir } from 'fs/promises';
import { basename, dirname, join } from 'path';

import type { NormalizationMismatch, UnicodePathWarnings } from '@shared/types';
import {
  detectCaseCollisions,
  detectNormalizationMismatch,
  mayDifferByUnicodeNormalization,
  normalizePathForComparison,
} from './unicode-paths';

interface OnDiskNameIndex {
  exact: Set<string>;
  byComparisonKey: Map<string, string>;
}

async function indexDirectory(dir: string): Promise<OnDiskNameIndex | null> {
  try {
    const names = await readdir(dir);
    const byComparisonKey = new Map<string, string>();
    for (const name of names) {
      if (!mayDifferByUnicodeNormalization(name)) continue;
      const key = normalizePathForComparison(name);
      if (!byComparisonKey.has(key)) byComparisonKey.set(key, name);
    }
    return { exact: new Set(names), byComparisonKey };
  } catch {
    return null;
  }
}

async function detectNormalizationMismatches(
  scanPaths: string[]
): Promise<NormalizationMismatch[]> {
  const warnings: NormalizationMismatch[] = [];
  const indexByDir = new Map<string, OnDiskNameIndex | null>();

  for (const scanPath of scanPaths) {
    const expectedName = basename(scanPath);
    if (!mayDifferByUnicodeNormalization(expectedName)) continue;

    const dir = dirname(scanPath);
    if (dir === scanPath) continue;
    if (!indexByDir.has(dir)) indexByDir.set(dir, await indexDirectory(dir));
    const index = indexByDir.get(dir);
    if (!index || index.exact.has(expectedName)) continue;

    const onDiskName = index.byComparisonKey.get(normalizePathForComparison(expectedName));
    if (!onDiskName) continue;

    const mismatch = detectNormalizationMismatch(scanPath, join(dir, onDiskName));
    if (mismatch) warnings.push(mismatch);
  }

  return warnings;
}

export async function collectStatusUnicodeWarnings(
  scanPaths: string[]
): Promise<UnicodePathWarnings | null> {
  const caseCollisions =
    process.platform === 'darwin' || process.platform === 'win32'
      ? detectCaseCollisions(scanPaths)
      : [];
  const normalizationMismatches = await detectNormalizationMismatches(scanPaths);

  if (caseCollisions.length === 0 && normalizationMismatches.length === 0) return null;
  return { normalizationMismatches, caseCollisions };
}
