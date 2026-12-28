import type { OkUpdateRelaunchBlockedReason } from '@inkeep/openknowledge-core/desktop-bridge';
import type { QuitEventLike } from './terminal-quit-drain.ts';

export interface UpdatePreparationDeps {
  selected(): boolean;
  postponeQuit(reason: OkUpdateRelaunchBlockedReason): boolean;
  unexpectedFailure(): void;
  prepare(): Promise<OkUpdateRelaunchBlockedReason | undefined>;
  handOffBeforeQuit?(): Promise<unknown>;
  restore(): void;
  releaseInstallSnapshot?(): void;
  blocked(reason: OkUpdateRelaunchBlockedReason): void;
  defer(callback: () => void): void;
  quit(): void;
}

export function createUpdatePreparation(deps: UpdatePreparationDeps) {
  let epoch = 0;
  let ready = false;
  let fromIcon = false;
  let pending: Promise<OkUpdateRelaunchBlockedReason | undefined> | null = null;
  let quitPending = false;
  let startedAgain = false;

  const prepare = (): Promise<OkUpdateRelaunchBlockedReason | undefined> => {
    if (ready) return Promise.resolve(undefined);
    if (pending !== null) return pending;
    const attempt = ++epoch;
    const operation = deps.prepare().then(
      (reason) => reason,
      (): OkUpdateRelaunchBlockedReason => {
        deps.unexpectedFailure();
        return 'cloud-drain-incomplete';
      },
    );
    pending = operation.then((reason) => {
      pending = null;
      if (attempt !== epoch) {
        if (reason === undefined) deps.restore();
        return 'cloud-drain-incomplete';
      }
      ready = reason === undefined;
      return reason;
    });
    return pending;
  };

  return {
    prepare,
    requestQuit(source: 'app' | 'icon') {
      if (source === 'icon') fromIcon = true;
      deps.quit();
    },
    preparedQuit(): 'app' | 'icon' | null {
      if (!ready) return null;
      return fromIcon ? 'icon' : 'app';
    },
    holdsQuit(): boolean {
      return quitPending;
    },
    noteStart(): void {
      if (quitPending || ready) startedAgain = true;
    },
    startedAgain(): boolean {
      return startedAgain;
    },
    capture() {
      const captured = epoch;
      return () => ready && captured === epoch;
    },
    cancel() {
      epoch += 1;
      fromIcon = false;
      ready = false;
      quitPending = false;
      startedAgain = false;
      deps.releaseInstallSnapshot?.();
      deps.restore();
    },
    beforeQuit(event: QuitEventLike): boolean {
      if (ready) epoch += 1;
      if (!deps.selected() || ready) return false;
      event.preventDefault();
      if (quitPending) return true;
      quitPending = true;
      const operation = prepare();
      const attempt = epoch;
      void operation.then((reason) => {
        if (attempt !== epoch) return;
        if (reason !== undefined) {
          quitPending = false;
          startedAgain = false;
          if (deps.postponeQuit(reason)) {
            const postponed = ++epoch;
            ready = false;
            deps.restore();
            deps.defer(() => {
              if (postponed === epoch && !deps.selected()) deps.quit();
            });
          } else deps.blocked(reason);
          return;
        }
        const proceed = (): void =>
          deps.defer(() => {
            if (attempt !== epoch || !ready) return;
            quitPending = false;
            deps.quit();
          });
        if (deps.handOffBeforeQuit) void deps.handOffBeforeQuit().then(proceed, proceed);
        else proceed();
      });
      return true;
    },
  };
}
