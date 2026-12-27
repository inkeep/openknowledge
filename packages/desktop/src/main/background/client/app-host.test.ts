import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, sep } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { compile } from '@inkeep/openknowledge-core/desktop-build';
import {
  backgroundHostPaths,
  ControlError,
  ensurePrivateRunDir,
  ICON_CONNECTED_REQUEST,
  ICON_QUIT_ARGUMENT,
  LAUNCH_REQUEST_MAX_AGE_MS,
  LostControlCall,
  readLaunchRequest,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { acquireProcessLock, enrichedSpawnEnv } from '@inkeep/openknowledge-server';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { serveDetachedLaunch } from '../../../utility/detached-launch.ts';
import {
  appHostLaunchFor,
  appHostSpawnArgs,
  backgroundUiReopener,
  type CloudBackgroundHost,
  directHostSpawnArgs,
  ensureBackgroundUiRunning,
  hasIconProgram,
  hostEnvWithCloudOrigin,
  OPENED_BY_APP_ARGUMENT,
  reopenBackgroundUiOnAppFocus,
  startCloudBackgroundHost,
} from './app-host.ts';
import type { DetachedLaunchRequest } from './detached-launch.ts';

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function launch(withMenuBar: boolean, isPackaged = true, platform: NodeJS.Platform = 'darwin') {
  root = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  const contents = join(root, 'OpenKnowledge Cloud.app', 'Contents');
  if (withMenuBar)
    mkdirSync(join(contents, 'Library', 'LoginItems', 'OpenKnowledge Cloud Menu.app'), {
      recursive: true,
    });
  return {
    platform,
    isPackaged,
    channel: 'cloud' as const,
    execPath: join(contents, 'MacOS', 'OpenKnowledge Cloud'),
    cliMjsPath: '/x/cli.mjs',
    env: { PATH: '/usr/bin' },
  };
}

const LOG_PATH = '/home/someone/.openknowledge-cloud/logs/background-host.log';

test('the packaged macOS app asks the app launcher for a new instance of its server bundle, not its menu bar app, naming what made the start', () => {
  const made = launch(true);
  const input = { ...made, execPath: made.execPath.split(sep).join('/') };
  const app = posix.dirname(posix.dirname(posix.dirname(input.execPath)));
  for (const trigger of ['app', 'user'] as const) {
    const requestId = trigger === 'app' ? '44cb5520-632f-404e-96f2-338dfb09b131' : undefined;
    expect(appHostSpawnArgs(input, trigger, LOG_PATH, requestId)).toStrictEqual({
      file: '/usr/bin/open',
      args: [
        '-g',
        '-n',
        '-a',
        posix.join(app, 'Contents', 'Frameworks', 'OpenKnowledge Cloud Server.app'),
        '--env',
        'ELECTRON_RUN_AS_NODE=1',
        '--env',
        'OPENKNOWLEDGE_CHANNEL=cloud',
        '--stderr',
        LOG_PATH,
        '--args',
        '/x/cli.mjs',
        'host',
        '--host-kind',
        'app',
        '--trigger',
        trigger,
        ...(requestId === undefined ? [] : ['--launch-request-id', requestId]),
      ],
      env: {
        ...enrichedSpawnEnv('darwin', input.env),
        ELECTRON_RUN_AS_NODE: '1',
        OPENKNOWLEDGE_CHANNEL: 'cloud',
      },
    });
  }
});

test('in development the app starts the host itself', () => {
  for (const input of [launch(true, false), launch(true, false, 'win32')]) {
    const args = appHostSpawnArgs(input, 'app', LOG_PATH);
    expect(args.args).toEqual(['/x/cli.mjs', 'host', '--host-kind', 'app', '--trigger', 'app']);
    expect(args.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(args.env.OPENKNOWLEDGE_CHANNEL).toBe('cloud');
  }
});

test('the tray starts the host directly with its own trigger', () => {
  const input = launch(false, true, 'linux');
  const args = directHostSpawnArgs(input, 'login');
  expect(args.file).toBe(input.execPath);
  expect(args.args).toEqual(['/x/cli.mjs', 'host', '--host-kind', 'app', '--trigger', 'login']);
  expect(args.env.ELECTRON_RUN_AS_NODE).toBe('1');
});

test('a packaged Cloud app starts only its background process from its bundled command line, through the app launcher on macOS and directly on Windows and Linux', () => {
  root = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  const app = join(root, 'OpenKnowledge Cloud.app');
  const execPath = join(app, 'Contents', 'MacOS', 'OpenKnowledge Cloud');
  const env = { PATH: '/usr/bin', HOME: '/home/someone' };
  const cliMjsPath = join(app, 'Contents', 'Resources', 'cli', 'dist', 'cli.mjs');
  const packaged = appHostLaunchFor({
    isPackaged: true,
    resourcesPath: join(app, 'Contents', 'Resources'),
    mainDir: join(root, 'unused'),
    execPath,
    env,
    variant: 'cloud',
  });
  expect(packaged).toStrictEqual({
    platform: process.platform,
    isPackaged: true,
    channel: 'cloud',
    execPath,
    cliMjsPath,
    env,
  });
  const hostArgs = [cliMjsPath, 'host', '--host-kind', 'app', '--trigger', 'user'];
  const mac = {
    ...packaged,
    platform: 'darwin' as const,
    execPath: packaged.execPath.split(sep).join('/'),
  };
  expect(appHostSpawnArgs(mac, 'user', LOG_PATH)).toStrictEqual({
    file: '/usr/bin/open',
    args: [
      '-g',
      '-n',
      '-a',
      posix.join(
        app.split(sep).join('/'),
        'Contents',
        'Frameworks',
        'OpenKnowledge Cloud Server.app',
      ),
      '--env',
      'ELECTRON_RUN_AS_NODE=1',
      '--env',
      'OPENKNOWLEDGE_CHANNEL=cloud',
      '--stderr',
      LOG_PATH,
      '--args',
      ...hostArgs,
    ],
    env: {
      ...enrichedSpawnEnv('darwin', env),
      ELECTRON_RUN_AS_NODE: '1',
      OPENKNOWLEDGE_CHANNEL: 'cloud',
    },
  });
  for (const platform of ['win32', 'linux'] as const)
    expect(appHostSpawnArgs({ ...packaged, platform }, 'user', LOG_PATH)).toStrictEqual({
      file: execPath,
      args: hostArgs,
      env: {
        ...enrichedSpawnEnv(platform, env),
        ELECTRON_RUN_AS_NODE: '1',
        OPENKNOWLEDGE_CHANNEL: 'cloud',
      },
    });
});

class InProcessLauncher extends EventEmitter {
  postMessage(request: DetachedLaunchRequest): void {
    serveDetachedLaunch({
      once: (_event, handler) => handler({ data: request }),
      postMessage: (reply) => this.emit('message', reply),
    });
  }

  kill(): boolean {
    this.emit('exit', 0);
    return true;
  }
}

test('a run from source launches its own background process, under the dev channel and home, with the checkout SQLite engine', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-app-src-'));
  const cli = join(root, 'cli', 'dist', 'cli.mjs');
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(
    cli,
    "process.stderr.write(JSON.stringify({ argv: process.argv.slice(2), channel: process.env.OPENKNOWLEDGE_CHANNEL, nativeRoot: process.env.OK_SQLITE_NATIVE_ROOT }) + '\\n');\n",
  );
  const host = startCloudBackgroundHost({
    home: root,
    version: 'test',
    launch: appHostLaunchFor({
      isPackaged: false,
      resourcesPath: join(root, 'resources'),
      mainDir: join(root, 'desktop', 'out', 'main'),
      execPath: process.execPath,
      env: { HOME: root, PATH: process.env.PATH, OPENKNOWLEDGE_CHANNEL: 'dev' },
      variant: 'cloud',
    }),
    forkDetachedLauncher: () => new InProcessLauncher(),
    showItemInFolder: () => undefined,
    iconSetting: { read: () => false, subscribe: () => () => undefined },
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings: () => undefined,
    currentPrincipal: () => null,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    startWaitMs: 0,
    reconnectMs: 60_000,
  });
  try {
    const dev = backgroundHostPaths(DESKTOP_PRODUCTS.dev, root);
    const logged = () => (existsSync(dev.logPath) ? readFileSync(dev.logPath, 'utf8') : '');
    await expect.poll(logged, { timeout: 20_000 }).toMatch(/\n$/);
    const request = readLaunchRequest(dev);
    expect(request).toEqual(expect.objectContaining({ trigger: 'app', id: expect.any(String) }));
    expect(JSON.parse(logged())).toEqual({
      argv: ['host', '--host-kind', 'app', '--trigger', 'app', '--launch-request-id', request?.id],
      channel: 'dev',
      nativeRoot: join(root, 'sqlite-storage', 'native'),
    });
    expect(existsSync(dev.launchRequestPath)).toBe(true);
    expect(existsSync(join(root, DESKTOP_PRODUCTS.cloud.userHomeDirName))).toBe(false);
    await expect.poll(() => host.status()).toBe('connecting');
  } finally {
    host.close();
  }
});

test('a Start from the user in development starts the host with the user trigger', () => {
  expect(appHostSpawnArgs(launch(false, false), 'user', LOG_PATH).args.slice(-2)).toEqual([
    '--trigger',
    'user',
  ]);
});

test("on Windows and Linux the app starts the background host through the launcher, without the app's crash handler", async () => {
  const homes = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  const hosts: CloudBackgroundHost[] = [];
  onTestFinished(() => {
    for (const host of hosts) host.close();
    rmSync(homes, { recursive: true, force: true });
  });
  for (const platform of ['win32', 'linux'] as const) {
    const home = join(homes, platform);
    mkdirSync(home);
    const execPath = join(home, 'OpenKnowledge Cloud');
    const requests: DetachedLaunchRequest[] = [];
    const host = startCloudBackgroundHost({
      home,
      version: 'test',
      launch: {
        platform,
        isPackaged: false,
        channel: 'cloud',
        execPath,
        cliMjsPath: '/x/cli.mjs',
        env: { PATH: '/usr/bin', FOO: 'bar', CHROME_CRASHPAD_PIPE_NAME: 'app-crash-handler' },
      },
      forkDetachedLauncher: () => ({
        once: () => undefined,
        postMessage: (request) => requests.push(request),
        kill: () => true,
      }),
      showItemInFolder: () => undefined,
      iconSetting: { read: () => false, subscribe: () => () => undefined },
      answers: {
        promptFolder: async () => null,
        confirmSeedFolder: async () => false,
        updateFromCli: async () => null,
      },
      appBindings: () => [],
      mirrorBindings: () => undefined,
      currentPrincipal: () => null,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      startWaitMs: 0,
    });
    hosts.push(host);
    await host.attach();
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    const request = readLaunchRequest(paths);
    expect(request).toEqual(expect.objectContaining({ trigger: 'app', id: expect.any(String) }));
    expect(requests).toEqual([
      expect.objectContaining({
        file: execPath,
        logPath: paths.logPath,
        args: [
          '/x/cli.mjs',
          'host',
          '--host-kind',
          'app',
          '--trigger',
          'app',
          '--launch-request-id',
          request?.id,
        ],
      }),
    ]);
    expect(requests[0]?.env.FOO).toBe('bar');
    expect(requests[0]?.env).not.toHaveProperty('CHROME_CRASHPAD_PIPE_NAME');
  }
});

test('the app still starts the background host when the launch request cannot be written', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.launchRequestPath, { recursive: true, mode: 0o700 });
  const requests: DetachedLaunchRequest[] = [];
  const host = startCloudBackgroundHost({
    home,
    version: 'test',
    launch: {
      platform: 'linux',
      isPackaged: false,
      channel: 'cloud',
      execPath: join(home, 'OpenKnowledge Cloud'),
      cliMjsPath: '/x/cli.mjs',
      env: { PATH: '/usr/bin' },
    },
    forkDetachedLauncher: () => ({
      once: () => undefined,
      postMessage: (request) => requests.push(request),
      kill: () => true,
    }),
    showItemInFolder: () => undefined,
    iconSetting: { read: () => false, subscribe: () => () => undefined },
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings: () => undefined,
    currentPrincipal: () => null,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    startWaitMs: 0,
  });
  onTestFinished(() => host.close());
  await host.attach();
  expect(requests.map((request) => request.args)).toEqual([
    ['/x/cli.mjs', 'host', '--host-kind', 'app', '--trigger', 'app'],
  ]);
});

function emptyHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function startingApp(
  startedPid: number,
  session: {
    readonly home?: string;
    readonly buildId?: string;
    readonly version?: string;
    readonly server?: string;
  } = {},
) {
  const { home = emptyHome(), buildId, version = 'test', server } = session;
  const requests: DetachedLaunchRequest[] = [];
  const app = startCloudBackgroundHost({
    home,
    version,
    launch: {
      platform: 'linux',
      isPackaged: false,
      channel: 'cloud',
      execPath: join(home, 'OpenKnowledge Cloud'),
      cliMjsPath: '/x/cli.mjs',
      env: { PATH: '/usr/bin', OK_CLOUD_ORIGIN: server },
      buildId,
    },
    forkDetachedLauncher: () => {
      const launcher = new EventEmitter();
      return Object.assign(launcher, {
        postMessage: (request: DetachedLaunchRequest) => {
          requests.push(request);
          launcher.emit('message', { kind: 'started', pid: startedPid });
        },
        kill: () => true,
      });
    },
    showItemInFolder: () => undefined,
    iconSetting: { read: () => false, subscribe: () => () => undefined },
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings: () => undefined,
    currentPrincipal: () => null,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    startWaitMs: 0,
    reconnectMs: 60_000,
  });
  onTestFinished(() => app.close());
  return {
    paths: backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home),
    firstTry: () => app.attach(),
    tryAgainOnItsOwn: () => app.connectForOpen(),
    pressTryAgain: () => app.start(),
    close: () => app.close(),
    launches: () =>
      requests.map(({ args }) => ({
        trigger: args[args.indexOf('--trigger') + 1],
        id: args.includes('--launch-request-id') ? args.at(-1) : undefined,
      })),
  };
}

