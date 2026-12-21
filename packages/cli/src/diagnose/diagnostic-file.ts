import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';

export function diagnosticEntry(path: string): Stats | undefined {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry || entry.isSymbolicLink()) return undefined;
    return entry.isFile() || entry.isDirectory() ? entry : undefined;
  } catch {
    return undefined;
  }
}

export function diagnosticDirectory(root: string, ...parts: string[]): string | undefined {
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    if (!diagnosticEntry(dir)?.isDirectory()) return undefined;
  }
  return dir;
}

export function isDiagnosticFile(path: string): boolean {
  return diagnosticEntry(path)?.isFile() === true;
}

export function readDiagnosticFile(path: string): Buffer | undefined {
  if (!isDiagnosticFile(path)) return undefined;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
