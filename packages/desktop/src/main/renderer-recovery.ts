type RenderProcessGoneReason =
  | 'clean-exit'
  | 'abnormal-exit'
  | 'killed'
  | 'crashed'
  | 'oom'
  | 'launch-failed'
  | 'integrity-failure'
  | 'memory-eviction';

export interface RecoverableWebContents {
  readonly id: number;
  reload(): void;
  isDestroyed(): boolean;
  getOSProcessId(): number;
}

export function hasNoPage(contents: Pick<RecoverableWebContents, 'getOSProcessId'>): boolean {
  return contents.getOSProcessId() === 0;
}

export interface RecoverableWindow {
  readonly webContents: RecoverableWebContents;
  isDestroyed(): boolean;
  isFocused(): boolean;
  destroy(): void;
  on(event: 'blur' | 'focus', listener: () => void): unknown;
  on(event: 'close', listener: (event: { readonly defaultPrevented: boolean }) => void): unknown;
}

export interface RenderProcessGoneDetails {
  reason: RenderProcessGoneReason;
  exitCode?: number;
}

interface RecoveryLogger {
  info(payload: Record<string, unknown>, msg: string): void;
  warn(payload: Record<string, unknown>, msg: string): void;
}

export interface RendererRecoveryDeps {
  now: () => number;
  logger: RecoveryLogger;
  appEnding: () => boolean;
  defer: (fn: () => void) => void;
  reload: (contents: RecoverableWebContents) => void;
  promptManualRecovery: (
    contents: RecoverableWebContents,
    info: PromptInfo,
  ) => Promise<RecoveryAnswer>;
  loopWindowMs?: number;
  maxAutoReloads?: number;
  maxLifetimeAutoReloads?: number;
}

export type RecoveryAnswer = 'reload' | 'declined';

interface PromptInfo {
  reason: RenderProcessGoneReason;
  exitCode?: number;
  crashesInWindow: number;
  lifetimeAutoReloads: number;
  contentsId: number;
}

export interface RendererRecovery {
  watchWindow(window: RecoverableWindow): void;
  pageLoaded(contents: RecoverableWebContents): void;
  handleRenderProcessGone(
    contents: RecoverableWebContents,
    details: RenderProcessGoneDetails,
  ): void;
  dispose(contents: RecoverableWebContents): void;
}

const RECOVERABLE_REASONS = new Set<RenderProcessGoneReason>([
  'crashed',
  'oom',
  'launch-failed',
  'integrity-failure',
]);

const REASONS_AN_ENDING_APP_GIVES_TOO = new Set<RenderProcessGoneReason>([
  'clean-exit',
  'killed',
  'abnormal-exit',
]);

const APP_ENDING_SHOWS_WITHIN_MS = 10_000;
const CLICK_SETTLES_MS = 400;
const DEFAULT_LOOP_WINDOW_MS = 60_000;
const DEFAULT_MAX_AUTO_RELOADS = 1;
const DEFAULT_MAX_LIFETIME_AUTO_RELOADS = 5;

interface PerContentsState {
  windowStartedAt: number;
  crashes: number;
  autoReloads: number;
  lifetimeAutoReloads: number;
  promptPending: boolean;
  declined: { readonly crash: PromptInfo; readonly windowLeft: boolean } | null;
}