test('while the background process it started is still starting, the app starts no other on its own, and Try again does', async () => {
  const app = startingApp(process.pid);
  expect(await app.firstTry()).toBe('connecting');
  const [first] = app.launches();
  await app.tryAgainOnItsOwn();
  await app.tryAgainOnItsOwn();
  expect(await app.tryAgainOnItsOwn()).toMatchObject({ status: 'could-not-start' });
  expect(app.launches()).toEqual([{ trigger: 'app', id: expect.any(String) }]);

  await app.pressTryAgain();
  expect(app.launches().slice(1)).toEqual([{ trigger: 'user', id: first?.id }]);
  expect(readLaunchRequest(app.paths)).toMatchObject({ trigger: 'user', by: 'app', id: first?.id });
});

test('the app starts another background process, for the same request, once the one it started has ended', async () => {
  const ended = spawnSync(process.execPath, ['-e', '0']);
  const app = startingApp(ended.pid);
  await app.firstTry();
  await app.tryAgainOnItsOwn();
  const [first, second] = app.launches();
  expect(second).toEqual({ trigger: 'app', id: expect.any(String) });
  expect(second?.id).toBe(first?.id);
});

test('the app starts another background process, for a new request, once the one it started has lost its request to a Quit', async () => {
  const app = startingApp(process.pid);
  await app.firstTry();
  rmSync(app.paths.launchRequestPath);
  await app.tryAgainOnItsOwn();
  const [first, second] = app.launches();
  expect(second).toEqual({ trigger: 'app', id: expect.any(String) });
  expect(second?.id).not.toBe(first?.id);
  expect(readLaunchRequest(app.paths)?.id).toBe(second?.id);
});

