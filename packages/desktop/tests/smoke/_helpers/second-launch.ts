import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { SINGLE_INSTANCE_WAIT_MS } from '../../../src/main/single-instance.ts';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  type DesktopLaunchOptions,
  desktopLaunchOptionsInHome,
} from './launch-desktop';
import { expect } from './smoke-test';

export async function launchAgainInHome(
  home: string,
  options: DesktopLaunchOptions,
  opened: readonly string[] = [],
): Promise<void> {
  const executable =
    options.executablePath ?? (createRequire(import.meta.url)('electron') as string);
  const second = spawn(executable, [...options.args, ...opened], {
    env: desktopLaunchOptionsInHome(home, options).env,
    stdio: 'ignore',
  });
  let ended: { readonly code: number | null } | { readonly error: string } | undefined;
  second.once('exit', (code) => {
    ended = { code };
  });
  second.once('error', (error) => {
    ended = { error: error.message };
  });
  try {
    await expect
      .poll(() => ended, {
        timeout: DEFAULT_LAUNCH_TIMEOUT_MS + SINGLE_INSTANCE_WAIT_MS,
        message: 'the second launch neither handed over nor ended',
      })
      .toBeDefined();
  } finally {
    if (second.exitCode === null && second.signalCode === null) second.kill();
  }
  expect(ended).toEqual({ code: 0 });
}