export function createRendererRecovery(deps: RendererRecoveryDeps): RendererRecovery {
  const states = new Map<RecoverableWebContents, PerContentsState>();
  const haveLoadedAPage = new WeakSet<RecoverableWebContents>();
  const waits = new Map<RecoverableWebContents, ReturnType<typeof setTimeout>>();
  const loopWindowMs = deps.loopWindowMs ?? DEFAULT_LOOP_WINDOW_MS;
  const maxAutoReloads = deps.maxAutoReloads ?? DEFAULT_MAX_AUTO_RELOADS;
  const maxLifetimeAutoReloads = deps.maxLifetimeAutoReloads ?? DEFAULT_MAX_LIFETIME_AUTO_RELOADS;

  const stopWaiting = (contents: RecoverableWebContents): void => {
    clearTimeout(waits.get(contents));
    waits.delete(contents);
  };

  const onceTheAppStays = (
    contents: RecoverableWebContents,
    { reason }: RenderProcessGoneDetails,
    act: () => void,
    endingLogged = false,
  ): void => {
    stopWaiting(contents);
    const wait = setTimeout(() => {
      waits.delete(contents);
      if (contents.isDestroyed()) return;
      const line = { reason, contentsId: contents.id };
      if (!hasNoPage(contents)) {
        deps.logger.info(
          { event: 'renderer-recovery.page-already-back', ...line },
          'the page came back another way during the wait',
        );
      } else if (deps.appEnding()) {
        if (!endingLogged)
          deps.logger.info(
            { event: 'renderer-recovery.app-ending', ...line },
            'the app is ending — the page stays away unless the app stays',
          );
        onceTheAppStays(contents, { reason }, act, true);
      } else act();
    }, APP_ENDING_SHOWS_WITHIN_MS);
    waits.set(contents, wait);
  };

  const reloadUnlessTheAppEnds = (
    contents: RecoverableWebContents,
    crash: PromptInfo,
    reload: () => void,
  ): void => {
    try {
      if (contents.isDestroyed()) {
        deps.logger.info(
          { event: 'renderer-recovery.reload-abandoned', ...crash },
          'window closed before its reload — nothing left to reload',
        );
      } else if (deps.appEnding()) {
        onceTheAppStays(contents, crash, () => reloadUnlessTheAppEnds(contents, crash, reload));
      } else reload();
    } catch (err: unknown) {
      deps.logger.warn(
        { event: 'renderer-recovery.reload-failed', ...crash, err },
        'renderer reload threw past the destroyed guard — window stays blank',
      );
    }
  };

  const ask = (
    contents: RecoverableWebContents,
    state: PerContentsState,
    crash: PromptInfo,
  ): void => {
    state.promptPending = true;
    state.declined = null;
    const settle = (declined: PerContentsState['declined']) => {
      const current = states.get(contents);
      if (current === undefined) return;
      current.promptPending = false;
      current.declined = declined;
    };
    const settleAndLog = (err: unknown, msg: string) => {
      settle(null);
      deps.logger.warn({ event: 'renderer-recovery.prompt-failed', ...crash, err }, msg);
    };
    try {
      deps.promptManualRecovery(contents, crash).then(
        (answer) => {
          const stands = answer === 'declined' && !waits.has(contents);
          settle(stands ? { crash, windowLeft: false } : null);
          if (answer === 'reload') reloadUnlessTheAppEnds(contents, crash, () => contents.reload());
        },
        (err: unknown) => settleAndLog(err, 'recovery prompt rejected'),
      );
    } catch (err: unknown) {
      settleAndLog(err, 'recovery prompt threw synchronously');
    }
  };

  const recovery = {
    watchWindow(window: RecoverableWindow): void {
      const contents = window.webContents;
      window.on('close', (event) => {
        if (!hasNoPage(contents)) return;
        deps.defer(() => {
          if (!event.defaultPrevented && !window.isDestroyed()) window.destroy();
        });
      });
      let clickSettles: ReturnType<typeof setTimeout> | undefined;
      window.on('blur', () => {
        clearTimeout(clickSettles);
        const state = states.get(contents);
        if (state?.declined) state.declined = { ...state.declined, windowLeft: true };
      });
      const askAgain = () => {
        if (window.isDestroyed() || !window.isFocused() || !hasNoPage(contents)) return;
        const state = states.get(contents);
        if (!state?.declined?.windowLeft || deps.appEnding()) return;
        deps.logger.info(
          { event: 'renderer-recovery.asking-again', ...state.declined.crash },
          'the user came back to a window whose page is gone',
        );
        ask(contents, state, state.declined.crash);
      };
      window.on('focus', () => {
        if (states.get(contents)?.declined?.windowLeft)
          clickSettles = setTimeout(askAgain, CLICK_SETTLES_MS);
      });
    },
    pageLoaded(contents: RecoverableWebContents): void {
      haveLoadedAPage.add(contents);
    },
    handleRenderProcessGone(
      contents: RecoverableWebContents,
      details: RenderProcessGoneDetails,
    ): void {
      stopWaiting(contents);
      const answered = states.get(contents);
      if (answered !== undefined) answered.declined = null;
      if (!haveLoadedAPage.has(contents) || RECOVERABLE_REASONS.has(details.reason)) {
        recovery.recover(contents, details);
        return;
      }
      const line = {
        reason: details.reason,
        ...(details.exitCode !== undefined ? { exitCode: details.exitCode } : {}),
        contentsId: contents.id,
      };
      if (REASONS_AN_ENDING_APP_GIVES_TOO.has(details.reason)) {
        deps.logger.info(
          { event: 'renderer-recovery.waiting', ...line },
          'renderer ended without a crash — reloading the window shortly unless the app is ending',
        );
        onceTheAppStays(contents, details, () => recovery.recover(contents, details));
      } else {
        deps.logger.warn(
          { event: 'renderer-recovery.ignored', ...line },
          'renderer process gone for a reason recovery does not act on',
        );
      }
    },
    recover(contents: RecoverableWebContents, details: RenderProcessGoneDetails): void {
      if (contents.isDestroyed()) {
        states.delete(contents);
        return;
      }

      const nowMs = deps.now();
      const prior = states.get(contents);
      const state: PerContentsState =
        prior === undefined || nowMs - prior.windowStartedAt > loopWindowMs
          ? {
              windowStartedAt: nowMs,
              crashes: 0,
              autoReloads: 0,
              lifetimeAutoReloads: prior?.lifetimeAutoReloads ?? 0,
              promptPending: prior?.promptPending ?? false,
              declined: null,
            }
          : prior;
      state.crashes += 1;
      state.declined = null;
      states.set(contents, state);

      const crashFields = {
        reason: details.reason,
        ...(details.exitCode !== undefined ? { exitCode: details.exitCode } : {}),
        crashesInWindow: state.crashes,
        lifetimeAutoReloads: state.lifetimeAutoReloads,
        contentsId: contents.id,
      };

      if (state.promptPending) {
        deps.logger.info(
          { event: 'renderer-recovery.prompt-suppressed', ...crashFields },
          'recovery prompt is already open for this window',
        );
        return;
      }

      const windowBudgetSpent = state.autoReloads >= maxAutoReloads;
      const lifetimeBudgetSpent = state.lifetimeAutoReloads >= maxLifetimeAutoReloads;

      if (windowBudgetSpent || lifetimeBudgetSpent) {
        deps.logger.warn(
          {
            event: 'renderer-recovery.loop-detected',
            ...crashFields,
            exhausted: lifetimeBudgetSpent ? 'lifetime' : 'window',
          },
          'renderer died again after an automatic reload — asking the user instead of reloading',
        );
        ask(contents, state, crashFields);
        return;
      }

      state.autoReloads += 1;
      state.lifetimeAutoReloads += 1;
      deps.logger.info(
        {
          event: 'renderer-recovery.reloading',
          ...crashFields,
          autoReloads: state.autoReloads,
          lifetimeAutoReloads: state.lifetimeAutoReloads,
        },
        'renderer died — reloading the window automatically',
      );
      /*
       * UPSTREAM(electron/electron#51900): the re-entrancy is fixed at or below
       * the pinned version, and this deferral deliberately outlives the fix —
       * the deferral window is observable contract (the reload-abandoned
       * branch), so removing it is its own decision, not a version-bump effect.
       */
      deps.defer(() => reloadUnlessTheAppEnds(contents, crashFields, () => deps.reload(contents)));
    },
    dispose(contents: RecoverableWebContents): void {
      stopWaiting(contents);
      states.delete(contents);
    },
  };
  return recovery;
}
