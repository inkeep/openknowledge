import { lstatSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

const LONG_ENOUGH_MS = 60_000;

export function letGitStandStill(folder: string): void {
  const dotGit = join(folder, '.git');
  if (!lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory()) return;
  const longAgo = new Date(Date.now() - LONG_ENOUGH_MS);
  for (const name of ['HEAD', 'index']) {
    const path = join(dotGit, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry !== undefined && entry.mtime > longAgo) utimesSync(path, longAgo, longAgo);
  }
}
