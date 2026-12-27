import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  ControlError,
  type ControlHandler,
  type ControlServer,
  ensureGatewayToken,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  type GatewayIdentity,
  HOST_STOP_WAIT_MS,
  ICON_CLOSE_ASK,
  ICON_QUIT_ARGUMENT,
  inspectGatewayOwner,
  QUIT_REQUEST,
  type QuitReply,
  readGatewayDiscovery,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import {
  getMachineId,
  processStartToken,
  readBootStartedAtMs,
  readProcessStart,
} from '@inkeep/openknowledge-server';
import type { MenuItemConstructorOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { registerWindowsProcessStartReader } from '../../../../../cli/src/commands/windows-process-start-reader.ts';
import { BACKGROUND_START_TRIES, BACKGROUND_START_WAIT_MS } from '../start-tries.ts';
import {
  olderProtocol,
  serveLiveHost,
  serveLiveHostDroppingHello,
  serveLiveHostRewritingHello,
} from './live-host-hello.test-helper.ts';

const fake = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  const appListeners = new Map<string, Listener[]>();
  const appCalls: string[] = [];
  const lockRequests: unknown[] = [];
  const notified: { title: string; body: string }[] = [];
  const revealed: string[] = [];
  const spawned: {
    file: string;
    args: readonly string[];
    env: NodeJS.ProcessEnv | undefined;
    stdout: import('node:stream').PassThrough;
    child: import('node:events').EventEmitter;
  }[] = [];
  const hostPids: number[] = [];
  const state = { userData: '', lockRefusals: 0 };
  const theme = { dark: false, listeners: [] as Listener[] };
  class FakeTray {
    static created: FakeTray[] = [];
    image: { path: string | null };
    toolTip = '';
    shownMenu: MenuItemConstructorOptions[] | null = null;
    openMenu(): MenuItemConstructorOptions[] | null {
      this.listeners.get('right-click')?.();
      return this.shownMenu;
    }
    destroyed = false;
    readonly listeners = new Map<string, () => void>();
    constructor(image: { path: string | null }) {
      this.image = image;
      FakeTray.created.push(this);
    }
    setImage(image: { path: string | null }) {
      this.image = image;
    }
    setToolTip(text: string) {
      this.toolTip = text;
    }
    setContextMenu(menu: MenuItemConstructorOptions[] | null) {
      this.shownMenu = menu;
    }
    popUpContextMenu(menu: MenuItemConstructorOptions[]) {
      this.shownMenu = menu;
    }
    on(event: string, listener: () => void) {
      this.listeners.set(event, listener);
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const app = {
    setPath: (name: string, path: string) => {
      if (name === 'userData') state.userData = path;
    },
    getPath: () => state.userData,
    requestSingleInstanceLock: (data?: unknown) => {
      lockRequests.push(data);
      return lockRequests.length > state.lockRefusals;
    },
    quit: () => appCalls.push('quit'),
    on: (event: string, listener: Listener) => {
      appListeners.set(event, [...(appListeners.get(event) ?? []), listener]);
      return app;
    },
    whenReady: () => Promise.resolve(),
    relaunch: vi.fn(() => appCalls.push('relaunch')),
    exit: (code: number) => appCalls.push(`exit ${code}`),
    getLoginItemSettings: () => ({ openAtLogin: false, launchItems: [] }),
    setLoginItemSettings: () => undefined,
  };
  return {
    app,
    appListeners,
    appCalls,
    lockRequests,
    notified,
    revealed,
    spawned,
    hostPids,
    state,
    theme,
    FakeTray,
  };
});

vi.mock('electron', () => ({
  app: fake.app,
  clipboard: { writeText: () => undefined },
  crashReporter: { start: () => undefined },
  Menu: { buildFromTemplate: (template: unknown) => template },
  Notification: class {
    static isSupported = () => true;
    readonly shown: { title: string; body: string };
    constructor(shown: { title: string; body: string }) {
      this.shown = shown;
    }
    show() {
      fake.notified.push(this.shown);
    }
  },
  nativeImage: {
    createFromPath: (path: string) => ({
      path,
      isEmpty: () => false,
      addRepresentation: () => undefined,
    }),
    createEmpty: () => ({ path: null }),
  },
  nativeTheme: {
    shouldUseDarkColorsForSystemIntegratedUI: false,
    get shouldUseDarkColors() {
      return fake.theme.dark;
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'updated') fake.theme.listeners.push(listener);
    },
  },
  powerMonitor: { on: () => undefined },
  shell: { showItemInFolder: (path: string) => fake.revealed.push(path) },
  Tray: fake.FakeTray,
}));

vi.mock('@inkeep/openknowledge-core/server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-core/server')>();
  return { ...server, inspectGatewayOwner: vi.fn(server.inspectGatewayOwner) };
});

