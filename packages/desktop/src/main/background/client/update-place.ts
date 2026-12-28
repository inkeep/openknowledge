import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { currentDesktopProduct } from '@inkeep/openknowledge-core/constants/product';
import {
  type BackgroundHostPaths,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
} from '@inkeep/openknowledge-core/server';
import { acquireProcessLock, readProcessLockDetailed } from '@inkeep/openknowledge-server';
import type { DesktopLogger } from '../../desktop-logger.ts';
import { hostOwnerLockClaimer } from '../../host-owner-lock.ts';
import { BackgroundHostDrainError } from './update-drain.ts';

const PLACE_POLL_MS = 50;
export const PLACE_HELD_AT_MOST_MS = 3 * 60_000;

export type LeavePlace = () => boolean;

interface UpdatePlaceDeps {
  readonly paths: BackgroundHostPaths;
  readonly version: string;
  readonly startWaitMs: number;
  readonly endHost: () => Promise<boolean>;
  readonly logger: Pick<DesktopLogger, 'warn'>;
}

function processIsRecorded({ runDir }: BackgroundHostPaths): boolean {
  return readProcessLockDetailed({ lockName: 'gateway', lockDir: runDir }).status === 'live';
}

function claimPlace({ paths, version }: UpdatePlaceDeps): LeavePlace | 'held' | 'unknown' {
  ensurePrivateRunDir(paths);
  writeFileSync(paths.ownerLockPath, '', { flag: 'a', mode: 0o600 });
  const owner = hostOwnerLockClaimer()(paths.ownerLockPath);
  if (typeof owner === 'string') return owner;
  try {
    const { gatewayPort } = currentDesktopProduct();
    const record = acquireProcessLock({
      lockName: 'gateway',
      lockDir: paths.runDir,
      metadata: {
        port: gatewayPort,
        url: `http://127.0.0.1:${gatewayPort}`,
        runtimeVersion: version,
        worktreeRoot: paths.stateRoot,
        host: 'app',
        tokenPath: paths.tokenPath,
        controlSocket: paths.controlSocketPath,
        discoveryVersion: GATEWAY_DISCOVERY_VERSION,
        draining: true,
      },
    });
    let held = true;
    return () => {
      if (!held) return true;
      record.release();
      if (processIsRecorded(paths)) return false;
      owner.release();
      held = false;
      return true;
    };
  } catch (error) {
    owner.release();
    throw error;
  }
}

function leftInTime(leave: LeavePlace, logger: UpdatePlaceDeps['logger']): LeavePlace {
  const timer = setTimeout(() => {
    if (!leave()) return;
    logger.warn(
      { heldMs: PLACE_HELD_AT_MOST_MS },
      'the update did not install in time, so the app gave up the place of the background process and a command can start one again',
    );
  }, PLACE_HELD_AT_MOST_MS);
  timer.unref();
  return () => {
    clearTimeout(timer);
    return leave();
  };
}

export async function takePlaceForUpdate(deps: UpdatePlaceDeps): Promise<LeavePlace | null> {
  const startedBy = Date.now() + deps.startWaitMs;
  const notHeld = (fields: Record<string, unknown>) => {
    deps.logger.warn(
      fields,
      'the app could not keep the place of the background process it ended for an update, so a command can start one before the installer does',
    );
    return null;
  };
  for (;;) {
    let place: ReturnType<typeof claimPlace>;
    try {
      place = claimPlace(deps);
    } catch (err) {
      return notHeld({ err });
    }
    if (typeof place === 'function') return leftInTime(place, deps.logger);
    if (place === 'unknown' && !processIsRecorded(deps.paths)) return notHeld({ place });
    if (Date.now() >= startedBy) throw new BackgroundHostDrainError('incomplete', 'timeout');
    await sleep(PLACE_POLL_MS);
    if (!(await deps.endHost())) return null;
  }
}
