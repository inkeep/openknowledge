import { setTimeout as sleep } from 'node:timers/promises';
import {
  type BackgroundHostPaths,
  type HoldWait,
  REGISTERED_KILL_WAIT_MS,
  REGISTERED_RETIRE_WAIT_MS,
  REGISTERED_TERM_GRACE_MS,
  type RegisteredProcess,
  scanRegisteredProcesses,
  unregisterHostProcess,
} from '@inkeep/openknowledge-core/server';
import {
  createProbeFailureReporter,
  isLockProcessRunning,
  isProcessAlive,
  type RetireOutcome,
  readServerLock,
} from '@inkeep/openknowledge-server';
import { gitOperationInProgress } from '../../brain-checks/git-operation.ts';
import { lockFound } from '../../commands/lock-state.ts';
import { retireBrainServer } from '../children/supervisor.ts';
import { readRegisteredProcessStart, START_QUERY_FAILED } from './host-registry.ts';

const UNVERIFIED_REASON = `${START_QUERY_FAILED}, so it was not signalled`;
const FOLDER_UNRECORDED_REASON = 'its brain folder was not recorded, so it was not signalled';
const GIT_OPERATION_REASON = 'a git operation is in progress in its folder';
const BLOCKED_REASON =
  'the stop request could not be sent from here, for example because an agent sandbox blocks it, so it was not signalled';
const SURVIVOR_REASON = 'it was still running after it was signalled';
const SIGNALLED_UNVERIFIED_REASON = `it was signalled, but ${START_QUERY_FAILED}, so whether it ended is unknown`;
const supervisedReason = (hostPid: number) =>
  `its background process (pid ${hostPid}) still runs it, so it was not signalled`;

export interface RegisteredProcessDeps {
  readonly readStart?: (pid: number) => number | null;
  readonly isAlive?: (pid: number) => boolean;
  readonly signal?: (pid: number, signal: NodeJS.Signals) => void;
  readonly retire?: (lockDir: string, timeoutMs: number, pid: number) => Promise<RetireOutcome>;
  readonly lockPid?: (lockDir: string) => number | null;
  readonly retireWaitMs?: number;
  readonly termGraceMs?: number;
  readonly killWaitMs?: number;
  readonly pollMs?: number;
  readonly warn?: (message: string) => void;
  readonly echoReadIssues?: boolean;
}

type VerifiedRegistered = RegisteredProcess & { readonly osStartedAt: number };

export interface LiveRegistered {
  readonly readIssues?: readonly string[];
  readonly verified: readonly VerifiedRegistered[];
  readonly unverified: readonly RegisteredProcess[];
}

export interface RegisteredHold {
  readonly reason: string;
  readonly endManually: boolean;
  readonly wait?: HoldWait;
  readonly blocked?: true;
}

interface LeftRegistered extends RegisteredHold {
  readonly entry: RegisteredProcess;
}

export interface EndedRegistered {
  readonly readIssues?: readonly string[];
  readonly ended: readonly RegisteredProcess[];
  readonly signalled: readonly RegisteredProcess[];
  readonly left: readonly LeftRegistered[];
}

type Paths = Pick<BackgroundHostPaths, 'home' | 'runDir'>;
type Identity = 'same' | 'gone' | 'unknown';
type Delivery = Identity | RegisteredHold;

const SELF: ReadonlySet<number> = new Set([process.pid]);

const probe = createProbeFailureReporter();

export function isRunning(pid: number): boolean {
  return isLockProcessRunning(pid, probe(pid));
}

function hasStart(entry: RegisteredProcess): entry is VerifiedRegistered {
  return entry.osStartedAt !== null;
}

function identityCheck(deps: RegisteredProcessDeps) {
  const readStart = deps.readStart ?? ((pid: number) => readRegisteredProcessStart(pid));
  const isAlive = deps.isAlive ?? isRunning;
  return (entry: VerifiedRegistered): Identity => {
    if (!isAlive(entry.pid)) return 'gone';
    const startedAt = readStart(entry.pid);
    if (startedAt === null) return isAlive(entry.pid) ? 'unknown' : 'gone';
    return startedAt === entry.osStartedAt ? 'same' : 'gone';
  };
}

