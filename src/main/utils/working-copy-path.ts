import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Resolve an SVN CLI status path and reject entries outside the approved root. */
export function containedWorkingCopyPath(root: string, candidate: string): string | null {
  if (!candidate) return null;
  const path = resolve(root, candidate);
  const child = relative(root, path);
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child) ? path : null;
}
