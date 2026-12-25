export interface ResizeThrottle {
  request(): void;
  cancel(): void;
}

export function createResizeThrottle(apply: () => void, intervalMs: number): ResizeThrottle {
  let window: ReturnType<typeof setTimeout> | null = null;
  let trailingPending = false;

  function openWindow(): void {
    window = setTimeout(() => {
      window = null;
      if (trailingPending) {
        trailingPending = false;
        apply();
        openWindow();
      }
    }, intervalMs);
  }

  return {
    request(): void {
      if (window !== null) {
        trailingPending = true;
        return;
      }
      apply();
      openWindow();
    },
    cancel(): void {
      if (window !== null) {
        clearTimeout(window);
        window = null;
      }
      trailingPending = false;
    },
  };
}
