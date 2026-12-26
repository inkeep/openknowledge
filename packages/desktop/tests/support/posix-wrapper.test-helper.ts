import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function gitBash(): string {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(
    (root): root is string => root !== undefined && root.length > 0,
  );
  const shell = roots.map((root) => join(root, 'Git', 'usr', 'bin', 'bash.exe')).find(existsSync);
  if (shell === undefined)
    throw new Error('POSIX wrapper fixture requires Git for Windows usr/bin/bash.exe.');
  return shell;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function nodeRuntimeFixture(): string {
  return `#!/bin/sh\nexec ${shellQuote(process.execPath)} "$@"\n`;
}
