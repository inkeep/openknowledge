import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats,
  statSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname } from 'node:path';
import { currentCliCommandName, LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { boundedErrnoCode } from '@inkeep/openknowledge-core/util/cause-code';
import {
  assessLockHolder,
  isLockFromThisMachine,
  isValidLockPid,
  type LockName,
  type LockOwnerFields,
  lockFilePath,
  machineIdFilePath,
  type ProcessLockMetadata,
  type ProcessStartCause,
  type ProcessStartReader,
  recordsLockOwner,
  toProcessLockMetadata,
} from '@inkeep/openknowledge-server/cli-support';
import { escapeDisplayPath } from '../utils/escape-display-path.ts';
import { explainUnconfirmedHolder } from './holder-process-start.ts';

export type LockState =
  | { status: 'missing'; lockPath: string }
  | { status: 'corrupt'; lockPath: string; text: string; foreignHost?: boolean }
  | { status: 'read-error'; lockPath: string; error: string; code?: string; obstruction?: string }
  | { status: 'foreign-owner'; lockPath: string }
  | {
      status: 'foreign-host';
      lockPath: string;
      lock: ProcessLockMetadata;
    }
  | { status: 'unverified-owner'; lockPath: string; pid: number }
  | { status: 'dead-pid'; lockPath: string; lock: ProcessLockMetadata; text: string }
  | { status: 'reused-pid'; lockPath: string; lock: ProcessLockMetadata; text: string }
  | {
      status: 'alive';
      lockPath: string;
      lock: ProcessLockMetadata;
      identityCause?: ProcessStartCause;
    };

interface InspectLockOptions {
  currentUid?: number;
  lstat?: (path: string) => Pick<Stats, 'uid' | 'isSymbolicLink'>;
  isAlive?: (pid: number) => boolean;
  readProcessStart?: ProcessStartReader;
  readBootInstant?: () => number | null;
  host?: string;
  machineId?: string;
}

type LockFileRead =
  | Extract<LockState, { status: 'missing' | 'read-error' | 'foreign-owner' }>
  | { status: 'read'; lockPath: string; text: string };

export function lockReadRefusal(lockPath: string, code: string | undefined) {
  return { reason: code === 'EBUSY' ? 'busy' : 'read-error', lockPath, code } as const;
}

function lockReadError(
  lockPath: string,
  error: unknown,
): Extract<LockState, { status: 'read-error' }> {
  return {
    status: 'read-error',
    lockPath,
    code: boundedErrnoCode(error),
    error: error instanceof Error ? error.message : String(error),
  };
}

function blockedLockDirectory(
  lockPath: string,
  dir: string,
): Extract<LockState, { status: 'read-error' }> {
  return {
    status: 'read-error',
    lockPath,
    code: 'ENOTDIR',
    obstruction: dir,
    error: `Expected a folder at ${dir}`,
  };
}

export function inspectMetadataDirectories(lockPath: string) {
  const local = dirname(lockPath);
  const config = dirname(local);
  if (basename(local) !== LOCAL_DIR || basename(config) !== OPENKNOWLEDGE_DIR) return;
  for (const dir of [config, local]) {
    try {
      const entry = lstatSync(dir, { throwIfNoEntry: false });
      if (!entry) return;
      if (!entry.isDirectory()) return blockedLockDirectory(lockPath, dir);
    } catch (error) {
      return lockReadError(lockPath, error);
    }
  }
}

function classifyLockReadFailure(
  lockPath: string,
  error: unknown,
): Extract<LockState, { status: 'missing' | 'read-error' }> {
  const failure = lockReadError(lockPath, error);
  if (failure.code !== 'ENOENT' && failure.code !== 'ENOTDIR') return failure;
  const obstruction = inspectMetadataDirectories(lockPath);
  if (obstruction) return obstruction;
  let dir = dirname(lockPath);
  for (;;) {
    try {
      const entry = lstatSync(dir);
      if (entry.isDirectory()) break;
      if (entry.isSymbolicLink() && statSync(dir, { throwIfNoEntry: false })?.isDirectory()) break;
      return blockedLockDirectory(lockPath, dir);
    } catch (cause) {
      const probe = lockReadError(lockPath, cause);
      if (probe.code !== 'ENOENT' && probe.code !== 'ENOTDIR') return probe;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return failure.code === 'ENOENT' ? { status: 'missing', lockPath } : failure;
}

export function inspectServerLockOwner(
  lockPath: string,
  currentUid: number,
  lstat: InspectLockOptions['lstat'] = lstatSync,
) {
  try {
    const entry = lstat(lockPath);
    if (entry.isSymbolicLink() || entry.uid !== currentUid) {
      return { status: 'foreign-owner', lockPath } as const;
    }
  } catch (error) {
    return classifyLockReadFailure(lockPath, error);
  }
}

export function readLockFile(
  lockDir: string,
  lockName: LockName,
  opts: Pick<InspectLockOptions, 'currentUid' | 'lstat'> = {},
): LockFileRead {
  const lockPath = lockFilePath(lockDir, lockName);
  if (lockName === 'server') {
    const obstruction = inspectMetadataDirectories(lockPath);
    if (obstruction) return obstruction;
  }
  const currentUid = opts.currentUid ?? process.getuid?.();
  let raw: string;
  try {
    if (lockName === 'server' && currentUid !== undefined) {
      const refusal = inspectServerLockOwner(lockPath, currentUid, opts.lstat);
      if (refusal) return refusal;
      const fd = openSync(
        lockPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const file = fstatSync(fd);
        if (file.uid !== currentUid) return { status: 'foreign-owner', lockPath };
        if (!file.isFile())
          return { status: 'read-error', lockPath, error: 'Expected a regular file' };
        raw = readFileSync(fd, 'utf-8');
      } finally {
        closeSync(fd);
      }
    } else {
      raw = readFileSync(lockPath, 'utf-8');
    }
  } catch (error) {
    return classifyLockReadFailure(lockPath, error);
  }
  return { status: 'read', lockPath, text: raw };
}

export function inspectLockFile(file: LockFileRead, opts: InspectLockOptions = {}): LockState {
  if (file.status !== 'read') return file;
  const { lockPath, text: raw } = file;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'corrupt', lockPath, text: raw };
  }
  const metadata: LockOwnerFields = parsed && typeof parsed === 'object' ? parsed : {};
  const hasOwner = recordsLockOwner(metadata);
  const foreignHost = hasOwner && !isLockFromThisMachine(metadata, opts);
  if (!parsed || typeof parsed !== 'object' || !isValidLockPid((parsed as { pid?: unknown }).pid)) {
    return {
      status: 'corrupt',
      lockPath,
      text: raw,
      ...(foreignHost ? { foreignHost: true } : {}),
    };
  }
  const lock = toProcessLockMetadata(parsed as { pid: number });
  const { pid } = lock;
  if (foreignHost) {
    return { status: 'foreign-host', lockPath, lock };
  }
  const assessment = assessLockHolder(lock, {
    isAlive: opts.isAlive,
    readProcessStart: opts.readProcessStart,
    readBootInstant: opts.readBootInstant,
    sameMachine: hasOwner,
  });
  switch (assessment.verdict) {
    case 'gone':
      return { status: 'dead-pid', lockPath, lock, text: raw };
    case 'replaced':
      return { status: 'reused-pid', lockPath, lock, text: raw };
    case 'unverified':
      switch (assessment.cause) {
        case 'unverified-owner':
          return { status: 'unverified-owner', lockPath, pid };
        case 'foreign-host':
          return { status: 'foreign-host', lockPath, lock };
        default:
          return { status: 'alive', lockPath, lock, identityCause: assessment.cause };
      }
    case 'writer':
      return { status: 'alive', lockPath, lock };
    default: {
      const exhaustive: never = assessment;
      return exhaustive;
    }
  }
}

export function inspectLock(
  lockDir: string,
  lockName: LockName,
  opts: InspectLockOptions = {},
): LockState {
  return inspectLockFile(readLockFile(lockDir, lockName, opts), opts);
}

export function lockFound(pid: number, lockDir: string, holder: number | null): string {
  if (holder !== null && holder !== pid)
    return `its server lock named another server (pid ${holder})`;
  return existsSync(lockFilePath(lockDir, 'server'))
    ? 'its server lock could not be read or trusted'
    : 'its server lock was gone';
}

export interface UnconfirmedLockHolder {
  readonly cause: ProcessStartCause;
  readonly pid: number;
  readonly lockPath: string;
}

export function unconfirmedLockHolder(state: LockState): UnconfirmedLockHolder | undefined {
  return state.status === 'alive' && state.identityCause !== undefined
    ? { cause: state.identityCause, pid: state.lock.pid, lockPath: state.lockPath }
    : undefined;
}

export function describeUnconfirmedHolder(
  holder: UnconfirmedLockHolder,
  platform: NodeJS.Platform = process.platform,
): string {
  const { reason, recovery, confirmFirst, laterConfirmation } = explainUnconfirmedHolder(
    { ...holder, platform, nativeFailures: [] },
    false,
  );
  const described = `${reason}, and \`${currentCliCommandName()} stop\` will not signal it. ${recovery}${confirmFirst}`;
  return laterConfirmation === undefined ? described : `${described} ${laterConfirmation}`;
}

export function describeUnconfirmedHolderLockRemoval(lockPath: string): string {
  return `Once you have confirmed no OpenKnowledge server is running for this brain, remove ${lockPath}.`;
}

export function describeUnrecordedOwner(pid: number): string {
  return `does not record its owning machine, and its recorded process ${pid} is still running on this machine`;
}

export function describeForeignOwner(lock: ProcessLockMetadata): string {
  return typeof lock.machineId === 'string'
    ? `records a machine ID different from the one in ${machineIdFilePath()}`
    : `records only the host ${escapeDisplayPath(lock.hostname)}, not this machine's ${hostname()}`;
}

function homeFolderVariable(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'USERPROFILE' : 'HOME';
}

function describeMissingProcessStart(lock: ProcessLockMetadata): string {
  return lock.processStart === undefined
    ? ` This lock records no process start; a server started by this release records one, which lets \`${currentCliCommandName()} stop\` confirm it from any home folder.`
    : '';
}

function stopRoutes(): string {
  const command = currentCliCommandName();
  return `\`${command} stop <brain>\` for a brain the app runs, Ctrl+C where \`${command} start\` runs, or, for a server an AI tool started, ending its process (left alone, it stops 30 minutes after its last client disconnects)`;
}

export function describeOtherHomeFolderRemedy(
  lock: ProcessLockMetadata,
  platform: NodeJS.Platform,
): string {
  return (
    `If the server was started on this machine from another account, stop it as that account: ${stopRoutes()}. ` +
    `If it was started from this account with a different home folder, do the same with \`${homeFolderVariable(platform)}\` set to that folder. ` +
    `Otherwise stop it from the machine that owns the lock.${describeMissingProcessStart(lock)}`
  );
}

function describeOtherHomeFolderCleanupRemedy(
  lock: ProcessLockMetadata,
  platform: NodeJS.Platform,
): string {
  return (
    `If the server was started on this machine from another account, stop it as that account while it is running (${stopRoutes()}); once it has exited, the next server started from that account replaces the lock. ` +
    `If it was started from this account with a different home folder, do the same with \`${homeFolderVariable(platform)}\` set to that folder. ` +
    `Otherwise do the same on the machine that owns the lock.${describeMissingProcessStart(lock)}`
  );
}

export type LockOwnershipOperation = 'cleanup' | 'start';

function keepTheLockUntilConfirmed(
  lockPath: string,
  operation: LockOwnershipOperation = 'cleanup',
): string {
  return (
    'Confirm that no OpenKnowledge server is using this directory on the owning machine or any other machine sharing it. ' +
    `Only then remove the stale lock file at ${lockPath} and ${operation === 'start' ? 'start again' : 'retry cleanup'}.`
  );
}

export function describeForeignHostRemedy(
  state: Extract<LockState, { status: 'foreign-host' }>,
  platform: NodeJS.Platform = process.platform,
  operation: LockOwnershipOperation = 'cleanup',
): string {
  const { lock, lockPath } = state;
  const remedy =
    typeof lock.machineId === 'string'
      ? describeOtherHomeFolderCleanupRemedy(lock, platform)
      : `If ${escapeDisplayPath(lock.hostname)} is another machine, stop OpenKnowledge there; if it is an earlier name of this machine, stop OpenKnowledge here if it is still running.`;
  return `${remedy} ${keepTheLockUntilConfirmed(lockPath, operation)}`;
}

export function describeUntrustedServerLock(
  lockPath: string,
  nextStep: 'retry' | 'start again' | 'start the server before retrying the import',
): string {
  return (
    `the server lock at ${lockPath} is a symbolic link or belongs to another account. ` +
    'If another account started OpenKnowledge for this folder, stop it from that account. ' +
    `Once no OpenKnowledge server is using this folder, remove the lock file at ${lockPath} and ${nextStep}.`
  );
}

export function describeLockOwnershipRefusal(
  state: Extract<
    LockState,
    { status: 'foreign-host' | 'corrupt' | 'unverified-owner' | 'foreign-owner' }
  >,
  platform: NodeJS.Platform = process.platform,
  operation: LockOwnershipOperation = 'cleanup',
): string {
  const { lockPath } = state;
  const refused = operation === 'start' ? 'Cannot start' : 'Cannot verify shutdown';
  if (state.status === 'foreign-owner') {
    return `${refused}: ${describeUntrustedServerLock(lockPath, operation === 'start' ? 'start again' : 'retry')}`;
  }
  if (state.status === 'unverified-owner') {
    return (
      `${refused}: the server lock at ${lockPath} ${describeUnrecordedOwner(state.pid)}. ` +
      `Check whether process ${state.pid} is an OpenKnowledge server. If it is, stop it and ${operation === 'start' ? 'start again' : 'retry'}. ` +
      'Do not remove the lock file while that process is running.'
    );
  }
  if (state.status === 'corrupt') {
    return (
      `${refused}: the server lock at ${lockPath} records a machine ID or host name that is not this machine's, so its server may run on another machine, or on this one from another account, with a different home folder, or under an earlier host name. ` +
      `Stop OpenKnowledge wherever it was started. ${keepTheLockUntilConfirmed(lockPath, operation)}`
    );
  }
  return `${refused}: the server lock at ${lockPath} ${describeForeignOwner(state.lock)}. ${describeForeignHostRemedy(state, platform, operation)}`;
}
