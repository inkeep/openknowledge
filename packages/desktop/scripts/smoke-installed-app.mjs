import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DEFAULT_SIGTERM_GRACE_MS } from '@inkeep/openknowledge-core';
import { FIRST_RUN_PAGE_READY_MESSAGE } from '../src/shared/boot-narration.ts';
import { DESKTOP_VARIANTS, parseDesktopVariantName } from '../src/shared/desktop-variant.ts';
import {
  cloudOriginForLaunch,
  PACKAGED_APP_ENV,
  resolveDesktopTarget,
  UNREACHABLE_UPDATE_FEED,
} from '../tests/smoke/_helpers/desktop-target.ts';
import {
  hasBootCompleted,
  readBootLog,
  waitForReadySignal,
} from '../tests/smoke/_helpers/launch-readiness.ts';

export const INSTALL_TIMEOUT_MS = 240_000;
export const CLI_TIMEOUT_MS = 60_000;

const LOAD_PART = 'const part = require(process.argv[1]);';
const NATIVE_PARTS = {
  'cli/node_modules/better-sqlite3': `${LOAD_PART} new part(':memory:').prepare('select 1').get();`,
  'cli/node_modules/@inkeep/openknowledge-native-config': LOAD_PART,
  'cli/node_modules/@napi-rs/keyring': LOAD_PART,
  'app.asar.unpacked/node_modules/@napi-rs/keyring': LOAD_PART,
};

const READ_WINDOWS = `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$automation = [Windows.Automation.AutomationElement]
$owned = New-Object Windows.Automation.PropertyCondition($automation::ProcessIdProperty, [int]$env:OK_APP_PID)
foreach ($window in $automation::RootElement.FindAll('Children', $owned)) {
  $window.Current.Name
  foreach ($part in $window.FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition)) { $part.Current.Name }
}`;

export function errorLine(output) {
  return /^(?:\w*Error(?: \[\w+\])?: |\[.*:FATAL:).+$/m.exec(output)?.[0].trim();
}

export function findInstalledApp(programsDir, executable) {
  const found = existsSync(programsDir)
    ? readdirSync(programsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(programsDir, entry.name))
        .filter((dir) => existsSync(join(dir, executable)))
    : [];
  if (found.length !== 1)
    throw new Error(
      `expected one installed ${executable} under ${programsDir}; found ${found.length}${found.length > 0 ? ` (${found.join(', ')})` : ''}`,
    );
  return found[0];
}

export function versionLineProblem(stdout, expected, command) {
  const first = String(stdout).split(/\r?\n/, 1)[0]?.trim();
  return first === expected
    ? null
    : `${command} --version printed ${JSON.stringify(first)} first, not ${expected}`;
}

export function projectVersionProblem(stdout, expected, command) {
  let report;
  try {
    report = JSON.parse(String(stdout));
  } catch {
    return `${command} version --format json printed no JSON report: ${JSON.stringify(String(stdout).slice(0, 400))}`;
  }
  if (typeof report?.verdict !== 'string')
    return `${command} version --format json printed no verdict, so the project CLI did not answer it`;
  if (report.app?.version !== expected)
    return `the project CLI reports app version ${JSON.stringify(report.app?.version)}, not ${expected}`;
  return null;
}

export function pageIsRunning(bootLogLines) {
  if (!hasBootCompleted(bootLogLines)) return false;
  if (!bootLogLines.some((line) => line.includes(FIRST_RUN_PAGE_READY_MESSAGE)))
    throw new Error('the window is shown, but the page in it (resources/app) has not started');
  return true;
}

export function errorAnnotation(message) {
  return `::error::${message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`;
}

export function installedAppEnv(env = process.env) {
  return {
    ...env,
    OK_CLOUD_ORIGIN: cloudOriginForLaunch(env),
    OPENKNOWLEDGE_UPDATER_FEED_URL: UNREACHABLE_UPDATE_FEED,
    OPENKNOWLEDGE_LOG_LEVEL: 'info',
  };
}

function run(file, args, options = {}) {
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    windowsHide: true,
    ...options,
  });
  const command = [file, ...args].join(' ');
  if (result.error !== undefined || result.status !== 0) {
    const ending =
      result.error === undefined
        ? `exited ${result.status} (signal ${result.signal})`
        : `did not finish: ${result.error.message}`;
    throw new Error(`${command} ${ending}\n${result.stderr ?? ''}${result.stdout ?? ''}`.trim());
  }
  return result.stdout;
}

const PLATFORMS = {
  win32: {
    install: (installer) =>
      run(installer, ['/S'], { timeout: INSTALL_TIMEOUT_MS, stdio: 'ignore' }),
    programsDir: () => {
      if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is not set');
      return join(process.env.LOCALAPPDATA, 'Programs');
    },
    executable: (variant) => `${variant.productName}.exe`,
    cli: (variant, installDir) => [
      process.env.ComSpec ?? 'cmd.exe',
      '/d',
      '/c',
      join(installDir, 'resources', 'cli', 'bin', `${variant.cliCommandName}.cmd`),
    ],
    killTree: (pid) =>
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      }),
    readWindows: (pid) => {
      const read = spawnSync('powershell', ['-NoProfile', '-Command', READ_WINDOWS], {
        encoding: 'utf8',
        timeout: CLI_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, OK_APP_PID: String(pid) },
      });
      return `${read.stdout ?? ''}${read.stderr ?? ''}${read.error?.message ?? ''}`;
    },
  },
  linux: {
    install: (installer) =>
      run('sudo', ['apt-get', 'install', '--yes', '--no-install-recommends', installer], {
        timeout: INSTALL_TIMEOUT_MS,
      }),
    programsDir: () => '/opt',
    executable: (variant) => variant.linuxExecutableName,
    cli: (variant) => [`/usr/bin/${variant.cliCommandName}`],
    killTree: (pid) => process.kill(-pid, 'SIGKILL'),
    readWindows: () => '',
  },
};