test('the app starts no background process beside one that holds the lock and is not serving yet, whoever started it, and starts one once that has died without releasing it', async () => {
  const app = startingApp(process.pid);
  ensurePrivateRunDir(app.paths);
  const lock = acquireProcessLock({
    lockName: 'gateway',
    lockDir: app.paths.runDir,
    metadata: { port: 0, worktreeRoot: app.paths.stateRoot },
  });
  onTestFinished(() => lock.release());
  expect(await app.firstTry()).toBe('connecting');
  expect(app.launches()).toEqual([]);
  expect(existsSync(app.paths.launchRequestPath)).toBe(false);

  const ended = spawnSync(process.execPath, ['-e', '0']);
  const held = JSON.parse(readFileSync(lock.lockPath, 'utf8'));
  writeFileSync(lock.lockPath, JSON.stringify({ ...held, pid: ended.pid }));
  await app.tryAgainOnItsOwn();
  expect(app.launches()).toEqual([{ trigger: 'app', id: expect.any(String) }]);
});

test('an app opened again while its background process is still starting goes on with the same request, and any other app makes its own', async () => {
  const build = 'a'.repeat(64);
  const server = 'https://one.example';
  const cases = [
    { again: { buildId: build, server }, goesOn: true },
    { again: { buildId: build, server }, askedAgo: LAUNCH_REQUEST_MAX_AGE_MS * 2, goesOn: true },
    { again: { buildId: 'b'.repeat(64), server }, goesOn: false },
    { again: { buildId: build, version: 'next', server }, goesOn: false },
    { again: { buildId: build, server: 'https://two.example' }, goesOn: false },
    { again: { buildId: build }, goesOn: false },
    { again: { server }, goesOn: false },
  ];
  for (const { again, askedAgo = 0, goesOn } of cases) {
    const home = emptyHome();
    const first = startingApp(process.pid, { home, buildId: build, server });
    await first.firstTry();
    first.close();
    const written = readLaunchRequest(first.paths);
    if (written === null) throw new Error('the first app left no launch request');
    writeLaunchRequest(first.paths, written, new Date(Date.now() - askedAgo));
    const second = startingApp(process.pid, { home, ...again });
    await second.firstTry();
    const [asked] = first.launches();
    expect(asked?.id).toEqual(expect.any(String));
    expect(second.launches()).toHaveLength(1);
    expect(second.launches()[0]?.id === asked?.id, JSON.stringify(again)).toBe(goesOn);
    const pending = JSON.parse(readFileSync(second.paths.launchRequestPath, 'utf8'));
    expect(pending.id).toBe(second.launches()[0]?.id);
  }
});

