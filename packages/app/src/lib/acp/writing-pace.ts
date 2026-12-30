const LONGEST_REST_MS = 300;
const LONGEST_WAIT_MS = 1000;

export interface WritingPace {
  firstWordsArrived(): void;
  progressArrived(): void;
  everythingShown(): void;
}

export function createWritingPace(show: () => void): WritingPace {
  let heldUntil = 0;
  let release: ReturnType<typeof setTimeout> | undefined;
  let deadline: number | undefined;
  let idle: number | undefined;
  let continuing = false;

  function holdFor(milliseconds: number): void {
    const now = performance.now();
    heldUntil = Math.min(now + milliseconds, deadline ?? Infinity);
    clearTimeout(release);
    release = setTimeout(() => {
      heldUntil = 0;
      if (deadline !== undefined) progressArrived();
    }, heldUntil - now);
  }

  function progressArrived(): void {
    const now = performance.now();
    deadline ??= now + LONGEST_WAIT_MS;
    if (now >= deadline) {
      draw();
      return;
    }
    if (now < heldUntil || idle !== undefined) return;
    if (!continuing || typeof requestIdleCallback === 'undefined') {
      draw();
      return;
    }
    idle = requestIdleCallback(
      () => {
        idle = undefined;
        draw();
      },
      { timeout: Math.ceil(deadline - now) },
    );
  }

  function draw(): void {
    const began = performance.now();
    show();
    continuing = true;
    holdFor(LONGEST_WAIT_MS);
    requestAnimationFrame(() =>
      setTimeout(() => holdFor(Math.min(performance.now() - began, LONGEST_REST_MS))),
    );
  }

  return {
    firstWordsArrived: draw,
    progressArrived,
    everythingShown() {
      if (idle !== undefined) cancelIdleCallback(idle);
      idle = undefined;
      deadline = undefined;
      continuing = false;
    },
  };
}