vi.mock('./icons/taskbar-theme.ts', () => ({
  readWindowsDarkTaskbar: async () => ({ dark: false }),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  return {
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawn: (file: string, args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
      const child = Object.assign(new EventEmitter(), {
        pid: args.includes('host') ? fake.hostPids.shift() : undefined,
        stdout: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill: () => true,
        unref: () => undefined,
      });
      fake.spawned.push({ file, args, env: options?.env, stdout: child.stdout, child });
      return child;
    },
  };
});

const { isBackgroundTrayMode, runBackgroundTray, trayLaunchRefusal } = await import(
  './tray-mode.ts'
);
const { ensureBackgroundUiRunning } = await import('../client/app-host.ts');
const realChildProcess =
  await vi.importActual<typeof import('node:child_process')>('node:child_process');

const live = { newerHost: false, unverified: false, stopping: false };

test('packaged desktop variants with a background host run tray-only on Windows or Linux when started with --background', () => {
  for (const variant of ['stable', 'beta', 'cloud'] as const) {
    expect(isBackgroundTrayMode(['app', '--background'], variant, 'win32')).toBe(true);
    expect(isBackgroundTrayMode(['app', '--background'], variant, 'linux')).toBe(true);
    expect(isBackgroundTrayMode(['app', '--background'], variant, 'darwin')).toBe(false);
    expect(isBackgroundTrayMode(['app'], variant, 'linux')).toBe(false);
  }
});

test('beside a newer, unverified or stopping background process the tray launches nothing, and otherwise it launches', () => {
  expect(trayLaunchRefusal(live)).toBeNull();
  expect(trayLaunchRefusal({ ...live, newerHost: true })).toBe('newer-host');
  expect(trayLaunchRefusal({ ...live, unverified: true })).toBe('unverified');
  expect(trayLaunchRefusal({ ...live, stopping: true })).toBe('stopping');
});

const iconDir = join(import.meta.dirname, '../../../../resources/tray');
const attentionIcon = process.platform === 'win32' ? 'red-light.ico' : 'red-outline.png';
const COULD_NOT_START = 'Sync and AI tools are stopped';
const backgroundMonitors = process.platform === 'win32' ? [] : ['gdbus'];
const homes: string[] = [];
const logged: string[] = [];
let realPlatform: PropertyDescriptor | undefined;

beforeEach(() => {
  realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (process.platform !== 'win32')
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(() => {
  for (const listener of fake.appListeners.get('before-quit') ?? []) listener();
  for (const listener of fake.appListeners.get('will-quit') ?? []) listener();
  fake.appListeners.clear();
  fake.appCalls.length = 0;
  fake.app.relaunch.mockClear();
  fake.lockRequests.length = 0;
  fake.state.lockRefusals = 0;
  fake.notified.length = 0;
  logged.length = 0;
  fake.revealed.length = 0;
  fake.spawned.length = 0;
  fake.hostPids.length = 0;
  fake.FakeTray.created = [];
  fake.theme.dark = false;
  fake.theme.listeners.length = 0;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const until = async (done: () => boolean): Promise<void> => {
  const deadline = performance.now() + 5_000;
  while (!done()) {
    if (performance.now() > deadline) throw new Error('timed out waiting for the tray');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const labels = (template: MenuItemConstructorOptions[] | null | undefined): string[] =>
  (template ?? []).map((item) => (item.type === 'separator' ? '---' : String(item.label)));

const press = (template: MenuItemConstructorOptions[] | null | undefined, label: string) => {
  const found = (template ?? []).find((item) => item.label === label);
  if (found?.click === undefined) throw new Error(`${label} cannot be clicked`);
  found.click(undefined as never, undefined, undefined as never);
};

const secondLaunch = (argv: readonly string[] = []) => {
  for (const listener of fake.appListeners.get('second-instance') ?? []) listener({}, argv);
};

const trayHome = (): { home: string; paths: BackgroundHostPaths } => {
  const home = mkdtempSync(join(tmpdir(), 'ok-tray-run-'));
  homes.push(home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  fake.state.userData = join(home, 'user-data');
  return { home, paths: backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home) };
};

const startTray = (
  home: string,
  env: Readonly<Record<string, string>> = {},
  argv: readonly string[] = [],
  trayPresent = true,
  channel: 'oss' | 'cloud' = 'cloud',
  explicitOrigin?: string | null,
): void =>
  runBackgroundTray({
    variant: channel,
    launch: {
      platform: process.platform === 'win32' ? 'win32' : 'linux',
      isPackaged: true,
      channel,
      expectation:
        channel === 'oss' ? { slot: 'oss', buildId: 'a'.repeat(64), explicitOrigin } : undefined,
      execPath:
        process.platform === 'win32'
          ? join(home, 'OpenKnowledge Cloud.exe')
          : '/opt/OpenKnowledge Cloud/open-knowledge-cloud',
      cliMjsPath:
        process.platform === 'win32'
          ? join(home, 'resources', 'cli.mjs')
          : '/opt/OpenKnowledge Cloud/resources/cli.mjs',
      env,
    },
    home,
    version: 'test',
    argv,
    trayPresent: async () => trayPresent,
    iconDir,
    log: (_fields, message) => {
      logged.push(message);
    },
    startLogger: { info: () => undefined, warn: () => undefined },
  });

const newerHost = (paths: BackgroundHostPaths): void => {
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({ discoveryVersion: GATEWAY_DISCOVERY_VERSION + 1, pid: process.pid }),
    { mode: 0o600 },
  );
};

const trayWithNothingRunning = async (): Promise<BackgroundHostPaths> => {
  const { home, paths } = trayHome();
  startTray(home);
  for (let started = 1; started <= BACKGROUND_START_TRIES; started++) {
    await until(() => hostLaunches().length === started);
    const host = await serveHostAt(paths, { 'menu-view': () => MENU_VIEW });
    await until(() => labels(fake.FakeTray.created[0]?.openMenu()).includes(SERVED_VIEW_ROW));
    rmSync(paths.discoveryPath, { force: true });
    await host.close();
  }
  await until(() => labels(fake.FakeTray.created[0]?.openMenu()).includes(COULD_NOT_START));
  expect(hostLaunches()).toHaveLength(BACKGROUND_START_TRIES);
  return paths;
};

const runTray = (seed: (paths: BackgroundHostPaths) => void): BackgroundHostPaths => {
  const { home, paths } = trayHome();
  seed(paths);
  startTray(home);
  return paths;
};

const openedApp = () =>
  fake.spawned.filter((spawn) => spawn.file === process.execPath && spawn.args.length === 0);

test.skipIf(process.platform === 'win32')(
  'on Linux with no system tray present the tray opens the app window',
  async () => {
    const { home, paths } = trayHome();
    newerHost(paths);
    startTray(home, {}, [], false);
    await until(() => openedApp().length === 1);
    expect(logged).toContain('no system tray is present, so the tray opens the app window');
  },
);

test.skipIf(process.platform === 'win32')(
  'on Linux with no system tray present, a tray the app opened opens no second app window',
  async () => {
    const { home, paths } = trayHome();
    await serveHostAt(paths, { 'menu-view': () => MENU_VIEW });
    const openTray = vi.fn(
      (spec: { args: readonly string[]; env: Readonly<Record<string, string | undefined>> }) => {
        const trayHost = spec.env.OK_DESKTOP_TRAY_HOST;
        if (trayHost === undefined) throw new Error('The app supplied no tray host');
        startTray(home, { OK_DESKTOP_TRAY_HOST: trayHost }, spec.args, false);
      },
    );
    await ensureBackgroundUiRunning(
      {
        platform: 'linux',
        isPackaged: true,
        channel: 'cloud',
        execPath: '/opt/OpenKnowledge Cloud/open-knowledge-cloud',
        cliMjsPath: '/opt/OpenKnowledge Cloud/resources/cli.mjs',
        env: {},
      },
      {
        run: async () => false,
        spawnTray: openTray,
        showIcon: () => true,
        activeTrayHost: () => readGatewayDiscovery(paths),
        ask: async () => ({ answered: true, reply: { connected: false } }),
      },
    );
    expect(openTray).toHaveBeenCalledOnce();
    await until(() => labels(fake.FakeTray.created[0]?.openMenu()).includes(SERVED_VIEW_ROW));
    expect(openedApp()).toEqual([]);
  },
);

test('with a system tray present the tray opens no app window at its start', async () => {
  runTray(newerHost);
  await until(() => fake.FakeTray.created.length === 1 && fake.theme.listeners.length > 0);
  expect(openedApp()).toEqual([]);
});

test('on Linux the tray icon is recreated when a StatusNotifier host appears after the tray started, and not for other bus names', async () => {
  runTray(newerHost);
  await until(() => fake.FakeTray.created.length === 1 && fake.theme.listeners.length > 0);
  const [first] = fake.FakeTray.created;
  const monitor = fake.spawned.find((spawn) => spawn.file === 'gdbus');
  if (process.platform === 'win32') {
    expect(monitor).toBeUndefined();
    expect(fake.FakeTray.created).toHaveLength(1);
    expect(first?.destroyed).toBe(false);
    expect(first?.image.path).toBe(join(iconDir, attentionIcon));
    expect(first?.toolTip).toBe('OpenKnowledge Cloud, needs you: update');
  } else {
    expect(monitor?.args.slice(0, 2)).toEqual(['monitor', '--session']);
    monitor?.stdout.write(
      [
        "/org/freedesktop/DBus: org.freedesktop.DBus.NameOwnerChanged ('org.freedesktop.Notifications', '', ':1.7')",
        "/org/freedesktop/DBus: org.freedesktop.DBus.NameOwnerChanged ('org.kde.StatusNotifierWatcher', '', ':1.42')",
        '',
      ].join('\n'),
    );
    await until(() => fake.FakeTray.created.length >= 2);
    expect(fake.FakeTray.created).toHaveLength(2);
    const second = fake.FakeTray.created[1];
    expect(first?.destroyed).toBe(true);
    expect(second?.destroyed).toBe(false);
    expect(second?.image.path).toBe(join(iconDir, attentionIcon));
    expect(second?.toolTip).toBe('OpenKnowledge Cloud, needs you: update');
    expect(labels(second?.openMenu())).toEqual(labels(first?.openMenu()));
  }
});

test('on Linux a change of the desktop color scheme redraws the tray menu with icons drawn for the new scheme', async () => {
  runTray(newerHost);
  await until(() => fake.FakeTray.created.length === 1 && fake.theme.listeners.length > 0);
  const [tray] = fake.FakeTray.created;
  const icons = () =>
    (tray?.openMenu() ?? []).flatMap(({ icon }) => {
      if (icon === undefined) return [];
      if (typeof icon === 'string' || !('path' in icon)) {
        throw new Error('Expected an image from the tray icon fixture');
      }
      return [String(icon.path)];
    });
  expect(icons().length).toBeGreaterThan(2);
  for (const icon of icons()) expect(icon).toMatch(/-light\.png$/);
  fake.theme.dark = true;
  for (const listener of fake.theme.listeners) listener();
  for (const icon of icons()) expect(icon).toMatch(/-dark\.png$/);
});

test('beside a newer background process Reopen Tray relaunches the tray from its own executable and exits, leaving the background process alone', async () => {
  runTray((paths) => {
    mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      paths.discoveryPath,
      JSON.stringify({ discoveryVersion: GATEWAY_DISCOVERY_VERSION + 1, pid: process.pid }),
      { mode: 0o600 },
    );
  });
  await until(() => labels(fake.FakeTray.created[0]?.openMenu()).includes('Reopen Tray'));
  expect(fake.appCalls).toEqual([]);
  press(fake.FakeTray.created[0]?.openMenu(), 'Reopen Tray');
  expect(fake.appCalls).toEqual(['relaunch', 'exit 0']);
  expect(fake.spawned.map((spawn) => spawn.file)).toEqual(backgroundMonitors);
});

test('beside a live background process that refuses the tray protocol, the tray shows Version mismatch with Reopen Tray and starts no host', async () => {
  const { home, paths } = trayHome();
  await serveLiveHostRewritingHello(paths, olderProtocol);
  startTray(home);
  await until(() => labels(fake.FakeTray.created[0]?.openMenu()).includes('Reopen Tray'));
  const [tray] = fake.FakeTray.created;
  expect(labels(tray?.openMenu())).toEqual([
    'OpenKnowledge Cloud',
    'Update OpenKnowledge Cloud',
    'Already updated? Reopen the tray to finish.',
    'Reopen Tray',
    '---',
    'Open OpenKnowledge Cloud',
    'Settings…',
  ]);
  expect(tray?.toolTip).toBe('OpenKnowledge Cloud, needs you: update');
  expect(fake.spawned.map((spawn) => spawn.file)).toEqual(backgroundMonitors);
});

test('beside a live background process whose control socket drops the hello, the tray shows it cannot verify the process and starts no host', async () => {
  const { home, paths } = trayHome();
  await serveLiveHostDroppingHello(paths);
  const now = Date.now;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + BACKGROUND_START_WAIT_MS);
  onTestFinished(() => clock.mockRestore());
  startTray(home);
  await until(() =>
    labels(fake.FakeTray.created[0]?.openMenu()).includes(
      'Can’t Verify the Running Background Process',
    ),
  );
  const [tray] = fake.FakeTray.created;
  expect(labels(tray?.openMenu())).toEqual([
    'OpenKnowledge Cloud',
    'Can’t Verify the Running Background Process',
    'Keep it running and check the background process log before trying again. Forcing it to quit can lose unsaved edits.',
    'Show Log',
    '---',
    'Open OpenKnowledge Cloud',
    'Settings…',
  ]);
  expect(tray?.toolTip).toBe('OpenKnowledge Cloud, needs you: can’t verify the background process');
  press(tray?.openMenu(), 'Show Log');
  expect(fake.revealed).toEqual([paths.logPath]);
  expect(fake.spawned.map((spawn) => spawn.file)).toEqual(backgroundMonitors);
});

const QUIT = 'Quit OpenKnowledge Cloud';

const subscribed = (host: ControlServer): boolean =>
  host.connections().some((connection) => connection.topics.has('menu'));

const appQuitAsks = (): readonly (readonly string[])[] =>
  fake.spawned
    .filter((spawn) => spawn.args.includes(ICON_QUIT_ARGUMENT))
    .map((spawn) => spawn.args);

test('Quit with no background process asks the app, and the tray quits only once the app says its windows agreed', async () => {
  await trayWithNothingRunning();
  press(fake.FakeTray.created[0]?.openMenu(), QUIT);
  expect(appQuitAsks()).toEqual([[ICON_QUIT_ARGUMENT]]);
  expect(fake.appCalls).toEqual([]);
  secondLaunch();
  expect(fake.appCalls).toEqual([]);
  secondLaunch(['--background', ICON_QUIT_ARGUMENT]);
  expect(fake.appCalls).toEqual(['quit']);
});

test('the tray quits when the background process asks it to close the icon', async () => {
  const { home, paths } = trayHome();
  const host = await serveLiveHost(paths, {
    'menu-view': () => ({ reach: 'online', local: [], cloud: [], agents: [], folders: [] }),
  });
  startTray(home);
  await until(() => subscribed(host));
  expect(fake.appCalls).toEqual([]);
  const tray = host.connections().find((connection) => connection.client === 'tray');
  expect(await tray?.ask(ICON_CLOSE_ASK, {})).toEqual({});
  await until(() => fake.appCalls.length > 0);
  expect(fake.appCalls).toEqual(['quit']);
});

test('a tray started only to be told the app quit, with no tray running, quits at once', () => {
  const { home } = trayHome();
  startTray(home, {}, ['--background', ICON_QUIT_ARGUMENT]);
  expect(fake.appCalls).toEqual(['quit']);
  expect(fake.FakeTray.created).toEqual([]);
});

test('Quit asks the connected background process and the tray quits only when it answers that it is quitting', async () => {
  const { home, paths } = trayHome();
  const asked: unknown[] = [];
  const outcomes: QuitReply[] = [{ outcome: 'stayed' }, { outcome: 'quitting' }];
  const host = await serveLiveHost(paths, {
    'menu-view': () => ({ reach: 'online', local: [], cloud: [], agents: [], folders: [] }),
    [QUIT_REQUEST]: (params) => {
      asked.push(params);
      return outcomes.shift() ?? null;
    },
  });
  startTray(home);
  await until(
    () => subscribed(host) && labels(fake.FakeTray.created[0]?.openMenu()).includes(QUIT),
  );
  press(fake.FakeTray.created[0]?.openMenu(), QUIT);
  await until(() =>
    logged.includes('Quit ended: nothing stopped because the app did not agree to quit'),
  );
  expect(fake.appCalls).toEqual([]);
  expect(fake.notified).toEqual([]);
  press(fake.FakeTray.created[0]?.openMenu(), QUIT);
  await until(() => fake.appCalls.length > 0);
  expect(asked).toEqual([{ by: 'tray' }, { by: 'tray' }]);
  expect(fake.appCalls).toEqual(['quit']);
});

test('a Quit that folder sync postpones leaves the tray running and tells the person why', async () => {
  const { home, paths } = trayHome();
  const host = await serveLiveHost(paths, {
    'menu-view': () => ({ reach: 'online', local: [], cloud: [], agents: [], folders: [] }),
    [QUIT_REQUEST]: () => ({ outcome: 'postponed' }) satisfies QuitReply,
  });
  startTray(home);
  await until(
    () => subscribed(host) && labels(fake.FakeTray.created[0]?.openMenu()).includes(QUIT),
  );
  press(fake.FakeTray.created[0]?.openMenu(), QUIT);
  await until(() => fake.notified.length > 0);
  expect(fake.notified).toEqual([
    {
      title: 'Couldn’t quit OpenKnowledge Cloud',
      body: 'Folder sync has an edit it can’t save yet. Quit again once it’s saved. If it stays unsaved, check disk space and folder permissions.',
    },
  ]);
  expect(fake.appCalls).toEqual([]);
});

test('the tray asks the background process to hold for it right after each greeting, its first connection and a reconnect alike', async () => {
  const { home, paths } = trayHome();
  const held: (readonly [string, boolean])[] = [];
  const handlers: Record<string, ControlHandler> = {
    hold: (_params, connection) => {
      held.push([connection.client, connection.topics.size > 0]);
      return null;
    },
    'menu-view': () => ({ reach: 'online', local: [], cloud: [], agents: [], folders: [] }),
  };
  const intervals = vi.spyOn(globalThis, 'setInterval');
  let firstViewRequested = false;
  const first = await serveHostAt(paths, {
    hold: (params, connection, peer) => {
      handlers.hold?.(params, connection, peer);
      return new Promise<void>((resolve) => first.server.once('close', resolve));
    },
    'menu-view': () => {
      firstViewRequested = true;
      return new Promise<void>((resolve) => first.server.once('close', resolve));
    },
  });
  const authorizingHost = readGatewayDiscovery(paths);
  if (!authorizingHost) throw new Error('The gateway was not published');
  startTray(home, { OK_DESKTOP_TRAY_HOST: `${authorizingHost.pid}@${authorizingHost.startedAt}` }, [
    '--opened-by-app',
  ]);
  await until(() => held.length === 1 && subscribed(first) && firstViewRequested);
  rmSync(paths.discoveryPath);
  await first.close();
  const second = await serveHostAt(paths, handlers);
  await until(() => held.length === 2 && subscribed(second));
  await until(() => intervals.mock.calls.some(([, ms]) => ms === RECONNECT_MS));
  intervals.mockRestore();
  expect(fake.appCalls).toEqual([]);
  expect(held).toEqual([
    ['tray', false],
    ['tray', false],
  ]);
});

test('a tray whose first connection fails during setup on a connection still open keeps checking, and takes the replacement with its hold', async () => {
  const { home, paths } = trayHome();
  const held: (readonly [string, boolean])[] = [];
  const handlers: Record<string, ControlHandler> = {
    hold: (_params, connection) => {
      held.push([connection.client, connection.topics.size > 0]);
      return null;
    },
    'menu-view': () => ({ reach: 'online', local: [], cloud: [], agents: [], folders: [] }),
  };
  const first = await serveHostAt(paths, handlers);
  let refusedSubscribe = false;
  first.server.on('connection', (socket) => {
    let pending = '';
    socket.prependListener('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const request = JSON.parse(line) as { readonly id?: unknown; readonly kind?: unknown };
        if (request.kind !== 'subscribe') continue;
        refusedSubscribe = true;
        socket.write(
          `${JSON.stringify({ id: request.id, ok: false, error: { code: 'failed', message: 'Not now.' } })}\n`,
        );
      }
    });
  });
  startTray(home);
  await until(() => refusedSubscribe && subscribed(first));
  writeDiscovery(paths, process.pid, { draining: true });
  await first.close();
  await until(() => logged.includes('tray host unavailable'));
  rmSync(paths.discoveryPath);
  const second = await serveHostAt(paths, handlers);
  vi.advanceTimersByTime(RECONNECT_MS);
  await until(() => held.length === 2 && subscribed(second));
  expect(held).toEqual([
    ['tray', false],
    ['tray', false],
  ]);
  expect(logged).toContain('the first connection attempt at login failed');
});

test('the tray quits when the background process announces a Quit another client asked for', async () => {
  const { home, paths } = trayHome();
  const host = await serveLiveHost(paths, {});
  startTray(home);
  await until(() => subscribed(host));
  host.publish('menu', { kind: 'stopping', reason: 'quit' });
  await until(() => fake.appCalls.length > 0);
  expect(fake.appCalls).toEqual(['quit']);
});

test("the tray hands the background process it starts the tray's own crash handler, not one named in the environment the tray was launched with", async () => {
  const trayHandler = String.raw`\\.\pipe\crashpad-tray`;
  const { home, paths } = trayHome();
  vi.stubEnv('CHROME_CRASHPAD_PIPE_NAME', trayHandler);
  startTray(home, { CHROME_CRASHPAD_PIPE_NAME: String.raw`\\.\pipe\crashpad-app` });
  await until(() => fake.spawned.some((spawn) => spawn.args.includes('host')));
  const host = await serveLiveHost(paths, {});
  await until(() => subscribed(host));
  const launched = fake.spawned.filter((spawn) => spawn.args.includes('host'));
  expect(launched).toHaveLength(1);
  expect(launched[0]?.env?.CHROME_CRASHPAD_PIPE_NAME).toBe(trayHandler);
  host.publish('menu', { kind: 'stopping', reason: 'quit' });
  await until(() => fake.appCalls.length > 0);
});

test('Quit beside a background process that is running but not connected says it is not answering, and beside one that is ending asks the app with no failure', async () => {
  const paths = await trayWithNothingRunning();
  const record = {
    discoveryVersion: GATEWAY_DISCOVERY_VERSION,
    pid: process.pid,
    port: 24819,
    url: 'http://127.0.0.1:24819',
    startedAt: new Date().toISOString(),
    host: 'app',
    tokenPath: paths.tokenPath,
    controlSocket: paths.controlSocketPath,
  };
  writeFileSync(paths.discoveryPath, JSON.stringify(record), { mode: 0o600 });
  press(fake.FakeTray.created[0]?.openMenu(), QUIT);
  expect(fake.notified).toEqual([
    { title: 'Couldn’t quit OpenKnowledge Cloud', body: 'Try again.' },
  ]);
  expect(appQuitAsks()).toEqual([]);
  writeFileSync(paths.discoveryPath, JSON.stringify({ ...record, draining: true }), {
    mode: 0o600,
  });
  press(fake.FakeTray.created[0]?.openMenu(), QUIT);
  expect(fake.notified).toHaveLength(1);
  expect(appQuitAsks()).toEqual([[ICON_QUIT_ARGUMENT]]);
  expect(fake.appCalls).toEqual([]);
});

test('Quit that the connected background process refuses leaves the tray running', async () => {
  const { home, paths } = trayHome();
  let refused = 0;
  const host = await serveLiveHost(paths, {
    'menu-view': () => ({ reach: 'online', local: [], cloud: [], agents: [], folders: [] }),
    [QUIT_REQUEST]: () => {
      refused++;
      throw new ControlError('ending', 'the process is ending');
    },
  });
  startTray(home);
  await until(
    () => subscribed(host) && labels(fake.FakeTray.created[0]?.openMenu()).includes(QUIT),
  );
  press(fake.FakeTray.created[0]?.openMenu(), QUIT);
  await until(() => logged.includes('the background process did not accept Quit'));
  expect(refused).toBe(1);
  expect(fake.notified).toEqual([
    { title: 'Couldn’t quit OpenKnowledge Cloud', body: 'Try again.' },
  ]);
  expect(fake.appCalls).toEqual([]);
});

test('a tray run from source watches the background process of the channel it starts', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-tray-dev-'));
  homes.push(home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  fake.state.userData = join(home, 'user-data');
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.dev, home);
  newerHost(paths);
  runBackgroundTray({
    variant: 'cloud',
    launch: {
      platform: process.platform === 'win32' ? 'win32' : 'linux',
      isPackaged: false,
      execPath:
        process.platform === 'win32'
          ? join(home, 'node_modules', 'electron', 'dist', 'electron.exe')
          : '/repo/node_modules/electron/dist/electron',
      cliMjsPath:
        process.platform === 'win32'
          ? join(home, 'packages', 'cli', 'dist', 'cli.mjs')
          : '/repo/packages/cli/dist/cli.mjs',
      env: { OPENKNOWLEDGE_CHANNEL: 'dev' },
      channel: 'dev',
    },
    home,
    version: 'test',
    trayPresent: async () => true,
    argv: [],
    iconDir,
    startLogger: { info: () => undefined, warn: () => undefined },
    log: (_fields, message) => {
      logged.push(message);
    },
  });
  await until(() => fake.FakeTray.created.length >= 1);
  await until(() => fake.FakeTray.created[0]?.toolTip === 'OpenKnowledge Cloud, needs you: update');
  expect(fake.FakeTray.created[0]?.image.path).toBe(join(iconDir, attentionIcon));
});

const FIRST_HOST_GONE =
  'the tray could not find the background host it was opened for; the tray is exiting';
const UNVERIFIED = 'a background host is running that the tray cannot verify; not starting another';
const RETRY =
  'the background host the tray could not verify was the one it started and has exited; trying the refused start again';
const CANNOT_VERIFY_TIP = 'OpenKnowledge Cloud, needs you: can’t verify the background process';
const RECONNECT_MS = 5_000;
const MENU_VIEW = {
  reach: 'offline',
  local: [],
  cloud: [],
  agents: [],
  folders: [],
  attention: { tone: 'gray' },
};
const SERVED_VIEW_ROW = 'Offline';

const hostLaunches = () => fake.spawned.filter((spawn) => spawn.args.includes('host'));

const launchTrigger = (launch: (typeof fake.spawned)[number] | undefined) =>
  launch?.args[launch.args.indexOf('--trigger') + 1];

const refusals = () => logged.filter((message) => message === UNVERIFIED).length;

const processColumn = (column: 'stat' | 'comm', pid: number): string =>
  realChildProcess
    .execFileSync('ps', ['-o', `${column}=`, '-p', String(pid)], { encoding: 'utf8' })
    .trim();

const processState = (pid: number): string => processColumn('stat', pid);

const exitedUncollectedProcess = async (): Promise<number> => {
  const holder = realChildProcess.spawn('sh', ['-c', 'read -r line <&3 & echo $!; exec sleep 30'], {
    stdio: ['ignore', 'pipe', 'ignore', 'pipe'],
  });
  onTestFinished(async () => {
    if (holder.exitCode !== null || holder.signalCode !== null) return;
    const ended = new Promise((resolve) => holder.once('exit', resolve));
    holder.kill('SIGKILL');
    await ended;
  });
  let printed = '';
  holder.stdout?.on('data', (chunk: Buffer) => {
    printed += chunk.toString('utf8');
  });
  await until(() => printed.includes('\n'));
  const pid = Number(printed.trim());
  await until(() => /(^|\/)sleep$/.test(processColumn('comm', Number(holder.pid))));
  holder.stdio[3]?.destroy();
  await until(() => processState(pid).startsWith('Z'));
  return pid;
};

const writeDiscovery = (
  paths: BackgroundHostPaths,
  pid: number,
  marks: Readonly<Record<string, unknown>> = {},
) =>
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid,
      port: 24819,
      url: 'http://127.0.0.1:24819',
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
      ...marks,
    }),
    { mode: 0o600 },
  );

