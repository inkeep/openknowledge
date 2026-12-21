import { execFileSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { win32 } from 'node:path';

const ICACLS_RIGHTS = {
  AppendData: 'AD',
  Delete: 'DE',
  DeleteSubdirectoriesAndFiles: 'DC',
  ReadData: 'RD',
  ReadAttributes: 'RA',
  Traverse: 'X',
  WriteData: 'WD',
} as const;

type DeniedRight = keyof typeof ICACLS_RIGHTS;

function icacls(...args: string[]): void {
  execFileSync(
    win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'),
    args,
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    },
  );
}

export function restrictFilePermissions(
  path: string,
  mode: number,
  denied: readonly DeniedRight[],
): () => void {
  if (process.platform !== 'win32') {
    const previous = statSync(path).mode & 0o777;
    chmodSync(path, mode);
    return () => chmodSync(path, previous);
  }
  const user = userInfo().username;
  const rights = denied.map((right) => ICACLS_RIGHTS[right]).join(',');
  icacls(path, '/deny', `${user}:(${rights})`);
  return () => icacls(path, '/remove:d', user);
}
