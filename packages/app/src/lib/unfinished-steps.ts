export function createUnfinishedSteps() {
  const running = new Set<{ readonly step: string; readonly startedAt: number }>();
  return {
    track<Work extends Promise<unknown> | undefined>(step: string, work: Work): Work {
      if (work === undefined) return work;
      const entry = { step, startedAt: performance.now() };
      running.add(entry);
      const finished = () => {
        running.delete(entry);
      };
      work.then(finished, finished);
      return work;
    },
    list: (): string[] =>
      Array.from(
        running,
        ({ step, startedAt }) => `${step} ${Math.round(performance.now() - startedAt)}ms`,
      ),
  };
}