const serveHostAt = async (
  paths: BackgroundHostPaths,
  handlers: Readonly<Record<string, ControlHandler>> = {},
  service?: GatewayIdentity['service'],
  greeting?: () => void,
): Promise<ControlServer> => {
  ensureGatewayToken(paths);
  if (process.platform !== 'win32') {
    const socketDir = dirname(paths.controlSocketPath);
    if (!existsSync(socketDir)) {
      mkdirSync(socketDir, { recursive: true, mode: 0o700 });
      onTestFinished(() => rmSync(socketDir, { recursive: true, force: true }));
    }
  }
  const host = await serveControlSocket(paths, {
    hello: () => {
      greeting?.();
      return {
        pid: process.pid,
        port: 24819,
        version: 'test',
        host: 'app',
        ...(service && { slot: 'oss', buildId: 'a'.repeat(64), instance: 'tray-test', service }),
      };
    },
    handlers,
  });
  onTestFinished(() => host.close());
  writeDiscovery(paths, process.pid);
  return host;
};

test('a delayed app-opened tray exits without starting a host after its host has quit', async () => {
  const { home } = trayHome();
  const launchedFor = `${process.pid}@2026-01-01T00:00:00.000Z`;
  startTray(home, { OK_DESKTOP_TRAY_HOST: launchedFor }, ['--opened-by-app']);

  await until(() => fake.appCalls.length > 0 || hostLaunches().length > 0);
  expect(hostLaunches()).toEqual([]);
  expect(fake.appCalls).toEqual(['quit']);
  expect(logged).toContain(FIRST_HOST_GONE);
});

