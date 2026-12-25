import { type ChildProcess, type ChildProcessByStdio, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { HOST_STOP_WAIT_MS } from '@inkeep/openknowledge-core/server';
import { SINGLE_INSTANCE_WAIT_MS } from '../../src/main/single-instance.ts';
import { NEW_WINDOW_ARGUMENT } from '../../src/main/url-scheme.ts';
import { stopBackgroundHostForHome } from './_helpers/background-host-cleanup';
import { nextMainWindow } from './_helpers/brain-window';
import { closeAppBounded } from './_helpers/electron-cleanup';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  desktopLaunchOptions,
  desktopLaunchOptionsInHome,
  resolveDesktopTarget,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import {
  readBootLogLines,
  waitForReadySignal,
  waitForWindowByMode,
} from './_helpers/launch-readiness';
import { SMOKE_ENABLED, userDataDirFor } from './_helpers/platform-gate';
import { launchAgainInHome } from './_helpers/second-launch';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';

const HELD = `
$file = [IO.FileStream]::new($env:LOCK_FILE, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::Read, [int]4096, [IO.FileOptions]::DeleteOnClose)
[Console]::Out.WriteLine('in the way')
[void][Console]::In.ReadLine()
$file.Dispose()
`;

const BEING_DELETED = `
$kernel = Add-Type -PassThru -Namespace Smoke -Name Kernel -MemberDefinition '
[DllImport("kernel32", SetLastError = true)]
public static extern bool SetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle file, int kind, ref int remove, int size);
[DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
'
$openAlways, $openExisting, $shareAll, $read, $delete = 4, 3, 7, 2147483648, 65536
$reader = $kernel::CreateFile($env:LOCK_FILE, $read, $shareAll, [IntPtr]::Zero, $openAlways, 0, [IntPtr]::Zero)
$remover = $kernel::CreateFile($env:LOCK_FILE, $delete, $shareAll, [IntPtr]::Zero, $openExisting, 0, [IntPtr]::Zero)
$remove = 1
if (-not $kernel::SetFileInformationByHandle($remover, 4, [ref]$remove, 1)) { exit 1 }
$remover.Dispose()
[Console]::Out.WriteLine('in the way')
[void][Console]::In.ReadLine()
$reader.Dispose()
`;

function leaveLockFile(
  path: string,
  script: string,
): ChildProcessByStdio<Writable, Readable, null> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: { ...process.env, LOCK_FILE: path },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
}

function textOf(stream: Readable): () => string {
  let text = '';
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    text += chunk;
  });
  return () => text;
}

interface Start {
  readonly process: ChildProcess;
  readonly refused: () => Promise<void>;
}

interface EndedApp {
  readonly home: string;
  readonly startApp: (opened?: readonly string[]) => Start;
  readonly letGo: () => void;
}

async function afterAnEndedApp(
  script: string,
  use: (ended: EndedApp) => Promise<void>,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'ok-start-after-crash-'));
  const userData = userDataDirFor(home);
  mkdirSync(userData, { recursive: true });
  const leftover = leaveLockFile(join(userData, 'lockfile'), script);
  const leftoverSaid = textOf(leftover.stdout);
  const options = desktopLaunchOptions({
    target: TARGET,
    args: [`--user-data-dir=${userData}`],
    env: { OK_DESKTOP_E2E_SMOKE: '1', ELECTRON_ENABLE_LOGGING: '1' },
  });
  const started: ChildProcess[] = [];
  const startApp = (opened: readonly string[] = []): Start => {
    const process = spawn(
      options.executablePath ?? (createRequire(import.meta.url)('electron') as string),
      [...(options.args ?? []), ...opened],
      { env: desktopLaunchOptionsInHome(home, options).env, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    started.push(process);
    const said = textOf(process.stderr);
    return {
      process,
      refused: () =>
        expect
          .poll(said, {
            timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
            message: 'Electron never refused the start over the lock file',
          })
          .toContain('Lock file can not be created'),
    };
  };
  const errors: unknown[] = [];
  const attempt = async (step: () => unknown): Promise<void> => {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  };
  await attempt(async () => {
    await expect.poll(leftoverSaid, { timeout: DEFAULT_LAUNCH_TIMEOUT_MS }).toContain('in the way');
    await use({ home, startApp, letGo: () => leftover.stdin.end() });
  });
  for (const process of started) await attempt(() => closeAppBounded(process, { gracefulMs: 0 }));
  await attempt(() => stopBackgroundHostForHome(home, HOST_STOP_WAIT_MS, 'quit'));
  leftover.stdin.end();
  await attempt(() => closeAppBounded(leftover));
  await attempt(() =>
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, errors.map(String).join('\n'), { cause: errors[0] });
}

function windowShown(home: string): Promise<true> {
  return waitForReadySignal({
    home,
    what: 'a window of the start',
    probe: async () =>
      readBootLogLines(home).some((line) => line.includes('"windowShown"')) ? true : undefined,
  });
}

function windowsCreated(home: string): number {
  return readBootLogLines(home).filter(
    (line) => line.includes('.window-lifecycle"') && line.includes('"action":"created"'),
  ).length;
}

test.describe('Starting the app on Windows while its lock file is in use', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!WINDOWS, 'Only Windows can keep the lock file of a process that has ended.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  for (const [state, script] of [
    ['still held', HELD],
    ['still being deleted', BEING_DELETED],
  ] as const) {
    test(`a start that Electron refused because the lock file of the ended app was ${state} opens a window once the file is gone`, async () => {
      await afterAnEndedApp(script, async ({ home, startApp, letGo }) => {
        await startApp().refused();
        letGo();
        await windowShown(home);
      });
    });
  }

  test('two starts that wait for the lock file of the ended app end in one app, which opens what both asked for', async () => {
    await afterAnEndedApp(HELD, async ({ home, startApp, letGo }) => {
      const starts = [startApp([NEW_WINDOW_ARGUMENT]), startApp([NEW_WINDOW_ARGUMENT])];
      await Promise.all(starts.map(({ refused }) => refused()));
      letGo();
      await windowShown(home);
      await expect
        .poll(() => starts.map(({ process }) => process.exitCode).sort(), {
          timeout: SINGLE_INSTANCE_WAIT_MS,
          message: 'the start that did not become the app never ended',
        })
        .toEqual([0, null]);
      await expect
        .poll(() => windowsCreated(home), {
          timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
          message: 'the app did not open a window for each start',
        })
        .toBe(2);
      expect(readBootLogLines(home).join('\n')).not.toContain('desktop.single-instance.refused');
    });
  });

  test('a second start beside the running app tells it once and leaves without waiting for the lock file', async ({
    captureStderrFor,
  }) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-start-beside-app-'));
    const options = desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      env: { OK_DESKTOP_E2E_SMOKE: '1' },
    });
    const app = await launchDesktopInHome(home, options);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    await waitForWindowByMode(app, 'main');
    await app.evaluate(({ app: electronApp }) => {
      const counter = globalThis as { startsTold?: number };
      counter.startsTold = 0;
      electronApp.on('second-instance', () => {
        counter.startsTold = (counter.startsTold ?? 0) + 1;
      });
    });

    await nextMainWindow(app, () => launchAgainInHome(home, options, [NEW_WINDOW_ARGUMENT]));

    expect(await app.evaluate(() => (globalThis as { startsTold?: number }).startsTold)).toBe(1);
    expect(readBootLogLines(home).filter((line) => line.includes('single-instance'))).toEqual([]);
  });
});
