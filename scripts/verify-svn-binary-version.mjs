export function verifySvnVersion(output, target) {
  const version = output.split(/\r?\n/, 1)[0].trim();
  const macOS = target.startsWith('darwin-');
  const allowed = macOS ? /^1\.(?:14|15)\.\d+$/ : /^1\.14\.\d+$/;
  if (!allowed.test(version)) {
    const expected = macOS ? '1.14.x or 1.15.x' : '1.14.x';
    throw new Error(`${target} SVN client reported ${version || 'no version'}; expected SVN ${expected}.`);
  }
}
