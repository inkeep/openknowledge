import { existsSync } from 'node:fs';
import { currentCliCommandName, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import {
  isSandboxBlockedError,
  someErrorCause,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { boundedCauseCode } from '@inkeep/openknowledge-core/util/cause-code';
import {
  HEALTH_PROBE_PATH,
  LOCK_FILE_ACCESS_REMEDY,
  resolveLockDir,
} from '@inkeep/openknowledge-server';
import { lockBaseUrl, type ProcessLockMetadata } from '@inkeep/openknowledge-server/cli-support';
import { endProcessAdvice } from '../end-process-advice.ts';
import {
  describeForeignHostRemedy,
  describeForeignOwner,
  describeLockOwnershipRefusal,
  describeUnconfirmedHolder,
  describeUnconfirmedHolderLockRemoval,
  inspectLock,
  type LockState,
  unconfirmedLockHolder,
} from '../lock-state.ts';
import type { CheckContext, CheckDefinition, CheckResult } from './types.ts';

interface ServerLockCheckDeps {
  inspect?: (lockDir: string) => LockState;
}

const ANSWER_TIMEOUT_MS = 4000;

const STALE_LOCK_REMEDY =
  "Nothing to do: the brain's server replaces a stale lock when it next starts.";

function stuckServerRemedy(pid: number): string {
  const command = currentCliCommandName();
  return `Run \`${command} stop <brain>\` with the brain's name from \`${command} ps\`. If that finds nothing to stop, the server was started another way. ${endProcessAdvice(pid)}`;
}

function innermostCause(error: unknown): unknown {
  return error instanceof Error && error.cause !== undefined ? innermostCause(error.cause) : error;
}

function refusedOnTheWay(error: unknown): boolean {
  return (
    isSandboxBlockedError(error) ||
    someErrorCause(error, (cause) => cause.message.startsWith('Proxy response ('))
  );
}

async function askHealth(
  baseUrl: string,
): Promise<{ health: 'well' } | { health: 'not-allowed' | 'no-answer'; reason: string }> {
  try {
    const { ok, status } = await fetch(new URL(HEALTH_PROBE_PATH, baseUrl), {
      headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
      redirect: 'manual',
    });
    return ok ? { health: 'well' } : { health: 'not-allowed', reason: `HTTP ${status}` };
  } catch (error) {
    const code = error instanceof Error ? boundedCauseCode(error.cause) : undefined;
    return {
      health: refusedOnTheWay(error) ? 'not-allowed' : 'no-answer',
      reason: code ?? String(innermostCause(error)),
    };
  }
}

async function checkConfirmedServer({
  lock,
  lockPath,
}: {
  lock: ProcessLockMetadata;
  lockPath: string;
}): Promise<CheckResult> {
  const { pid, port } = lock;
  const detail = `lockPath: ${lockPath}; port: ${port}; started: ${lock.startedAt}`;
  const baseUrl = lockBaseUrl(lock);
  if (lock.draining === true || baseUrl === null) {
    return {
      name: 'server-lock',
      status: 'warn',
      summary: `server (pid ${pid}) is still ${lock.draining === true ? 'shutting down' : 'starting'}`,
      remediation: `Wait a moment and check again. If it stays like this: ${stuckServerRemedy(pid)}`,
      detail,
    };
  }
  const answer = await askHealth(baseUrl);
  switch (answer.health) {
    case 'well':
      return {
        name: 'server-lock',
        status: 'pass',
        summary: `server running (pid ${pid}, port ${port})`,
        detail,
      };
    case 'not-allowed':
      return {
        name: 'server-lock',
        status: 'warn',
        summary: `server (pid ${pid}) couldn't be asked from here`,
        remediation:
          "Something between this command and the server refused the call, such as an agent's sandbox. Run this check outside it.",
        detail: `${detail}; reason: ${answer.reason}`,
      };
    case 'no-answer':
      return {
        name: 'server-lock',
        status: 'fail',
        summary: `server (pid ${pid}) does not answer on port ${port}`,
        remediation: stuckServerRemedy(pid),
        detail: `${detail}; reason: ${answer.reason}`,
      };
  }
}

export function makeServerLockCheck(deps: ServerLockCheckDeps = {}): CheckDefinition {
  const inspect = deps.inspect ?? ((dir) => inspectLock(dir, 'server'));
  return {
    name: 'server-lock',
    run: async (ctx: CheckContext): Promise<CheckResult> => {
      const lockDir = resolveLockDir(ctx.cwd);
      const state = inspect(lockDir);
      switch (state.status) {
        case 'missing':
          return existsSync(lockDir)
            ? { name: 'server-lock', status: 'pass', summary: 'no server holding the lock' }
            : {
                name: 'server-lock',
                status: 'pass',
                summary: `no server lock (no \`${OPENKNOWLEDGE_DIR}/local/\` yet)`,
              };
        case 'alive': {
          const holder = unconfirmedLockHolder(state);
          if (holder !== undefined) {
            return {
              name: 'server-lock',
              status: 'fail',
              summary: `server lock held by pid ${holder.pid} on this host, whose identity is unconfirmed`,
              remediation: `${describeUnconfirmedHolder(holder)} ${describeUnconfirmedHolderLockRemoval(holder.lockPath)}`,
              detail: `lockPath: ${holder.lockPath}; port: ${state.lock.port}; started: ${state.lock.startedAt}; identityCause: ${holder.cause}`,
            };
          }
          return checkConfirmedServer(state);
        }
        case 'foreign-owner':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: 'server.lock is a symbolic link or belongs to another user',
            remediation: describeLockOwnershipRefusal(state),
            detail: `lockPath: ${state.lockPath}`,
          };
        case 'unverified-owner':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: `unverified owner; recorded pid ${state.pid} is alive locally`,
            remediation: describeLockOwnershipRefusal(state),
            detail: `lockPath: ${state.lockPath}; pid: ${state.pid}`,
          };
        case 'foreign-host':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: `server lock ${describeForeignOwner(state.lock)}`,
            remediation: describeForeignHostRemedy(state),
            detail: `lockPath: ${state.lockPath}; pid: ${state.lock.pid}`,
          };
        case 'dead-pid':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: `stale lock for non-existent pid ${state.lock.pid}`,
            remediation: STALE_LOCK_REMEDY,
            detail: `lockPath: ${state.lockPath}`,
          };
        case 'reused-pid':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: `stale lock; recorded pid ${state.lock.pid} now belongs to another process`,
            remediation: STALE_LOCK_REMEDY,
            detail: `lockPath: ${state.lockPath}`,
          };
        case 'read-error':
          return {
            name: 'server-lock',
            status: 'fail',
            summary: state.obstruction
              ? `server.lock directory obstructed at ${state.obstruction}`
              : 'server.lock could not be read',
            remediation: state.obstruction
              ? `Confirm no OpenKnowledge server is using this folder, then move the file or link at ${state.obstruction} aside, leaving any link target where it is, create a regular folder at that path and retry.`
              : LOCK_FILE_ACCESS_REMEDY,
            detail: `${state.lockPath}: ${state.error}`,
          };
        case 'corrupt':
          return {
            name: 'server-lock',
            status: 'warn',
            summary: 'server.lock is corrupt (unparseable or invalid pid)',
            remediation: `Delete ${state.lockPath} and rerun.`,
          };
        default: {
          const _exhaustive: never = state;
          return _exhaustive;
        }
      }
    },
  };
}
