import { type PollingState, pollingState } from '@inkeep/openknowledge-core/cloud-constants';
import type { PowerMonitor } from 'electron';
import type { AppWindowHandle, AppWindowRegistry } from './app-windows/registry.ts';

const UNLOCK_CHECK_MS = 5_000;

export function watchDesktopPolling({
  platform,
  powerMonitor,
  registry,
  reportPollingState,
  onWake,
}: {
  platform: NodeJS.Platform;
  powerMonitor: Pick<PowerMonitor, 'getSystemIdleState' | 'getSystemIdleTime'> & {
    on(event: 'lock-screen' | 'unlock-screen' | 'resume', listener: () => void): void;
  };
  registry: AppWindowRegistry<AppWindowHandle>;
  reportPollingState: (state: PollingState) => void;
  onWake: () => void;
}) {
  let locked = false;
  let unlockCheck: ReturnType<typeof setInterval> | undefined;
  function update(idleMs: number | 'locked'): PollingState {
    const lockedNow = idleMs === 'locked';
    if (lockedNow !== locked) {
      locked = lockedNow;
      if (platform === 'linux') {
        if (locked) unlockCheck = setInterval(sample, UNLOCK_CHECK_MS).unref();
        else clearInterval(unlockCheck);
      }
      for (const { id } of registry.windows()) registry.send(id, 'ok:screen-lock', locked);
    }
    const state = pollingState(idleMs);
    reportPollingState(state);
    return state;
  }
  const sample = () =>
    update(
      powerMonitor.getSystemIdleState(1) === 'locked'
        ? 'locked'
        : powerMonitor.getSystemIdleTime() * 1_000,
    );
  sample();
  powerMonitor.on('lock-screen', () => update('locked'));
  powerMonitor.on('unlock-screen', () => {
    update(0);
    onWake();
  });
  powerMonitor.on('resume', () => {
    sample();
    onWake();
  });
  return {
    sample,
    isLocked: () => locked,
    windowLoaded(webContentsId: number) {
      const window = registry.byWebContents(webContentsId);
      if (window) registry.send(window.id, 'ok:screen-lock', locked);
    },
  };
}
