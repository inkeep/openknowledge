import type { Page } from '@playwright/test';

export const DOCK_REVEAL_BUDGET_MS = 2_000;
export const DOCK_REVEAL_WATCH_CEILING_MS = 5_000;

export interface DockRevealSample {
  at: number;
  revealed: boolean;
}

export type DockRevealReading =
  | { readonly revealed: false; readonly reason: string }
  | { readonly revealed: true; readonly elapsedMs: number };

export interface DockRevealSteps {
  armProbe: () => Promise<DockRevealSample>;
  watchForReveal: () => Promise<number>;
  triggerReveal: () => Promise<number>;
}

export interface DockRevealWindow extends Window {
  startDockReveal?: () => void;
  dockRevealWatch?: Promise<number | null>;
}

export function dockRevealProbe([panelId, ceilingMs]: readonly [string, number]): DockRevealSample {
  const isRevealed = (element: Element | null): boolean => {
    if (element === null) return false;
    if (!element.checkVisibility()) return false;
    if (getComputedStyle(element).visibility !== 'visible') return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const revealed = isRevealed(document.getElementById(panelId));
  const at = performance.now();
  if (revealed) return { at, revealed };

  let deadline: number;
  let frame: number;
  let timeout: ReturnType<typeof setTimeout>;
  const { promise, resolve, reject } = Promise.withResolvers<number | null>();
  const stop = () => {
    clearTimeout(timeout);
    cancelAnimationFrame(frame);
  };

  const sampleFrame = () => {
    try {
      const visible = isRevealed(document.getElementById(panelId));
      const stamp = performance.now();
      if (stamp >= deadline || visible) {
        stop();
        resolve(stamp < deadline ? stamp : null);
        return;
      }
      frame = requestAnimationFrame(sampleFrame);
    } catch (error) {
      stop();
      reject(error);
    }
  };
  const renderer: DockRevealWindow = window;
  renderer.startDockReveal = () => {
    delete renderer.startDockReveal;
    if (isRevealed(document.getElementById(panelId))) {
      throw new Error('terminal dock was already revealed before dispatch');
    }
    deadline = performance.now() + ceilingMs;
    timeout = setTimeout(() => {
      stop();
      resolve(null);
    }, ceilingMs);
    frame = requestAnimationFrame(sampleFrame);
  };
  void promise.catch(() => {});
  renderer.dockRevealWatch = promise;
  return { at, revealed };
}

export function readDockRevealElapsed(dispatchedAt: number, stampedAt: number): DockRevealReading {
  const pending = (reason: string): DockRevealReading => ({ revealed: false, reason });
  if (!Number.isFinite(stampedAt)) {
    return pending(`terminal dock reveal stamped a non-finite mark ${stampedAt}`);
  }
  if (stampedAt < dispatchedAt) {
    return pending(
      `terminal dock reveal stamped ${stampedAt}, before the toggle was dispatched at ${dispatchedAt}`,
    );
  }
  return { revealed: true, elapsedMs: stampedAt - dispatchedAt };
}

export async function measureDockRevealMs({
  armProbe,
  watchForReveal,
  triggerReveal,
}: DockRevealSteps): Promise<{ dispatchedAt: number; elapsedMs: number }> {
  const armed = await armProbe();
  if (armed.revealed) {
    throw new Error(
      'terminal dock was already revealed when the probe was armed, so the toggle revealed nothing',
    );
  }
  if (!Number.isFinite(armed.at)) {
    throw new Error(`dock reveal probe armed at a non-finite mark ${armed.at}`);
  }

  const settled = watchForReveal().then(
    (stampedAt) => ({ stamped: true, stampedAt }) as const,
    (error: unknown) => ({ stamped: false, error }) as const,
  );
  let dispatchedAt: number;
  try {
    // STOP: triggerReveal has to call startDockReveal() in the editor before it dispatches the toggle. That call starts the frame sampling and the ceiling, so without it the watch neither stamps a reveal nor times out.
    dispatchedAt = await triggerReveal();
  } catch (triggerFailure) {
    void settled.then((abandoned) => {
      if (abandoned.stamped) return;
      const reason =
        abandoned.error instanceof Error ? abandoned.error.message : String(abandoned.error);
      console.warn(`[dock-reveal] terminal dock reveal watch failed: ${reason}`);
    });
    throw triggerFailure;
  }

  const outcome = await settled;
  if (!outcome.stamped) throw outcome.error;
  if (!Number.isFinite(dispatchedAt) || dispatchedAt < armed.at) {
    throw new Error(`invalid terminal toggle timestamp ${dispatchedAt} after arm at ${armed.at}`);
  }
  const reading = readDockRevealElapsed(dispatchedAt, outcome.stampedAt);
  if (!reading.revealed) throw new Error(reading.reason);
  return { dispatchedAt, elapsedMs: reading.elapsedMs };
}

export async function armDockRevealProbe(
  page: Pick<Page, 'evaluate'>,
  panelId: string,
  ceilingMs: number,
): Promise<DockRevealSample> {
  if (!Number.isFinite(ceilingMs) || ceilingMs <= 0) {
    throw new Error(`armDockRevealProbe needs a finite positive ceiling; received ${ceilingMs}`);
  }
  return page.evaluate(dockRevealProbe, [panelId, ceilingMs] as const);
}

export function takeDockRevealWatch(): Promise<number | null> | undefined {
  const renderer: DockRevealWindow = window;
  const watch = renderer.dockRevealWatch;
  delete renderer.dockRevealWatch;
  return watch;
}

export async function watchForDockReveal(
  readFromEditorWindow: (script: string) => Promise<unknown>,
  panelId: string,
  ceilingMs: number,
): Promise<number> {
  const stamp = await readFromEditorWindow(`(${takeDockRevealWatch.toString()})()`);
  if (stamp === null) {
    throw new Error(
      `terminal dock reveal watch on #${panelId} ended without a stamp inside its ${ceilingMs} ms ceiling`,
    );
  }
  if (typeof stamp !== 'number') {
    throw new Error(`terminal dock reveal watch on #${panelId} has no readable renderer record`);
  }
  return stamp;
}