test('an app that cannot tell its build never goes on with an earlier request', async () => {
  const home = emptyHome();
  const first = startingApp(process.pid, { home });
  await first.firstTry();
  first.close();
  const second = startingApp(process.pid, { home });
  await second.firstTry();
  expect(second.launches()[0]?.id).not.toBe(first.launches()[0]?.id);
});

test('an app that is quitting asks for no background host, even from a connection under way, and asks again once the quit is cancelled', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const requests: DetachedLaunchRequest[] = [];
  const host = startCloudBackgroundHost({
    home,
    version: 'test',
    launch: {
      platform: 'linux',
      isPackaged: false,
      channel: 'cloud',
      execPath: join(home, 'OpenKnowledge Cloud'),
      cliMjsPath: '/x/cli.mjs',
      env: { PATH: '/usr/bin' },
    },
    forkDetachedLauncher: () => ({
      once: () => undefined,
      postMessage: (request) => requests.push(request),
      kill: () => true,
    }),
    showItemInFolder: () => undefined,
    iconSetting: { read: () => false, subscribe: () => () => undefined },
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings: () => undefined,
    currentPrincipal: () => null,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    startWaitMs: 0,
    reconnectMs: 60_000,
  });
  onTestFinished(() => host.close());
  host.beginQuit();

  expect(await host.attach()).toBe('could-not-start');
  expect(await host.connectForOpen()).toMatchObject({
    kind: 'unavailable',
    status: 'could-not-start',
  });
  expect(requests).toEqual([]);
  expect(existsSync(paths.launchRequestPath)).toBe(false);

  host.resumeAfterUpdate();
  await host.attach();
  expect(requests).toHaveLength(1);
  expect(readLaunchRequest(paths)).toMatchObject({ trigger: 'app' });
});

const noIconConnected = async () => ({ answered: true, reply: { connected: false } }) as const;

function recordingRunner(running: boolean, opens = true) {
  const calls: [string, readonly string[]][] = [];
  const spawned: { file: string; args: readonly string[] }[] = [];
  const run = async (file: string, args: readonly string[]) => {
    calls.push([file, args]);
    return file === '/usr/bin/pgrep' ? running : opens;
  };
  return {
    calls,
    spawned,
    deps: (showIcon = true) => ({
      run,
      spawnTray: (spec: { file: string; args: readonly string[] }) =>
        spawned.push({ file: spec.file, args: spec.args }),
      showIcon: () => showIcon,
      activeTrayHost: () => ({ pid: process.pid, startedAt: '2026-01-01T00:00:00.000Z' }),
      ask: noIconConnected,
    }),
  };
}

test('opening the app reopens the menu bar app when it is not running, and leaves a running one alone', async () => {
  const input = launch(true);
  const stopped = recordingRunner(false);
  expect(await ensureBackgroundUiRunning(input, stopped.deps())).toBe('launched');
  const menuBar = join(
    dirname(dirname(input.execPath)),
    'Library',
    'LoginItems',
    'OpenKnowledge Cloud Menu.app',
  );
  expect(stopped.calls.at(-1)).toEqual(['/usr/bin/open', ['-g', menuBar]]);
  const running = recordingRunner(true);
  expect(await ensureBackgroundUiRunning(input, running.deps())).toBe('running');
  expect(running.calls.map(([file]) => file)).toEqual(['/usr/bin/pgrep']);
  expect([...stopped.spawned, ...running.spawned]).toEqual([]);
});

test('with the icon setting off, opening the macOS app opens no menu bar app', async () => {
  const off = recordingRunner(false);
  expect(await ensureBackgroundUiRunning(launch(true), off.deps(false))).toBe('off');
  expect(off.calls).toEqual([]);
});

