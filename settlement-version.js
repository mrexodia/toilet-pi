/** Event registration alone is insufficient: old runtimes may accept unknown event names. */
export function supportsSettlementVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(String(version));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = Boolean(match[4]);
  if (major === 0) {
    if (minor > 85) return true;
    if (minor === 85 && patch > 1) return true;
    if (minor === 85 && patch === 1) return !prerelease;
    return false;
  }
  if (major === 1) {
    if (minor > 1) return true;
    if (minor === 1 && patch > 0) return true;
    if (minor === 1 && patch === 0) return !prerelease;
    return false;
  }
  return false;
}
