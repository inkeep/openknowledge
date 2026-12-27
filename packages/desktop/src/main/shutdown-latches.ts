import type { DesktopLogger } from './desktop-logger.ts';

export type ShutdownLatchReason =
  | 'session-end'
  | 'before-quit'
  | 'prepare-for-relaunch'
  | 'before-quit-for-update';

export type QuitCancelSource =
  | 'person-stayed'
  | 'question-withdrawn'
  | 'page-refused-unload'
  | 'uninstall-window'
  | 'update-quit-postponed'
  | 'update-install-cancelled';

export interface ShutdownLatchesDeps {
  captureRestoreSnapshot(reason: ShutdownLatchReason): void;
  discardRestoreSnapshot(): void;
  focusTrackingResumed(): void;
  logger: Pick<DesktopLogger, 'info'>;
}

export function createShutdownLatches(deps: ShutdownLatchesDeps) {
  let latchedFor: ShutdownLatchReason | null = null;

  return {
    latch(reason: ShutdownLatchReason): void {
      if (latchedFor !== null) {
        if (latchedFor === 'prepare-for-relaunch') latchedFor = reason;
        return;
      }
      latchedFor = reason;
      deps.logger.info({ reason }, 'project focus tracking frozen for shutdown');
      deps.captureRestoreSnapshot(reason);
    },
    release(source: QuitCancelSource): void {
      if (latchedFor === null) return;
      if (source === 'update-install-cancelled' && latchedFor !== 'prepare-for-relaunch') return;
      const reason = latchedFor;
      latchedFor = null;
      deps.discardRestoreSnapshot();
      deps.logger.info({ reason, source }, 'project focus tracking resumed after a cancelled quit');
      deps.focusTrackingResumed();
    },
    latched(): boolean {
      return latchedFor !== null;
    },
  };
}
