const LONGEST_REST_MS = 300;
const LONGEST_WAIT_FOR_A_FRAME_MS = 1000;

export interface WritingPace {
  progressArrived(): void;
  everythingShown(): void;
}

export function createWritingPace(show: () => void): WritingPace {
  let heldUntil = 0;
  let release: ReturnType<typeof setTimeout> | undefined;
  let progressWaiting = false;

  function holdFor(milliseconds: number): void {
    heldUntil = performance.now() + milliseconds;
    clearTimeout(release);
    release = setTimeout(() => {
      heldUntil = 0;
      if (progressWaiting) progressArrived();
    }, milliseconds);
  }

  function progressArrived(): void {
    const began = performance.now();
    if (began < heldUntil) {
      progressWaiting = true;
      return;
    }
    show();
    holdFor(LONGEST_WAIT_FOR_A_FRAME_MS);
    requestAnimationFrame(() =>
      setTimeout(() => holdFor(Math.min(performance.now() - began, LONGEST_REST_MS))),
    );
  }

  return {
    progressArrived,
    everythingShown() {
      progressWaiting = false;
    },
  };
}