describe('on Windows, where another user can take the control pipe\u2019s name', () => {
  const trayBeside = async (tokenHolder: 'this user' | 'another user') => {
    const { home, paths } = trayHome();
    const asked: string[] = [];
    const served =
      tokenHolder === 'this user'
        ? paths
        : { ...paths, tokenPath: join(paths.runDir, 'another-user.token') };
    ensureGatewayToken(paths);
    await serveHostAt(served, {
      hold: () => {
        asked.push('hold');
        return null;
      },
      'menu-view': () => {
        asked.push('menu-view');
        return MENU_VIEW;
      },
    });
    writeDiscovery(paths, process.pid);
    startTray(home);
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
    return asked;
  };

  test('the tray joins the background process that holds this user\u2019s gateway token', async () => {
    const asked = await trayBeside('this user');
    await until(() => fake.FakeTray.created[0]?.toolTip === 'OpenKnowledge Cloud, offline');
    expect(asked).toEqual(['hold', 'menu-view']);
    expect(refusals()).toBe(0);
    expect(hostLaunches()).toEqual([]);
  });

  test('the tray asks nothing of a peer that only repeats the recorded pid and port, and says it cannot verify it', async () => {
    const asked = await trayBeside('another user');
    await until(() => asked.length > 0 || refusals() > 0);
    expect(asked).toEqual([]);
    await until(() => fake.FakeTray.created[0]?.toolTip === CANNOT_VERIFY_TIP);
    expect(asked).toEqual([]);
    expect(hostLaunches()).toEqual([]);
  });
});

