import type { BrowserCommand } from 'vitest/node';

interface MousePoint {
  readonly x: number;
  readonly y: number;
}

export type MouseStep = 'down' | 'up' | { readonly to: MousePoint; readonly steps?: number };

declare module 'vitest/browser' {
  interface BrowserCommands {
    mouse: (path: readonly MouseStep[]) => Promise<void>;
  }
}

export const mouse: BrowserCommand<[readonly MouseStep[]]> = async ({ page, frame }, path) => {
  const box = await (await (await frame()).frameElement()).boundingBox();
  if (box === null) throw new Error('The test frame has no box on its page');
  for (const step of path) {
    if (step === 'down') await page.mouse.down();
    else if (step === 'up') await page.mouse.up();
    else await page.mouse.move(box.x + step.to.x, box.y + step.to.y, { steps: step.steps ?? 1 });
  }
};
