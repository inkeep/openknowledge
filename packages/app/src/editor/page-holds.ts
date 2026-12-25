import { registerBrainScopeReset } from '@/lib/brain-scope';

interface PageHold {
  holders: number;
  readonly onRelease: (() => void)[];
}

const holds = new Map<string, PageHold>();

registerBrainScopeReset(() => {
  const ended = [...holds.values()];
  holds.clear();
  for (const { onRelease } of ended) for (const run of onRelease) run();
});

export function holdPage(documentPath: string): () => void {
  const hold = holds.get(documentPath) ?? { holders: 0, onRelease: [] };
  holds.set(documentPath, hold);
  hold.holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    hold.holders -= 1;
    if (hold.holders > 0 || holds.get(documentPath) !== hold) return;
    holds.delete(documentPath);
    for (const run of hold.onRelease) run();
  };
}

export function isPageHeld(documentPath: string): boolean {
  return holds.has(documentPath);
}

export function deferUntilPageReleased(documentPath: string, run: () => void): boolean {
  const hold = holds.get(documentPath);
  if (hold === undefined) return false;
  hold.onRelease.push(run);
  return true;
}
