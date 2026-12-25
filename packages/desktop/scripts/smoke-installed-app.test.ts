import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { reportCloudVersion } from '../../cli/src/commands/version.ts';
import { buildVersionNotice } from '../../cli/src/version-notice.ts';
import { FIRST_RUN_PAGE_READY_MESSAGE, startupMarkLine } from '../src/shared/boot-narration.ts';
import { UNREACHABLE_CLOUD_ORIGIN } from '../tests/smoke/_helpers/desktop-target.ts';
import { UNREACHABLE_UPDATE_FEED } from '../tests/smoke/_helpers/launch-desktop.ts';
import {
  errorAnnotation,
  errorLine,
  findInstalledApp,
  installedAppEnv,
  pageIsRunning,
  projectVersionProblem,
  smokeInstalledApp,
  versionLineProblem,
} from './smoke-installed-app.mjs';

const RELEASE = '1.3.1';
const EXECUTABLE = 'OpenKnowledge.exe';
const COMMAND = 'openknowledge';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-installed-app-test-'));
  roots.push(root);
  return root;
}

describe('the installed app is found where its installer put it', () => {
  function programs(apps: Record<string, string[]>): string {
    const root = join(scratch(), 'Programs');
    for (const [dir, files] of Object.entries(apps)) {
      mkdirSync(join(root, dir), { recursive: true });
      for (const file of files) writeFileSync(join(root, dir, file), '');
    }
    return root;
  }

  test('the one directory holding the built edition is the install, beside another edition', () => {
    const root = programs({
      '@inkeepopen-knowledge-desktop': [EXECUTABLE],
      'openknowledge-cloud-desktop': ['OpenKnowledge Cloud.exe'],
    });
    expect(findInstalledApp(root, EXECUTABLE)).toBe(join(root, '@inkeepopen-knowledge-desktop'));
  });

  test('no install, or two, is refused rather than guessed', () => {
    expect(() =>
      findInstalledApp(programs({ 'another-app': ['Another.exe'] }), EXECUTABLE),
    ).toThrow(/expected one installed OpenKnowledge\.exe .* found 0/);
    expect(() => findInstalledApp(join(scratch(), 'missing'), EXECUTABLE)).toThrow(/found 0/);
    expect(() =>
      findInstalledApp(programs({ a: [EXECUTABLE], b: [EXECUTABLE] }), EXECUTABLE),
    ).toThrow(/found 2 \(.*a, .*b\)/);
  });
});

describe("a refused app's own error leads the message", () => {
  test.each([
    [
      'a main process that throws at its start',
      "A JavaScript error occurred in the main process\nUncaught Exception:\nError: Cannot find module 'pino'\n    at Module._load (node:internal/modules/cjs/loader:1460:12)\n[3233:1225/103827.896043:ERROR:dbus/bus.cc:406] Failed to connect to the bus",
      "Error: Cannot find module 'pino'",
    ],
    [
      'a native part that does not load',
      "node:internal/electron/js2c/node_init:3\nvar e=Object.create;throw new TypeError('x: y');\n\nError: better_sqlite3.node is not a valid Win32 application.\r\n    at process.func",
      'Error: better_sqlite3.node is not a valid Win32 application.',
    ],
    [
      'a Chromium process that aborts',
      '[4860:1225/103821.840862:FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:172] The SUID sandbox helper binary is not configured correctly.',
      '[4860:1225/103821.840862:FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:172] The SUID sandbox helper binary is not configured correctly.',
    ],
  ])('%s', (_name, output, expected) => {
    expect(errorLine(output)).toBe(expected);
  });

  test('an app that hung without an error gives none', () => {
    expect(errorLine('[3233:1225/103827.896043:ERROR:dbus/bus.cc:406] Failed')).toBeUndefined();
  });
});

describe('the app counts as open once its page runs, not when a window shows', () => {
  const windowShown = JSON.stringify(startupMarkLine('windowShown', 5_651));
  const pageReady = JSON.stringify({ msg: FIRST_RUN_PAGE_READY_MESSAGE });

  test('a start without a window yet is waited for, even when its page runs', () => {
    expect(pageIsRunning([JSON.stringify(startupMarkLine('appReady', 0))])).toBe(false);
    expect(pageIsRunning([pageReady])).toBe(false);
  });

  test('a window whose page never answered is refused, naming the page', () => {
    expect(() => pageIsRunning([windowShown])).toThrow(
      /page in it \(resources\/app\) has not started/,
    );
  });

  test('the page may answer before or after its window shows', () => {
    expect(pageIsRunning([pageReady, windowShown])).toBe(true);
    expect(pageIsRunning([windowShown, pageReady])).toBe(true);
  });
});

test('the annotation keeps every line of a refusal', () => {
  expect(errorAnnotation('did not arrive\r\nProbe threw; last: exited (code 1), 100%')).toBe(
    '::error::did not arrive%0D%0AProbe threw; last: exited (code 1), 100%25',
  );
});

test('a refusal fails the process', async () => {
  const before = process.exitCode;
  const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await smokeInstalledApp([]);
    expect(process.exitCode).toBe(1);
    expect(printed.mock.calls).toEqual([[expect.stringMatching(/^::error::usage: /)]]);
  } finally {
    process.exitCode = before;
    vi.restoreAllMocks();
  }
});

describe('the installed CLI reports the release it was built as', () => {
  test('the main CLI passes only when its version notice opens with the release version', () => {
    expect(versionLineProblem(`${buildVersionNotice(RELEASE)}\r\n`, RELEASE, COMMAND)).toBeNull();
    expect(versionLineProblem(buildVersionNotice('0.0.0-unknown'), RELEASE, COMMAND)).toBe(
      `openknowledge --version printed "0.0.0-unknown" first, not ${RELEASE}`,
    );
  });

  async function projectReport(releaseVersion: string | undefined): Promise<string> {
    let printed = '';
    await reportCloudVersion(
      {
        home: scratch(),
        version: '0.0.0-unknown',
        releaseVersion,
        out: (text) => {
          printed += text;
        },
      },
      'json',
    );
    return printed;
  }

  test('the project CLI passes when its signed-out version report names the release', async () => {
    expect(projectVersionProblem(await projectReport(RELEASE), RELEASE, COMMAND)).toBeNull();
  });

  test('a project CLI that reads no release file, or another release, is refused', async () => {
    expect(projectVersionProblem(await projectReport(undefined), RELEASE, COMMAND)).toBe(
      `the project CLI reports app version null, not ${RELEASE}`,
    );
    expect(projectVersionProblem(await projectReport('1.3.0'), RELEASE, COMMAND)).toBe(
      `the project CLI reports app version "1.3.0", not ${RELEASE}`,
    );
  });

  test('an answer that did not come from the project CLI is refused', () => {
    expect(projectVersionProblem("error: unknown command 'version'\n", RELEASE, COMMAND)).toMatch(
      /^openknowledge version --format json printed no JSON report/,
    );
    expect(
      projectVersionProblem(JSON.stringify({ app: { version: RELEASE } }), RELEASE, COMMAND),
    ).toMatch(/printed no verdict, so the project CLI did not answer it$/);
  });
});

describe('the installed app launches against closed Cloud and update addresses', () => {
  test('a runner environment that names neither gets the closed origin and feed the other packaged smokes use', () => {
    expect(installedAppEnv({ PATH: 'C:\\Windows' })).toEqual({
      PATH: 'C:\\Windows',
      OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
      OPENKNOWLEDGE_UPDATER_FEED_URL: UNREACHABLE_UPDATE_FEED,
      OPENKNOWLEDGE_LOG_LEVEL: 'info',
    });
  });
});