test('opening a packaged Windows or Linux app starts the tray while the icon setting is on and no tray is connected', async () => {
  for (const platform of ['win32', 'linux'] as const) {
    const input = launch(false, true, platform);
    const on = recordingRunner(false);
    expect(await ensureBackgroundUiRunning(input, on.deps(true))).toBe('launched');
    expect(on.spawned).toEqual([
      { file: input.execPath, args: ['--background', OPENED_BY_APP_ARGUMENT] },
    ]);
    expect(on.calls).toEqual([]);
    const off = recordingRunner(false);
    expect(await ensureBackgroundUiRunning(input, off.deps(false))).toBe('off');
    expect(off.spawned).toEqual([]);
  }
});

test('opening a packaged Windows or Linux app starts nothing while a tray is connected to the background process', async () => {
  for (const platform of ['win32', 'linux'] as const) {
    const runner = recordingRunner(false);
    const asked: string[] = [];
    const outcome = await ensureBackgroundUiRunning(launch(false, true, platform), {
      ...runner.deps(),
      ask: async (kind) => {
        asked.push(kind);
        return { answered: true, reply: { connected: true } };
      },
    });
    expect(outcome).toBe('running');
    expect(asked).toEqual([ICON_CONNECTED_REQUEST]);
    expect(runner.spawned).toEqual([]);
  }
});

test('the tray still starts when the background process is of an earlier version and does not know the question', async () => {
  const runner = recordingRunner(false);
  const outcome = await ensureBackgroundUiRunning(launch(false, true, 'linux'), {
    ...runner.deps(),
    ask: async (kind) => {
      throw new ControlError('unsupported', `Unknown request ${kind}.`);
    },
  });
  expect(outcome).toBe('launched');
  expect(runner.spawned).toHaveLength(1);
});

test('a tray check that gets no answer is reported and starts no tray', async () => {
  const runner = recordingRunner(false);
  const warned: Record<string, unknown>[] = [];
  const lost = new LostControlCall('possibly-applied', 'Control socket closed.');
  const reopen = backgroundUiReopener(
    launch(false, true, 'linux'),
    {
      ...runner.deps(),
      ask: async () => {
        throw lost;
      },
    },
    (fields) => warned.push(fields),
  );
  await reopen();
  expect(warned).toEqual([{ err: lost }]);
  expect(runner.spawned).toEqual([]);
});

test('no tray starts when the icon is turned off while the background process looks for one', async () => {
  const runner = recordingRunner(false);
  let on = true;
  const outcome = await ensureBackgroundUiRunning(launch(false, true, 'linux'), {
    ...runner.deps(),
    showIcon: () => on,
    ask: async () => {
      on = false;
      return noIconConnected();
    },
  });
  expect(outcome).toBe('off');
  expect(runner.spawned).toEqual([]);
});

function focusedApp(input: ReturnType<typeof launch>, runner: ReturnType<typeof recordingRunner>) {
  const warned: Record<string, unknown>[] = [];
  let showIcon = false;
  const ensureUi = backgroundUiReopener(
    input,
    { ...runner.deps(), showIcon: () => showIcon },
    (fields) => warned.push(fields),
  );
  const app = new EventEmitter();
  const settled: Promise<void>[] = [];
  reopenBackgroundUiOnAppFocus(app, () => {
    const done = ensureUi();
    settled.push(done);
    return done;
  });
  return {
    warned,
    showIcon: (on: boolean) => {
      showIcon = on;
    },
    focus: async (event: 'activate' | 'second-instance', argv: readonly string[] = []) => {
      if (event === 'second-instance') app.emit(event, {}, argv);
      else app.emit(event);
      await Promise.all(settled);
    },
  };
}