test('a delayed app-opened tray leaves a replacement host alone even when it has the old PID', async () => {
  const { home, paths } = trayHome();
  const hold = vi.fn(() => null);
  await serveHostAt(paths, { hold, 'menu-view': () => MENU_VIEW });
  const launchedFor = `${process.pid}@2026-01-01T00:00:00.000Z`;
  startTray(home, { OK_DESKTOP_TRAY_HOST: launchedFor }, ['--opened-by-app']);

  await until(() => fake.appCalls.length > 0 || hold.mock.calls.length > 0);
  expect(hold).not.toHaveBeenCalled();
  expect(hostLaunches()).toEqual([]);
  expect(fake.appCalls).toEqual(['quit']);
});

test('an app-opened tray exits without starting a host when the host that opened it has died', async () => {
  const { home, paths } = trayHome();
  ensurePrivateRunDir(paths);
  const { pid, status } = realChildProcess.spawnSync(process.execPath, ['-e', '']);
  expect(status).toBe(0);
  const startedAt = '2026-01-01T00:00:00.000Z';
  writeDiscovery(paths, pid, { startedAt });
  startTray(home, { OK_DESKTOP_TRAY_HOST: `${pid}@${startedAt}` }, ['--opened-by-app']);

  await until(() => fake.appCalls.length > 0 || logged.includes('tray host unavailable'));
  expect(fake.appCalls).toEqual(['quit']);
  expect(hostLaunches()).toEqual([]);
});

