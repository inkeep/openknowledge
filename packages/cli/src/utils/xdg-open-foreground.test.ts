import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  movingClockAtMost,
  onMovedClock,
} from '../../../../test-support/moved-clock.test-helper.ts';
import { openCloudAppSignIn } from '../brain/app-sign-in.ts';
import { launchWithXdgOpen, openBrowser } from './open-browser.ts';

function standInXdgOpen(
  body: string,
  onTestFinished: (fn: () => void) => void,
  launcher = 'xdg-open',
): NodeJS.ProcessEnv {
  const bin = mkdtempSync(join(tmpdir(), 'ok-xdg-open-'));
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, launcher), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, launcher), 0o755);
  writeFileSync(join(bin, 'xdg-mime'), '#!/bin/sh\necho appimage-openknowledge.desktop\n', {
    mode: 0o755,
  });
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
}

function answerOnMovedClock(launch: () => Promise<boolean>): Promise<boolean> {
  return onMovedClock(() => movingClockAtMost(10_000, launch()));
}

describe.skipIf(process.platform === 'win32')('launching a link through xdg-open', () => {
  test('returns once the handler starts when xdg-open stays in the foreground', async ({
    onTestFinished,
  }) => {
    const env = standInXdgOpen('exec sleep 20', onTestFinished);
    const started = performance.now();
    await expect(
      answerOnMovedClock(() => launchWithXdgOpen('openknowledge://open', env)),
    ).resolves.toBe(true);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  test('reports a handler that exits cleanly as opened', async ({ onTestFinished }) => {
    const env = standInXdgOpen('exit 0', onTestFinished);
    await expect(launchWithXdgOpen('openknowledge://open', env)).resolves.toBe(true);
  });

  test('reports a handler that fails as not opened', async ({ onTestFinished }) => {
    const env = standInXdgOpen('exit 4', onTestFinished);
    await expect(launchWithXdgOpen('openknowledge://open', env)).resolves.toBe(false);
  });

  test('app sign-in does not wait on an app xdg-open keeps in the foreground', async ({
    onTestFinished,
  }) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    if (platform === undefined) throw new Error('process.platform has no descriptor');
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', platform);
      vi.unstubAllEnvs();
    });
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    vi.stubEnv('OK_LOCAL_DEV_PROFILE', undefined);
    const env = standInXdgOpen('exec sleep 20', onTestFinished);
    const started = performance.now();
    await expect(answerOnMovedClock(() => openCloudAppSignIn(env))).resolves.toBe(true);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  const untilRemoved =
    'left=600; while [ -e "$0" ] && [ "$left" -gt 0 ]; do left=$((left - 1)); sleep 0.1; done';
  test.for(
    [
      { platform: 'linux', launcher: 'xdg-open' },
      { platform: 'darwin', launcher: 'open' },
      { platform: 'win32', launcher: 'cmd' },
    ].flatMap((system) => [
      { ...system, held: 'never ends', body: untilRemoved },
      { ...system, held: 'leaves its output open', body: `(${untilRemoved}) &` },
    ]),
  )(
    'opening the browser on $platform does not wait for a launcher that $held',
    async ({ platform, launcher, body }, { onTestFinished, signal }) => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      if (original === undefined) throw new Error('process.platform has no descriptor');
      const env = standInXdgOpen(`: > "$0.started"\n${body}`, onTestFinished, launcher);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => {
        Object.defineProperty(process, 'platform', original);
        vi.unstubAllEnvs();
        warn.mockRestore();
      });
      vi.stubEnv('PATH', env.PATH);
      Object.defineProperty(process, 'platform', { ...original, value: platform });

      const started = join((env.PATH ?? '').split(':')[0] ?? '', `${launcher}.started`);
      await onMovedClock(async () => {
        const opening = openBrowser('http://127.0.0.1:4321');
        while (!existsSync(started)) {
          signal.throwIfAborted();
          await new Promise((resolve) => setImmediate(resolve));
        }
        await movingClockAtMost(10_000, opening);
      });
      expect(warn).not.toHaveBeenCalled();
    },
  );
});