test('opening or refocusing the Windows or Linux app brings the tray back only while the icon setting is on', async () => {
  for (const platform of ['win32', 'linux'] as const) {
    const input = launch(false, true, platform);
    const runner = recordingRunner(false);
    const app = focusedApp(input, runner);
    app.showIcon(false);
    await app.focus('activate');
    await app.focus('second-instance');
    expect(runner.spawned).toEqual([]);
    app.showIcon(true);
    await app.focus('activate');
    expect(runner.spawned).toEqual([
      { file: input.execPath, args: ['--background', OPENED_BY_APP_ARGUMENT] },
    ]);
    await app.focus('second-instance');
    expect(runner.spawned).toHaveLength(2);
    await app.focus('second-instance', [ICON_QUIT_ARGUMENT]);
    expect(runner.spawned).toHaveLength(2);
    expect(app.warned).toEqual([]);
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test('opening or refocusing the macOS app reopens a menu bar that is not running while the icon setting is on, and leaves a running one alone', async () => {
  const input = launch(true);
  const menuBar = join(
    dirname(dirname(input.execPath)),
    'Library',
    'LoginItems',
    'OpenKnowledge Cloud Menu.app',
  );
  const quit = recordingRunner(false);
  const app = focusedApp(input, quit);
  await app.focus('activate');
  expect(quit.calls).toEqual([]);
  app.showIcon(true);
  await app.focus('activate');
  expect(quit.calls.at(-1)).toEqual(['/usr/bin/open', ['-g', menuBar]]);
  await app.focus('second-instance');
  expect(quit.calls.filter(([file]) => file === '/usr/bin/open')).toHaveLength(2);
  const running = recordingRunner(true);
  const runningApp = focusedApp(input, running);
  runningApp.showIcon(true);
  await runningApp.focus('activate');
  expect(running.calls.map(([file]) => file)).toEqual(['/usr/bin/pgrep']);
  const broken = recordingRunner(false, false);
  const failing = focusedApp(input, broken);
  failing.showIcon(true);
  await failing.focus('activate');
  expect(failing.warned).toEqual([{ err: expect.any(Error) }]);
});

test('a packaged Mac build has an icon program only when it carries its menu bar app, and Windows and Linux builds always have one', () => {
  const input = launch(false);
  expect(hasIconProgram(input)).toBe(false);
  for (const platform of ['win32', 'linux'] as const)
    expect(hasIconProgram({ ...input, platform })).toBe(true);
  mkdirSync(
    join(dirname(dirname(input.execPath)), 'Library', 'LoginItems', 'OpenKnowledge Cloud Menu.app'),
    { recursive: true },
  );
  expect(hasIconProgram(input)).toBe(true);
});

test('without a nested menu bar app on macOS or in development nothing is launched', async () => {
  for (const input of [launch(false), launch(true, false), launch(true, false, 'linux')]) {
    const runner = recordingRunner(false);
    expect(await ensureBackgroundUiRunning(input, runner.deps())).toBe('unavailable');
    expect(runner.calls).toEqual([]);
    expect(runner.spawned).toEqual([]);
  }
});

test('a menu bar app that cannot be opened is reported', async () => {
  await expect(
    ensureBackgroundUiRunning(launch(true), recordingRunner(false, false).deps()),
  ).rejects.toThrow(/could not be opened/);
});

test('the host Desktop starts inherits the Cloud server Desktop trusts', () => {
  expect(hostEnvWithCloudOrigin({ HOME: '/home/a' }, 'https://cloud.example').OK_CLOUD_ORIGIN).toBe(
    'https://cloud.example',
  );
  expect(
    hostEnvWithCloudOrigin(
      { HOME: '/home/a', OK_CLOUD_ORIGIN: 'https://dev.example/x' },
      'https://dev.example',
    ).OK_CLOUD_ORIGIN,
  ).toBe('https://dev.example');
  expect(hostEnvWithCloudOrigin({ HOME: '/home/a' }, undefined)).toEqual({ HOME: '/home/a' });
});

test("a packaged app starts its own channel's host when OPENKNOWLEDGE_CHANNEL names another channel", () => {
  const launch = appHostLaunchFor({
    isPackaged: true,
    resourcesPath: '/opt/OpenKnowledge Cloud/resources',
    mainDir: '/opt/OpenKnowledge Cloud/unused',
    execPath: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
    env: { OPENKNOWLEDGE_CHANNEL: 'beta' },
    variant: 'cloud',
  });
  expect(
    directHostSpawnArgs({ ...launch, platform: 'linux' }, 'app').env.OPENKNOWLEDGE_CHANNEL,
  ).toBe('cloud');
});

test('OSS keeps a default for launching separate from an explicit override when attaching', () => {
  root = mkdtempSync(join(tmpdir(), 'oss-launch-'));
  const build = compile('self', {
    sourceVersion: '0.0.0-unknown',
    purpose: 'local',
    command: 'build',
    embeddedOrigin: 'https://internal.example',
    buildId: 'f'.repeat(64),
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(root, 'desktop-build.json'), build.bytes);
  const base = {
    isPackaged: true,
    variant: 'oss',
    resourcesPath: root,
    mainDir: root,
    execPath: join(root, 'OpenKnowledge-OSS'),
    env: hostEnvWithCloudOrigin({}, 'https://internal.example'),
  } as const;
  expect(appHostLaunchFor(base).buildId).toBe('f'.repeat(64));
  expect(appHostLaunchFor(base).expectation).toEqual({
    slot: 'oss',
    buildId: 'f'.repeat(64),
    explicitOrigin: undefined,
  });
  const pinnedDevice = appHostLaunchFor({
    ...base,
    env: { ...base.env, OK_DESKTOP_HOST_DEVICE: '1' },
    explicitOrigin: '',
  });
  expect(pinnedDevice.expectation?.explicitOrigin).toBeNull();
  expect(directHostSpawnArgs(pinnedDevice, 'menu').env).toHaveProperty('OK_CLOUD_ORIGIN', '');
  expect(() =>
    appHostLaunchFor({
      ...base,
      env: { OK_DESKTOP_HOST_DEVICE: '1' },
      explicitOrigin: 'https://other.test',
    }),
  ).toThrow();
  const overridden = appHostLaunchFor({
    ...base,
    explicitOrigin: 'https://internal.example/some/path',
  });
  expect(overridden.expectation?.explicitOrigin).toBe('https://internal.example');
  expect(() => appHostLaunchFor({ ...base, explicitOrigin: 'not-an-origin' })).toThrow(
    'OK_CLOUD_ORIGIN',
  );
});

test.each([null, 'https://selected.test'])(
  'the packaged app passes the adopted service %s to the OSS menu',
  async (explicitOrigin) => {
    const input = launch(false);
    const menu = join(
      dirname(dirname(input.execPath)),
      'Library',
      'LoginItems',
      'OpenKnowledge-OSS Menu.app',
    );
    mkdirSync(menu, { recursive: true });
    const runner = recordingRunner(false);
    await ensureBackgroundUiRunning(
      {
        ...input,
        channel: 'oss',
        expectation: { slot: 'oss', buildId: 'a'.repeat(64), explicitOrigin },
        env: { OK_CLOUD_ORIGIN: 'https://embedded.test' },
      },
      runner.deps(),
    );
    const selection =
      explicitOrigin === null
        ? ['--env', 'OK_DESKTOP_HOST_DEVICE=1', '--env', 'OK_CLOUD_ORIGIN=']
        : ['--env', 'OK_CLOUD_ORIGIN=https://selected.test'];
    expect(runner.calls.at(-1)).toEqual(['/usr/bin/open', ['-g', ...selection, menu]]);
  },
);

test('the macOS OSS helper restarts the adopted service over the embedded default', () => {
  const base = {
    ...launch(false),
    channel: 'oss' as const,
    env: { OK_CLOUD_ORIGIN: 'https://embedded.test' },
  };
  const spawn = (explicitOrigin: string | null) =>
    appHostSpawnArgs(
      {
        ...base,
        expectation: { slot: 'oss', buildId: 'a'.repeat(64), explicitOrigin },
      },
      'app',
      LOG_PATH,
    );
  const device = spawn(null);
  expect.soft(device.args).toContain('OK_DESKTOP_HOST_DEVICE=1');
  expect.soft(device.args).not.toContain('OK_CLOUD_ORIGIN=https://embedded.test');
  expect(spawn('https://selected.test').args).toContain('OK_CLOUD_ORIGIN=https://selected.test');
});

test('OSS serve reads the checkout manifest and forwards explicit origins through the macOS launcher', () => {
  root = mkdtempSync(join(tmpdir(), 'oss-serve-'));
  const mainDir = join(root, 'desktop', 'out', 'main');
  mkdirSync(mainDir, { recursive: true });
  const build = compile('self', {
    command: 'serve',
    purpose: 'local',
    sourceVersion: '0.0.0-unknown',
    buildId: 'd'.repeat(64),
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(mainDir, 'desktop-build.json'), build.bytes);
  const input = {
    variant: 'oss',
    mainDir,
    execPath: join(root, 'Electron'),
    resourcesPath: root,
    isPackaged: false,
    env: { OK_CLOUD_ORIGIN: 'https://s.example' },
    explicitOrigin: 'https://s.example',
  } as const;
  const launch = appHostLaunchFor(input);
  expect(launch.expectation).toEqual({
    slot: 'oss',
    buildId: build.manifest.buildId,
    explicitOrigin: 'https://s.example',
  });
  expect(launch.cliMjsPath).toBe(join(root, 'cli/dist/cli.mjs'));
  const mac = appHostSpawnArgs(
    { ...launch, platform: 'darwin', isPackaged: true },
    'app',
    join(root, 'log'),
  );
  expect(mac.args).toContain('OK_CLOUD_ORIGIN=https://s.example');
  expect(() => appHostLaunchFor({ ...input, isPackaged: true, resourcesPath: mainDir })).toThrow(
    /different installation/,
  );
});
