import type { Page } from 'playwright';
import type { BrowserCommand } from 'vitest/node';

declare module 'vitest/browser' {
  interface BrowserCommands {
    collectGarbageEveryFiftyFiles: () => Promise<void>;
  }
}

const filesSinceCollection = new WeakMap<Page, number>();

export const collectGarbageEveryFiftyFiles: BrowserCommand<[]> = async ({ context, page }) => {
  const files = (filesSinceCollection.get(page) ?? 0) + 1;
  filesSinceCollection.set(page, files % 50);
  if (files < 50) return;
  const devtools = await context.newCDPSession(page);
  await devtools.send('HeapProfiler.collectGarbage');
  await devtools.detach();
};