function forget(paths: Paths, pid: number, warn?: (message: string) => void): void {
  try {
    unregisterHostProcess(paths, pid);
  } catch (error) {
    warn?.(
      `the registry entry for pid ${pid} could not be removed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function lockPidReader(deps: RegisteredProcessDeps) {
  return deps.lockPid ?? ((lockDir: string) => readServerLock(lockDir)?.pid ?? null);
}

type RetirePlan = { readonly lockDir: string } | { readonly skipped: string | null };

function retirePlan(entry: RegisteredProcess, deps: RegisteredProcessDeps): RetirePlan {
  if (entry.kind !== 'project-server') return { skipped: null };
  if (entry.lockDir === undefined) return { skipped: 'no server lock folder was recorded for it' };
  const pid = lockPidReader(deps)(entry.lockDir);
  if (pid === null)
    return { skipped: `its server lock in ${entry.lockDir} is missing or unreadable` };
  if (pid !== entry.pid) return { skipped: `its server lock in ${entry.lockDir} names pid ${pid}` };
  return { lockDir: entry.lockDir };
}

function retireHold(outcome: RetireOutcome, waitMs: number, lock: string): RegisteredHold {
  switch (outcome.kind) {
    case 'refused':
      return outcome.blocked
        ? { reason: BLOCKED_REASON, endManually: false, blocked: true }
        : {
            reason: `it refused the retire request (${outcome.message}), so it was not signalled`,
            endManually: true,
          };
    case 'not-running':
      return {
        reason: `${lock} when it was to be asked to retire, but it was still running, so it was not signalled`,
        endManually: true,
      };
    case 'timeout':
      return {
        reason: `it did not finish retiring within ${Math.ceil(waitMs / 1000)} s, so it was not signalled`,
        endManually: false,
        wait: 'retire',
      };
    case 'retired':
      return {
        reason: 'it accepted the retire request but was still running, so it was not signalled',
        endManually: false,
        wait: 'retire',
      };
  }
}

export function brainHold(entry: RegisteredProcess): RegisteredHold | null {
  if (entry.kind !== 'project-server') return null;
  if (entry.projectRoot === undefined)
    return { reason: FOLDER_UNRECORDED_REASON, endManually: true };
  if (entry.projectRoot !== null && gitOperationInProgress(entry.projectRoot))
    return { reason: GIT_OPERATION_REASON, endManually: false, wait: 'git' };
  return null;
}

export function supervisedHold(
  live: Pick<LiveRegistered, 'verified' | 'unverified'>,
  reportingHosts: ReadonlySet<number> = new Set(),
): (entry: RegisteredProcess) => RegisteredHold | null {
  const supervisors = new Set([
    ...reportingHosts,
    ...[...live.verified, ...live.unverified].flatMap((entry) =>
      entry.kind === 'gateway-host' ? [entry.pid] : [],
    ),
  ]);
  return (entry) =>
    entry.kind !== 'gateway-host' && supervisors.has(entry.hostPid)
      ? { reason: supervisedReason(entry.hostPid), endManually: false }
      : null;
}

export function liveRegisteredProcesses(
  paths: Paths,
  deps: RegisteredProcessDeps = {},
  except: ReadonlySet<number> = SELF,
): LiveRegistered {
  const isAlive = deps.isAlive ?? isRunning;
  const identity = identityCheck(deps);
  const verified: VerifiedRegistered[] = [];
  const unverified: RegisteredProcess[] = [];
  const { entries, issues } = scanRegisteredProcesses(
    paths,
    deps.echoReadIssues === false ? undefined : deps.warn,
  );
  for (const entry of entries) {
    if (except.has(entry.pid)) continue;
    const seen = hasStart(entry) ? identity(entry) : isAlive(entry.pid) ? 'unknown' : 'gone';
    if (seen === 'gone') forget(paths, entry.pid, deps.warn);
    else if (seen === 'unknown') unverified.push(entry);
    else if (hasStart(entry)) verified.push(entry);
  }
  return { verified, unverified, ...(issues.length ? { readIssues: issues } : {}) };
}

export async function endRegisteredProcesses(
  paths: Paths,
  deps: RegisteredProcessDeps = {},
  except: ReadonlySet<number> = SELF,
  hold: (entry: RegisteredProcess) => RegisteredHold | null = () => null,
  select: (entry: RegisteredProcess) => boolean = () => true,
): Promise<EndedRegistered> {
  const hasEntry = deps.isAlive ?? isProcessAlive;
  const isAlive = deps.isAlive ?? isRunning;
  const signal = deps.signal ?? ((pid, sig) => process.kill(pid, sig));
  const pollMs = deps.pollMs ?? 100;
  const retireWaitMs = deps.retireWaitMs ?? REGISTERED_RETIRE_WAIT_MS;
  const termGraceMs = deps.termGraceMs ?? REGISTERED_TERM_GRACE_MS;
  const killWaitMs = deps.killWaitMs ?? REGISTERED_KILL_WAIT_MS;
  const retire =
    deps.retire ??
    (async (lockDir: string, timeoutMs: number, pid: number) => {
      const deadlineAt = Date.now() + timeoutMs;
      const leftMs = () => Math.max(0, deadlineAt - Date.now());
      while (readServerLock(lockDir)?.port === 0 && hasEntry(pid) && leftMs() > 0)
        await sleep(pollMs);
      return retireBrainServer(
        lockDir,
        { deadlineAt },
        (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(leftMs()) }),
        Date.now,
        { pid },
      );
    });
  const lockPid = lockPidReader(deps);
  const identity = identityCheck(deps);
  const found = liveRegisteredProcesses(paths, deps, except);
  const live = {
    verified: found.verified.filter(select),
    unverified: found.unverified.filter(select),
  };
  const ended: RegisteredProcess[] = [];
  const signalled = new Set<RegisteredProcess>();
  const left: LeftRegistered[] = [];
  const end = (entry: RegisteredProcess) => {
    forget(paths, entry.pid, deps.warn);
    ended.push(entry);
  };
  const leave = (entry: RegisteredProcess, reason: string, kept?: RegisteredHold) =>
    left.push(kept === undefined ? { entry, reason, endManually: true } : { entry, ...kept });
  const supervised = supervisedHold(found);
  const held = (entry: RegisteredProcess) => {
    const kept = supervised(entry) ?? brainHold(entry) ?? hold(entry);
    if (kept) left.push({ entry, ...kept });
    return kept !== null;
  };
  const targets = live.verified.filter((entry) => !held(entry));
  for (const entry of live.unverified) if (!held(entry)) leave(entry, UNVERIFIED_REASON);
  const retiring: { readonly entry: VerifiedRegistered; readonly lockDir: string }[] = [];
  const signalling: VerifiedRegistered[] = [];
  for (const entry of targets) {
    const plan = retirePlan(entry, deps);
    if ('lockDir' in plan) retiring.push({ entry, lockDir: plan.lockDir });
    else {
      if (plan.skipped !== null)
        deps.warn?.(
          `${entry.kind} pid ${entry.pid} was not asked to retire: ${plan.skipped}, so it will be signalled`,
        );
      signalling.push(entry);
    }
  }
  const goneBy = async ({ pid }: VerifiedRegistered, deadline: number): Promise<boolean> => {
    while (hasEntry(pid) && Date.now() < deadline)
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    return !hasEntry(pid) || !isAlive(pid);
  };
  const retireOne = async ({ entry, lockDir }: (typeof retiring)[number]) => {
    const now = identity(entry);
    if (now === 'gone') return end(entry);
    if (now === 'unknown') return leave(entry, UNVERIFIED_REASON);
    const deadline = Date.now() + retireWaitMs;
    const wasDraining = readServerLock(lockDir)?.draining === true;
    const outcome = await retire(lockDir, retireWaitMs, entry.pid).catch(
      (error: unknown): RetireOutcome =>
        lockPid(lockDir) === entry.pid
          ? {
              kind: 'refused',
              reason: 'not-asked',
              message: error instanceof Error ? error.message : String(error),
            }
          : { kind: 'not-running' },
    );
    if (outcome.kind === 'refused' && outcome.reason === 'no-answer')
      return killAt(entry, deadline, () => {
        const holder = lockPid(lockDir);
        if (holder !== entry.pid)
          return { reason: lockFound(entry.pid, lockDir, holder), endManually: true };
        if (readServerLock(lockDir)?.draining !== true) return brainHold(entry);
        return wasDraining
          ? (brainHold(entry) ?? {
              reason: 'it was shutting down already and has not finished',
              endManually: true,
            })
          : { reason: 'it is still shutting down', endManually: false, wait: 'retire' };
      });
    const lock = lockFound(entry.pid, lockDir, lockPid(lockDir));
    if (outcome.kind === 'retired' || outcome.kind === 'not-running') await goneBy(entry, deadline);
    if (!isAlive(entry.pid)) return end(entry);
    const kept = retireHold(outcome, retireWaitMs, lock);
    leave(entry, kept.reason, kept);
  };
  const deliver = (
    entry: VerifiedRegistered,
    sig: NodeJS.Signals,
    holdNow: () => RegisteredHold | null,
  ): Delivery => {
    const kept = holdNow();
    const now = identity(entry);
    if (now !== 'same') return now;
    if (kept !== null) return kept;
    try {
      signal(entry.pid, sig);
      return 'same';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? String(error);
      return code === 'ESRCH'
        ? 'gone'
        : { reason: `the ${sig} signal could not be delivered (${code})`, endManually: true };
    }
  };
  const settle = (entry: VerifiedRegistered, result: Delivery, unknownReason: string) => {
    if (result === 'gone') end(entry);
    else if (result === 'unknown') leave(entry, unknownReason);
    else if (typeof result === 'object') leave(entry, result.reason, result);
    return result === 'same';
  };
  const send = (
    entry: VerifiedRegistered,
    sig: NodeJS.Signals,
    holdNow: () => RegisteredHold | null = () => null,
  ): boolean => {
    const sent = settle(
      entry,
      deliver(entry, sig, holdNow),
      signalled.has(entry) ? SIGNALLED_UNVERIFIED_REASON : UNVERIFIED_REASON,
    );
    if (sent) signalled.add(entry);
    return sent;
  };
  const killAt = async (
    entry: VerifiedRegistered,
    deadline: number,
    holdNow: () => RegisteredHold | null,
  ) => {
    if (await goneBy(entry, deadline)) return end(entry);
    if (!send(entry, 'SIGKILL', holdNow)) return;
    if (await goneBy(entry, Date.now() + killWaitMs)) end(entry);
    else leave(entry, SURVIVOR_REASON);
  };
  const signalOne = async (entry: VerifiedRegistered) => {
    if (send(entry, 'SIGTERM'))
      await killAt(entry, Date.now() + termGraceMs, () => brainHold(entry));
  };
  await Promise.all([...retiring.map(retireOne), ...signalling.map(signalOne)]);
  return {
    ended,
    signalled: [...signalled].filter((entry) => ended.includes(entry)),
    left,
    ...(found.readIssues && { readIssues: found.readIssues }),
  };
}
