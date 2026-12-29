const LONGEST_WAIT_MS = 1_000;

export interface ChangeFollower {
  changed(): void;
  cancel(): void;
}

export function followChanges(follow: () => void, pauseMs: number): ChangeFollower {
  let pause: ReturnType<typeof setTimeout> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    clearTimeout(pause);
    clearTimeout(limit);
    limit = undefined;
  }

  function followNow() {
    cancel();
    follow();
  }

  return {
    changed() {
      clearTimeout(pause);
      pause = setTimeout(followNow, pauseMs);
      limit ??= setTimeout(followNow, LONGEST_WAIT_MS);
    },
    cancel,
  };
}