function checkCli(command, [file, ...args], expected) {
  const problems = [
    versionLineProblem(run(file, [...args, '--version']), expected, command),
    projectVersionProblem(run(file, [...args, 'version', '--format', 'json']), expected, command),
  ].filter((problem) => problem !== null);
  if (problems.length > 0) throw new Error(problems.join('; '));
  console.log(`${command} reports ${expected}, and the project CLI answered version offline`);
}

function checkNativeParts(installDir, executable) {
  for (const [part, code] of Object.entries(NATIVE_PARTS)) {
    const path = join(installDir, 'resources', part);
    const result = spawnSync(join(installDir, executable), ['-e', code, path], {
      encoding: 'utf8',
      timeout: CLI_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    if (result.status === 0) continue;
    if (result.stderr) console.error(result.stderr);
    throw new Error(
      `the installed app cannot load its native part ${part}: ${errorLine(result.stderr ?? '') ?? result.error?.message ?? `exited ${result.status} (signal ${result.signal})`}`,
    );
  }
  console.log(`the installed app loads ${Object.keys(NATIVE_PARTS).join(', ')}`);
}

async function stop(app, exit, killTree) {
  if (app.pid === undefined || app.exitCode !== null || app.signalCode !== null) return null;
  killTree(app.pid);
  const abort = new AbortController();
  const exited = await Promise.race([
    exit.then(() => true),
    sleep(DEFAULT_SIGTERM_GRACE_MS, false, { signal: abort.signal }),
  ]).finally(() => abort.abort());
  return exited
    ? null
    : `the installed app (pid ${app.pid}) had not exited ${DEFAULT_SIGTERM_GRACE_MS / 1000}s after a kill of its process tree was requested`;
}

async function launch(installDir, variant, { killTree, readWindows }) {
  const target = resolveDesktopTarget({
    env: { [PACKAGED_APP_ENV]: installDir, OK_DESKTOP_VARIANT: variant.name },
  });
  const home = homedir();
  const readLog = (from) => readBootLog(from, 'desktop.', target);
  const logPath = join(mkdtempSync(join(tmpdir(), 'ok-installed-app-')), 'app.log');
  const logFd = openSync(logPath, 'w');
  let spawnError;
  const app = spawn(target.targetPath, ['--disable-gpu'], {
    cwd: installDir,
    env: installedAppEnv(),
    stdio: ['ignore', logFd, logFd],
    detached: process.platform !== 'win32',
  });
  const exit = new Promise((settle) => app.once('exit', settle));
  app.on('error', (error) => {
    spawnError = error;
  });
  let failure;
  try {
    await waitForReadySignal({
      what: "The installed app's first window with its page running",
      home,
      readLog,
      probe: async () => {
        if (spawnError !== undefined) throw new Error(`could not start: ${spawnError.message}`);
        if (app.exitCode !== null || app.signalCode !== null)
          throw new Error(`exited (code ${app.exitCode}, signal ${app.signalCode})`);
        return pageIsRunning(readLog(home).lines) || undefined;
      },
    });
    console.log(
      `the installed app showed its first window with its page running (boot log ${readLog(home).dir})`,
    );
  } catch (error) {
    failure = error;
  }
  const open = app.pid !== undefined && app.exitCode === null && app.signalCode === null;
  const shown = failure !== undefined && open ? readWindows(app.pid) : '';
  const teardown = await stop(app, exit, killTree);
  closeSync(logFd);
  if (failure !== undefined) {
    const output = `${readFileSync(logPath, 'utf8').slice(-20_000)}\n${shown}`.trim();
    const ownError = hasBootCompleted(readLog(home).lines) ? undefined : errorLine(output);
    if (output !== '') console.error(`What the installed app printed and showed:\n${output}`);
    throw new Error([ownError, failure.message, teardown].filter(Boolean).join('\n'));
  }
  if (teardown !== null) throw new Error(teardown);
  console.log('the installed app was stopped');
}

async function main([installer]) {
  const expected = process.env.BUILD_VERSION?.trim();
  if (!installer || !expected)
    throw new Error(
      'usage: OK_DESKTOP_VARIANT=<variant> BUILD_VERSION=<version> node scripts/smoke-installed-app.mjs <installer.exe|package.deb>',
    );
  const platform = PLATFORMS[process.platform];
  if (platform === undefined) throw new Error('the installed app smoke runs on Windows and Linux');
  const variant = DESKTOP_VARIANTS[parseDesktopVariantName(process.env.OK_DESKTOP_VARIANT)];
  const executable = platform.executable(variant);
  platform.install(resolve(installer));
  console.log(`installed ${installer}`);
  const installDir = findInstalledApp(platform.programsDir(), executable);
  console.log(`found the installed app in ${installDir}`);
  checkCli(variant.cliCommandName, platform.cli(variant, installDir), expected);
  checkNativeParts(installDir, executable);
  await launch(installDir, variant, platform);
  console.log(`${installer} installed ${variant.productName} ${expected}, and it opened.`);
}

export async function smokeInstalledApp(args) {
  try {
    await main(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    console.log(errorAnnotation(message));
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  await smokeInstalledApp(process.argv.slice(2));