test('an app-opened tray reports a host it cannot verify, then exits once that host is gone', async () => {
  const { home, paths } = trayHome();
  ensurePrivateRunDir(paths);
  const startedAt = new Date().toISOString();
  writeDiscovery(paths, process.pid, { startedAt });
  startTray(home, { OK_DESKTOP_TRAY_HOST: `${process.pid}@${startedAt}` }, ['--opened-by-app']);

  await until(() => fake.FakeTray.created[0]?.toolTip === CANNOT_VERIFY_TIP);
  expect(refusals()).toBe(1);
  expect(fake.appCalls).toEqual([]);

  rmSync(paths.discoveryPath);
  vi.advanceTimersByTime(RECONNECT_MS);
  await until(() => fake.appCalls.length > 0);
  expect(fake.appCalls).toEqual(['quit']);
  expect(hostLaunches()).toEqual([]);
});

const stopAnswering = async (paths: BackgroundHostPaths, host: ControlServer) => {
  const heldSocket = `${paths.controlSocketPath}.held`;
  renameSync(paths.controlSocketPath, heldSocket);
  const closed = host.close();
  renameSync(heldSocket, paths.controlSocketPath);
  await closed;
};

const leaveUnansweredSocket = async (paths: BackgroundHostPaths) =>
  stopAnswering(paths, await serveHostAt(paths));

const UNANSWERED = { value: { kind: 'unverified', category: 'control-unanswered' } };

test.skipIf(process.platform === 'win32')(
  'the tray warns only after a new background process has had 20 seconds to answer and never starts a second one',
  async () => {
    const { home, paths } = trayHome();
    await leaveUnansweredSocket(paths);
    const started = Date.now();
    writeDiscovery(paths, process.pid, { startedAt: new Date(started).toISOString() });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(started + 5_000);
    onTestFinished(() => clock.mockRestore());

    startTray(home);
    await until(() => refusals() === 1);
    const [tray] = fake.FakeTray.created;
    expect(vi.mocked(inspectGatewayOwner).mock.settledResults.at(-1)).toMatchObject(UNANSWERED);
    expect(tray?.toolTip).toBe('OpenKnowledge Cloud');
    expect(labels(tray?.openMenu())).toEqual([
      'OpenKnowledge Cloud',
      '---',
      'Open OpenKnowledge Cloud',
      'Settings…',
    ]);
    expect(hostLaunches()).toEqual([]);

    clock.mockReturnValue(started + 20_000);
    vi.advanceTimersByTime(RECONNECT_MS);
    await until(() => tray?.toolTip === CANNOT_VERIFY_TIP);
    expect(hostLaunches()).toEqual([]);
  },
);

test.skipIf(process.platform === 'win32')(
  'the tray warns at once when a new background process that has answered it goes silent',
  async () => {
    const { home, paths } = trayHome();
    const host = await serveHostAt(paths, { 'menu-view': () => MENU_VIEW });
    startTray(home);
    await until(() => subscribed(host));

    await stopAnswering(paths, host);
    await until(() => refusals() === 1);
    expect(vi.mocked(inspectGatewayOwner).mock.settledResults.at(-1)).toMatchObject(UNANSWERED);
    await until(() => fake.FakeTray.created[0]?.toolTip === CANNOT_VERIFY_TIP);
    expect(hostLaunches()).toEqual([]);
  },
);

test.skipIf(process.platform === 'win32').each([
  ['turned it away', serveLiveHostDroppingHello, CANNOT_VERIFY_TIP],
  ['needs a newer app', newerHost, 'OpenKnowledge Cloud, needs you: update'],
])(
  'the tray warns at once when a new background process that %s goes silent',
  async (_, refuse, tip) => {
    const { home, paths } = trayHome();
    await refuse(paths);
    startTray(home);
    await until(() => fake.FakeTray.created[0]?.toolTip === tip);
    const [tray] = fake.FakeTray.created;
    expect.assert(tray);

    rmSync(paths.controlSocketPath, { force: true });
    await leaveUnansweredSocket(paths);
    tray.toolTip = '';
    vi.advanceTimersByTime(RECONNECT_MS);
    await until(() => tray.toolTip !== '');
    expect(vi.mocked(inspectGatewayOwner).mock.settledResults.at(-1)).toMatchObject(UNANSWERED);
    expect(tray.toolTip).toBe(CANNOT_VERIFY_TIP);
    expect(hostLaunches()).toEqual([]);
  },
);

test.skipIf(process.platform === 'win32')(
  'an app-opened tray leaves running a host that stops answering before the first connection',
  async () => {
    const { home, paths } = trayHome();
    await leaveUnansweredSocket(paths);
    const startedAt = new Date().toISOString();
    writeDiscovery(paths, process.pid, { startedAt });
    const inspections = vi.mocked(inspectGatewayOwner).mock;
    const before = inspections.settledResults.length;
    const inspected = (count: number) =>
      until(
        () =>
          inspections.settledResults.length === before + count &&
          inspections.settledResults.every((result) => result.type !== 'incomplete'),
      );
    const clockStart = Date.now();
    let elapsed = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => clockStart + elapsed);
    onTestFinished(() => clock.mockRestore());

    startTray(home, { OK_DESKTOP_TRAY_HOST: `${process.pid}@${startedAt}` }, ['--opened-by-app']);
    await inspected(1);
    await until(() => fake.FakeTray.created[0]?.toolTip === CANNOT_VERIFY_TIP);
    expect(inspections.settledResults.at(-1)).toMatchObject(UNANSWERED);
    const polls = Math.ceil(HOST_STOP_WAIT_MS / 15_000) + 1;
    for (let poll = 1; poll <= polls; poll += 1) {
      elapsed += 15_000;
      vi.advanceTimersByTime(RECONNECT_MS);
      await inspected(poll + 1);
    }
    expect(fake.appCalls).toEqual([]);
    rmSync(paths.discoveryPath);
    vi.advanceTimersByTime(RECONNECT_MS);
    await until(() => fake.appCalls.length > 0);

    expect(logged.filter((message) => message.includes('stopped answering'))).toEqual([]);
    expect(hostLaunches()).toEqual([]);
  },
);

test('an app-opened tray does not join a host that starts quitting while it answers the greeting', async () => {
  const { home, paths } = trayHome();
  const hold = vi.fn(() => null);
  const startedAt = new Date().toISOString();
  const inspections = vi.mocked(inspectGatewayOwner).mock;
  const before = inspections.settledResults.length;
  await serveHostAt(paths, { hold, 'menu-view': () => MENU_VIEW }, undefined, () =>
    writeDiscovery(paths, process.pid, { startedAt, draining: true }),
  );
  writeDiscovery(paths, process.pid, { startedAt });
  startTray(home, { OK_DESKTOP_TRAY_HOST: `${process.pid}@${startedAt}` }, ['--opened-by-app']);

  await until(() => inspections.settledResults[before]?.type === 'fulfilled');
  expect(inspections.settledResults[before]).toMatchObject({ value: { kind: 'owner' } });

  rmSync(paths.discoveryPath);
  vi.advanceTimersByTime(RECONNECT_MS);
  await until(() => fake.appCalls.length > 0);
  expect(hold).not.toHaveBeenCalled();
  expect(fake.appCalls).toEqual(['quit']);
  expect(hostLaunches()).toEqual([]);
});

test('Reopen Tray uses the current launch arguments without the old app authorization', async () => {
  const { home, paths } = trayHome();
  const host = await serveHostAt(paths, { 'menu-view': () => MENU_VIEW });
  const authorizingHost = readGatewayDiscovery(paths);
  if (!authorizingHost) throw new Error('The gateway was not published');
  startTray(home, { OK_DESKTOP_TRAY_HOST: `${authorizingHost.pid}@${authorizingHost.startedAt}` }, [
    'app',
    '--background',
    '--opened-by-app',
  ]);
  await until(() => subscribed(host));
  newerHost(paths);
  await host.close();
  await until(() => labels(fake.FakeTray.created[0]?.openMenu()).includes('Reopen Tray'));
  press(fake.FakeTray.created[0]?.openMenu(), 'Reopen Tray');

  expect(fake.app.relaunch).toHaveBeenCalledExactlyOnceWith({ args: ['--background'] });
  expect(fake.appCalls).toEqual(['relaunch', 'exit 0']);
  expect(hostLaunches()).toEqual([]);
});

