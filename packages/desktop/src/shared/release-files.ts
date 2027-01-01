const RELEASE_FILE = /^OpenKnowledge(?:[._-][A-Za-z0-9]+)+\.(?:dmg|zip|exe|deb|rpm)$/;

export function isReleaseFile(name: unknown): boolean {
  return typeof name === 'string' && RELEASE_FILE.test(name);
}
