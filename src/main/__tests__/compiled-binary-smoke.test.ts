import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { verifySvnVersion } from '../../../scripts/verify-svn-binary-version.mjs';

describe('compiled binary smoke verification', () => {
  it('covers every release target and executes both bundled binaries', () => {
    const verifier = readFileSync(join(process.cwd(), 'scripts/verify-binaries.mjs'), 'utf8');

    for (const target of ['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64']) {
      expect(verifier).toContain(`'${target}'`);
    }

    expect(verifier).toContain("verifyExecutable(enginePath, ['--version']");
    expect(verifier).toContain('verifySvnVersion(svnVersion');
    expect(verifier).toContain("args.includes('all')");
  });

  it('allows SVN 1.15 on macOS and keeps Windows and Linux on 1.14', () => {
    for (const target of ['darwin-x64', 'darwin-arm64']) {
      expect(() => verifySvnVersion('1.15.0', target)).not.toThrow();
      expect(() => verifySvnVersion('1.14.5', target)).not.toThrow();
      expect(() => verifySvnVersion('1.16.0', target)).toThrow();
    }
    for (const target of ['win32-x64', 'linux-x64']) {
      expect(() => verifySvnVersion('1.14.5', target)).not.toThrow();
      expect(() => verifySvnVersion('1.15.0', target)).toThrow();
    }
  });
});