const refusedBesideExitedChild = async (): Promise<{
  paths: BackgroundHostPaths;
  exited: number;
  firstLaunch: (typeof fake.spawned)[number] | undefined;
}> => {
  const { home, paths } = trayHome();
  const exited = await exitedUncollectedProcess();
  fake.hostPids.push(exited);
  startTray(home);
  await until(() => hostLaunches().length === 1);
  const adopted = await serveHostAt(paths, { 'menu-view': () => MENU_VIEW });
  await until(() => labels(fake.FakeTray.created[0]?.openMenu()).includes(SERVED_VIEW_ROW));
  writeDiscovery(paths, exited);
  await adopted.close();
  await until(() => refusals() >= 1);
  return { paths, exited, firstLaunch: hostLaunches()[0] };
};

describe.skipIf(process.platform === 'win32')(
  'beside a background process it started that has exited but is not yet collected (a POSIX zombie; Windows keeps no exited process for a liveness probe to find, so there the packaged Windows run is the check)',
  () => {
    test('the tray asks again for the start it refused once that process exits', async () => {
      const { paths, firstLaunch } = await refusedBesideExitedChild();
      expect(launchTrigger(firstLaunch)).toBe('login');
      firstLaunch?.child.emit('exit', null, 'SIGKILL');
      expect(logged).toContain(RETRY);
      await until(() => hostLaunches().length === 2);
      expect(launchTrigger(hostLaunches()[1])).toBe('menu');
      const replacement = await serveHostAt(paths);
      await until(() => subscribed(replacement));
      replacement.publish('menu', { kind: 'stopping', reason: 'quit' });
      await until(() => fake.appCalls.length > 0);
    });

    test('after the tray adopts a background process, a start it refused earlier is not asked for again when the exited process goes', async () => {
      let views = 0;
      const { paths, exited, firstLaunch } = await refusedBesideExitedChild();
      const adopted = await serveHostAt(paths, {
        'menu-view': () => {
          views += 1;
          return MENU_VIEW;
        },
      });
      vi.advanceTimersByTime(RECONNECT_MS);
      await until(() => subscribed(adopted) && views === 1);
      adopted.publish('menu', { kind: 'stopping', reason: 'stop' });
      adopted.publish('menu', { kind: 'changed' });
      await until(() => views === 2);
      const refusedBefore = refusals();
      writeDiscovery(paths, exited);
      await adopted.close();
      await until(
        () => refusals() > refusedBefore && fake.FakeTray.created[0]?.toolTip === CANNOT_VERIFY_TIP,
      );
      firstLaunch?.child.emit('exit', null, 'SIGKILL');
      expect(logged).not.toContain(RETRY);
      vi.advanceTimersByTime(RECONNECT_MS);
      await until(() => fake.FakeTray.created[0]?.toolTip !== CANNOT_VERIFY_TIP);
      expect(hostLaunches()).toHaveLength(1);
    });
  },
);

const STOPPING_RETRY =
  'the background host that was stopping was the one the tray started and has exited; trying the refused start again';

const ownerVerifications = (paths: BackgroundHostPaths): number =>
  existsSync(paths.logPath)
    ? readFileSync(paths.logPath, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .filter((line) => (JSON.parse(line) as { phase?: unknown }).phase === 'owner-verification')
        .length
    : 0;

test('beside a background process that is stopping the tray calls nothing unverifiable and starts nothing, then starts one once that process has gone', async () => {
  const { home, paths } = trayHome();
  ensurePrivateRunDir(paths);
  writeDiscovery(paths, process.pid, { draining: true });
  startTray(home);
  await until(() => logged.includes('tray host unavailable'));
  expect(hostLaunches()).toEqual([]);
  expect(refusals()).toBe(0);
  expect(ownerVerifications(paths)).toBe(0);
  expect(fake.FakeTray.created[0]?.toolTip).not.toBe(CANNOT_VERIFY_TIP);
  writeDiscovery(paths, process.pid);
  vi.advanceTimersByTime(RECONNECT_MS);
  await until(() => refusals() === 1 && fake.FakeTray.created[0]?.toolTip === CANNOT_VERIFY_TIP);
  expect(ownerVerifications(paths)).toBe(1);
  expect(hostLaunches()).toEqual([]);
  rmSync(paths.discoveryPath);
  secondLaunch();
  await until(() => hostLaunches().length === 1);
  const replacement = await serveHostAt(paths);
  await until(() => subscribed(replacement));
  replacement.publish('menu', { kind: 'stopping', reason: 'quit' });
  await until(() => fake.appCalls.length > 0);
});

test('a start the tray refused while its own background process was stopping is asked for again once that process exits', async () => {
  const { home, paths } = trayHome();
  fake.hostPids.push(process.pid);
  startTray(home);
  await until(() => hostLaunches().length === 1);
  let views = 0;
  const adopted = await serveHostAt(paths, {
    'menu-view': () => {
      views += 1;
      return MENU_VIEW;
    },
  });
  await until(() => subscribed(adopted) && views >= 1);
  adopted.publish('menu', { kind: 'stopping', reason: 'stop' });
  adopted.publish('menu', { kind: 'changed' });
  await until(() => views >= 2);
  secondLaunch();
  writeDiscovery(paths, process.pid, { draining: true });
  await adopted.close();
  await until(() => logged.includes('tray host unavailable'));
  expect(hostLaunches()).toHaveLength(1);
  rmSync(paths.discoveryPath);
  hostLaunches()[0]?.child.emit('exit', 0, null);
  expect(logged).toContain(STOPPING_RETRY);
  expect(logged).not.toContain(RETRY);
  await until(() => hostLaunches().length === 2);
  expect(launchTrigger(hostLaunches()[1])).toBe('app');
  const replacement = await serveHostAt(paths);
  await until(() => subscribed(replacement));
  replacement.publish('menu', { kind: 'stopping', reason: 'quit' });
  await until(() => fake.appCalls.length > 0);
});

describe('beside a record a killed background process left, whose process id now belongs to another live process', () => {
  beforeEach(() => {
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  test('the tray starts a background process on its first trigger and calls nothing unverifiable', async () => {
    if (process.platform === 'win32') onTestFinished(registerWindowsProcessStartReader());
    const { home, paths } = trayHome();
    ensurePrivateRunDir(paths);
    const other = realChildProcess.spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000);"],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    onTestFinished(async () => {
      if (other.exitCode !== null || other.signalCode !== null) return;
      const ended = new Promise((resolve) => other.once('exit', resolve));
      other.kill('SIGKILL');
      await ended;
    });
    await new Promise((resolve) => other.stdout?.once('data', resolve));
    const pid = other.pid;
    const token = processStartToken(readProcessStart(process.pid));
    const bootAt = readBootStartedAtMs();
    if (pid === undefined || token === undefined || bootAt === null)
      throw new Error('this computer reports no process start or no boot');
    writeDiscovery(paths, pid, {
      startedAt: new Date(bootAt).toISOString(),
      machineId: getMachineId(),
      hostname: hostname(),
      processStart:
        'bootId' in token ? { ...token, bootId: randomUUID() } : { startedAtMs: bootAt },
    });
    startTray(home);
    await until(() => hostLaunches().length === 1);
    expect(launchTrigger(hostLaunches()[0])).toBe('login');
    expect(refusals()).toBe(0);
    expect(ownerVerifications(paths)).toBe(0);
    writeDiscovery(paths, pid);
    await until(() => refusals() === 1);
    expect(ownerVerifications(paths)).toBe(1);
    const adopted = await serveHostAt(paths);
    await until(() => subscribed(adopted));
    adopted.publish('menu', { kind: 'stopping', reason: 'quit' });
    await until(() => fake.appCalls.length > 0);
  });
});

