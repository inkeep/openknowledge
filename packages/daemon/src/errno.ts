import { IGNORE_POLICY_UNAVAILABLE_ERRNOS } from '@inkeep/openknowledge-server';

export function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}

export function isSystemError(error: unknown): boolean {
  if (!(error instanceof Error && 'code' in error && typeof error.code === 'string')) return false;
  return !error.code.startsWith('ERR_') || error.code.startsWith('ERR_FS_');
}

export function isMissingEntry(err: unknown): boolean {
  return isErrno(err, 'ENOENT') || isErrno(err, 'ENOTDIR');
}

const LOCAL_READ_UNAVAILABLE_ERRNOS = IGNORE_POLICY_UNAVAILABLE_ERRNOS.filter(
  (code) => code === 'EACCES' || code === 'EPERM' || code === 'EIO',
);

export function isLocalReadUnavailable(error: unknown): boolean {
  return LOCAL_READ_UNAVAILABLE_ERRNOS.some((code) => isErrno(error, code));
}
