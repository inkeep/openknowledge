const CHECKS_PER_LIMIT = 5;

export function withResponsiveDeadline<T>(
  work: Promise<T>,
  limitMs: number,
  overdue: () => Error,
): Promise<T> {
  const checkMs = limitMs / CHECKS_PER_LIMIT;
  return new Promise<T>((resolve, reject) => {
    let checksLeft = CHECKS_PER_LIMIT;
    let timer: ReturnType<typeof setTimeout>;
    const scheduleCheck = () => {
      const dueAt = performance.now() + checkMs;
      timer = setTimeout(() => {
        const pageWasBlocked = performance.now() - dueAt > checkMs;
        if (!pageWasBlocked) checksLeft -= 1;
        if (checksLeft > 0) scheduleCheck();
        else reject(overdue());
      }, checkMs);
    };
    scheduleCheck();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