test.each(['stable', 'beta'] as const)(
  'the %s tray uses its own product name and channel paths',
  async (variant) => {
    const home = mkdtempSync(join(tmpdir(), `ok-tray-${variant}-`));
    homes.push(home);
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
    fake.state.userData = join(home, 'user-data');
    const product = DESKTOP_PRODUCTS[variant];
    const paths = backgroundHostPaths(product, home);
    newerHost(paths);
    runBackgroundTray({
      variant,
      launch: {
        platform: process.platform === 'win32' ? 'win32' : 'linux',
        isPackaged: true,
        channel: variant,
        execPath:
          process.platform === 'win32'
            ? join(home, `${product.productName}.exe`)
            : `/opt/${product.productName}/${product.linuxExecutableName}`,
        cliMjsPath:
          process.platform === 'win32'
            ? join(home, 'resources', 'cli.mjs')
            : `/opt/${product.productName}/resources/cli.mjs`,
        env: {},
      },
      home,
      version: 'test',
      argv: [],
      trayPresent: async () => true,
      iconDir,
      startLogger: { info: () => undefined, warn: () => undefined },
      log: (_fields, message) => {
        logged.push(message);
      },
    });
    await until(() => fake.FakeTray.created.length >= 1);
    await until(
      () => fake.FakeTray.created[0]?.toolTip === `${product.productName}, needs you: update`,
    );
    expect(labels(fake.FakeTray.created[0]?.openMenu())).toContain(`Open ${product.productName}`);
  },
);

test.each(['configured', 'device'] as const)(
  'OSS tray restarts the adopted %s service first and refuses a different successor',
  async (mode) => {
    const { home } = trayHome();
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home);
    const configured = {
      kind: 'configured',
      server: CloudServerSchema.parse('https://selected.test'),
    } as const;
    const device = { kind: 'device' } as const;
    const service = mode === 'device' ? device : configured;
    const holds: string[] = [];
    const serve = (id: string, serving = service) =>
      serveHostAt(paths, { hold: () => holds.push(id), 'menu-view': () => MENU_VIEW }, serving);
    const first = await serve('initial');
    startTray(home, { OK_CLOUD_ORIGIN: 'https://embedded.test' }, [], true, 'oss');
    await until(() => subscribed(first));
    expect(hostLaunches()).toEqual([]);
    rmSync(paths.discoveryPath);
    await first.close();
    await until(() => hostLaunches().length === 1);
    const [restart] = hostLaunches();
    expect(launchTrigger(restart)).toBe('menu');
    expect.soft(restart?.env?.OK_CLOUD_ORIGIN).toBe(mode === 'device' ? '' : configured.server);
    expect.soft(restart?.env?.OK_DESKTOP_HOST_DEVICE).toBe(mode === 'device' ? '1' : undefined);
    const wrong = await serve('conflict', mode === 'device' ? configured : device);
    await until(() => refusals() > 0 || subscribed(wrong));
    expect.soft(subscribed(wrong)).toBe(false);
    rmSync(paths.discoveryPath);
    await wrong.close();
    const restored = await serve('restored');
    await until(() => subscribed(restored));
    expect(holds).toEqual(['initial', 'restored']);
    expect(hostLaunches()).toHaveLength(1);
    restored.publish('menu', { kind: 'stopping', reason: 'quit' });
    await until(() => fake.appCalls.length > 0);
  },
);

test('on Windows a tray refused over the lock file of an ended one shows once the file is gone', async () => {
  const { home } = trayHome();
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  fake.state.lockRefusals = 2;
  startTray(home);
  await until(() => fake.FakeTray.created.length > 0);
  expect(fake.lockRequests).toHaveLength(3);
  expect(fake.appCalls).toEqual([]);
});

test('OSS tray rejects a conflicting second quit before acting', async () => {
  const { home } = trayHome();
  startTray(home, {}, [], true, 'oss');
  await until(() => fake.FakeTray.created.length > 0);
  for (const listener of fake.appListeners.get('second-instance') ?? [])
    listener({}, [ICON_QUIT_ARGUMENT], '', { explicitOrigin: 'https://other.test' });
  expect(fake.appCalls).toEqual([]);
  secondLaunch([ICON_QUIT_ARGUMENT]);
  expect(fake.appCalls).toEqual(['quit']);
});

test('OSS tray pinned to a Cloud server quits when the app answers its Quit with no background process connected', async () => {
  const { home } = trayHome();
  startTray(
    home,
    { OK_CLOUD_ORIGIN: 'https://pinned.test' },
    [],
    true,
    'oss',
    'https://pinned.test',
  );
  await until(() => fake.FakeTray.created.length > 0);
  expect(fake.appCalls).toEqual([]);
  for (const listener of fake.appListeners.get('second-instance') ?? [])
    listener({}, [ICON_QUIT_ARGUMENT], '', { explicitOrigin: 'https://pinned.test' });
  expect(fake.appCalls).toEqual(['quit']);
});

test('OSS tray pinned to device mode carries that pin in its single-instance request', async () => {
  const { home } = trayHome();
  startTray(home, { OK_DESKTOP_HOST_DEVICE: '1' }, [], true, 'oss', null);
  await until(() => fake.FakeTray.created.length > 0);
  expect(fake.lockRequests).toEqual([{ explicitOrigin: null }]);
});

test('OSS tray pinned to device mode quits when the app answers its Quit with no background process connected', async () => {
  const { home } = trayHome();
  startTray(home, { OK_DESKTOP_HOST_DEVICE: '1' }, [], true, 'oss', null);
  await until(() => fake.FakeTray.created.length > 0);
  expect(fake.appCalls).toEqual([]);
  for (const listener of fake.appListeners.get('second-instance') ?? [])
    listener({}, [ICON_QUIT_ARGUMENT], '', { explicitOrigin: null });
  expect(fake.appCalls).toEqual(['quit']);
});

test('OSS tray pinned to a Cloud server ignores a device-mode Quit before acting', async () => {
  const { home } = trayHome();
  startTray(
    home,
    { OK_CLOUD_ORIGIN: 'https://pinned.test' },
    [],
    true,
    'oss',
    'https://pinned.test',
  );
  await until(() => fake.FakeTray.created.length > 0);
  for (const listener of fake.appListeners.get('second-instance') ?? [])
    listener({}, [ICON_QUIT_ARGUMENT], '', { explicitOrigin: null });
  expect(fake.appCalls).toEqual([]);
});

test('OSS tray refuses another build before any hold or menu request', async () => {
  const { home } = trayHome();
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home);
  let holds = 0;
  const host = await serveLiveHostRewritingHello(
    paths,
    {
      hello: (frame) => frame,
      reply: (frame) => ({
        ...frame,
        result: {
          ...Object(frame.result),
          slot: 'oss',
          buildId: 'b'.repeat(64),
          service: { kind: 'device' },
          instance: 'other',
        },
      }),
    },
    {
      hold: () => {
        holds++;
        return {};
      },
      'menu-view': () => ({ reach: 'online', local: [], cloud: [], agents: [], folders: [] }),
    },
  );
  startTray(home, {}, [], true, 'oss');
  await until(() => holds > 0 || logged.some((message) => message.includes('cannot verify')));
  expect(holds).toBe(0);
  expect(subscribed(host)).toBe(false);
  expect(fake.spawned.map((spec) => spec.file)).toEqual(backgroundMonitors);
});
