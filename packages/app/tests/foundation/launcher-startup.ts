import type { BrowserCommand } from 'vitest/node';
import { renderLauncherStartup } from '../../src/build/prepaint-script-plugin.ts';

declare module 'vitest/browser' {
  interface BrowserCommands {
    launcherStartup: () => Promise<string>;
  }
}

export const launcherStartup: BrowserCommand<[]> = () => renderLauncherStartup();
