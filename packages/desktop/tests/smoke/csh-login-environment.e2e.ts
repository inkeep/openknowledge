import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_VARIANT_BUILD } from './_helpers/app-product';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { CREDENTIAL_SEED_ENV } from './_helpers/desktop-target';
import {
  desktopLaunchOptions,
  NOBODY_SIGNED_IN_SEED,
  resolveDesktopTarget,
  UNREACHABLE_CLOUD_ORIGIN,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { readBootLogLines, waitForWindowByMode } from './_helpers/launch-readiness';
import { SMOKE_ENABLED, userDataDirFor } from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';
const TCSH_AVAILABLE = existsSync('/bin/tcsh');
const unregisteredHomes = new Set<string>();

function loggedAt(home: string, field: string): number {
  const line = readBootLogLines(home).find((each) => each.includes(field) && each.endsWith('}'));
  return Date.parse(JSON.parse(line ?? '{}').time);
}

test.describe('login shell environment', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(WINDOWS, 'Requires a Unix shell.');
  test.skip(!CLOUD_VARIANT_BUILD, 'Requires a Cloud-channel build.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test.afterEach(async () => {
    await stopBackgroundHostsBeforeRemoving([...unregisteredHomes]);
    for (const home of unregisteredHomes) rmSync(home, { recursive: true, force: true });
    unregisteredHomes.clear();
  });

  test('a slow login shell does not hold back the first window, and its socket and first-run setup still arrive', async ({
    captureStderrFor,
  }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-slow-login-')));
    unregisteredHomes.add(home);
    const shell = join(home, 'slow-shell');
    writeFileSync(
      shell,
      '#!/bin/sh\nsleep 3\nexport SSH_AUTH_SOCK="$HOME/from-shell"\nexec /bin/sh -c "$2"\n',
      { mode: 0o755 },
    );
    const options = desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      env: {
        HOME: home,
        SHELL: shell,
        SSH_AUTH_SOCK: join(home, 'inherited'),
        OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
        [CREDENTIAL_SEED_ENV]: NOBODY_SIGNED_IN_SEED,
        OK_M6B_FORCE: '1',
        OPENKNOWLEDGE_RECLAIM_DISABLE: '0',
        TMPDIR: home,
      },
      mcpConsentMarker: 'spec-owned',
      localHostSandbox: true,
    });
    const app = await launchDesktopInHome(home, options);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    unregisteredHomes.delete(home);
    const window = await waitForWindowByMode(app, 'main');
    await expect
      .poll(() => app.evaluate(() => process.env.SSH_AUTH_SOCK))
      .toBe(join(home, 'from-shell'));
    await expect(window.getByTestId('mcp-consent-skip')).toBeVisible({ timeout: 30_000 });

    const windowAt = loggedAt(home, '"event":"desktop-process-observability.window-lifecycle"');
    const shellAt = loggedAt(home, '"event":"shell-authsock-harvested"');
    expect(windowAt).toBeLessThan(shellAt);
  });

  test('desktop applies the socket from the login profile at startup', async ({
    captureStderrFor,
  }) => {
    test.skip(!TCSH_AVAILABLE, 'Requires /bin/tcsh.');
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-csh-login-')));
    unregisteredHomes.add(home);
    writeFileSync(join(home, '.cshrc'), 'setenv SSH_AUTH_SOCK "$HOME/rc"\n');
    writeFileSync(join(home, '.login'), 'setenv SSH_AUTH_SOCK "$SSH_AUTH_SOCK-login"\n');
    const app = await launchDesktopInHome(
      home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(home)}`],
        env: {
          HOME: home,
          SHELL: '/bin/tcsh',
          SSH_AUTH_SOCK: join(home, 'inherited'),
          CODEX_HOME: join(home, '.codex'),
          OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
          OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
          [CREDENTIAL_SEED_ENV]: NOBODY_SIGNED_IN_SEED,
          TMPDIR: home,
        },
        localHostSandbox: true,
      }),
    );
    captureStderrFor(app, { home, cleanupDirs: [home] });
    unregisteredHomes.delete(home);
    await waitForWindowByMode(app, 'main');
    await expect
      .poll(() => app.evaluate(() => process.env.SSH_AUTH_SOCK))
      .toBe(join(home, 'rc-login'));
  });
});
