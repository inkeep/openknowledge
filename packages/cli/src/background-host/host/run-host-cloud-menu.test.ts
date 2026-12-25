import { readFileSync } from 'node:fs';
import type { MenuBarReply } from '@inkeep/openknowledge-core/server';
import * as bindings from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';

type ListedBrain = { id: string; name: string; qualifiedName: string };

const apiToken = vi.hoisted(() => ({
  fail: 'discovery-failed' as string | null,
  asked: 0,
  answered: Promise.resolve(),
}));
type CloudAnsweredError = { code: string; message: string; retryable: boolean };

const account = vi.hoisted(() => ({
  connectionClosed: vi.fn(),
  status: 'unknown' as 'signed-in' | 'signed-out' | 'unknown',
  listeners: [] as ((origin: string, signedIn: boolean) => void)[],
}));

const cloudList = vi.hoisted(() => ({
  projects: [] as ListedBrain[] | string,
  error: undefined as CloudAnsweredError | undefined,
}));

vi.mock('../auth/host-auth.ts', async (importOriginal) => ({
  hostCloudOrigin: (await importOriginal<typeof import('../auth/host-auth.ts')>()).hostCloudOrigin,
  startHostCloudAuth: async () => ({
    trustedOrigin: 'https://cloud.example',
    frontDoor: {
      onAccountChange: (listener: (origin: string, signedIn: boolean) => void) => {
        account.listeners.push(listener);
        return () => undefined;
      },
      accountStatus: async () => account.status,
      onSignedInAccountChange: () => () => undefined,
      apiToken: async () => {
        apiToken.asked++;
        await apiToken.answered;
        if (apiToken.fail === null)
          return { kind: 'token' as const, token: { accessToken: 'token' } };
        throw Object.assign(new Error(`account token failed (${apiToken.fail})`), {
          code: apiToken.fail,
        });
      },
    },
    cloudReachable: async () => ({ reachable: true }),
    keyringService: 'test',
    handlers: {},
    connectionClosed: account.connectionClosed,
    tokenSocket: undefined,
    passedOver: [],
    close: async () => undefined,
  }),
}));

const LONGEST_MENU_WAIT_MS = 5_000;
const menuPushes = vi.hoisted(() => ({ timesSooner: 1 }));

vi.mock('../status/menu-pushes.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../status/menu-pushes.ts')>();
  return {
    ...original,
    createMenuPushes(options: Parameters<typeof original.createMenuPushes>[0]) {
      const pushes = original.createMenuPushes(options);
      return {
        ...pushes,
        changed() {
          const schedule = globalThis.setTimeout;
          const arming = vi
            .spyOn(globalThis, 'setTimeout')
            .mockImplementation((callback, ms = 0, ...args) =>
              schedule(
                callback,
                ms < LONGEST_MENU_WAIT_MS ? ms / menuPushes.timesSooner : ms,
                ...args,
              ),
            );
          try {
            pushes.changed();
          } finally {
            arming.mockRestore();
          }
        },
      };
    },
  };
});

vi.mock('@inkeep/openknowledge-server/brain-mcp', async (importOriginal) => {
  const original = await importOriginal<typeof import('@inkeep/openknowledge-server/brain-mcp')>();
  return {
    ...original,
    loadFederatedTools: async () => ({
      ...(await original.loadFederatedTools()),
      forwardToolCall: async () => ({
        structuredContent:
          cloudList.error === undefined
            ? { brains: cloudList.projects }
            : { error: cloudList.error },
      }),
    }),
  };
});

const { DISCOVERY_RELIST_MS, runBackgroundHost } = await import('./run-host.ts');
const { menuViewSchema } = await import('../../commands/ps.ts');
const { connectControlSocket, writeFederatedMcpPointer } = await import(
  '@inkeep/openknowledge-core/server'
);

type Client = Awaited<ReturnType<typeof connectControlSocket>>;
type CloudState = {
  fail: string | null;
  projects: ListedBrain[] | string;
  error?: CloudAnsweredError;
};

const RETRYING = 'unknown · 0 · unavailable';
const ONE_LISTED = 'online · 1 · online';
const TWO_LISTED = 'online · 2 · online';
const OFFLINE = 'offline · 0 · offline';
const ONE_BRAIN = [{ id: 'p-1', name: 'handbook', qualifiedName: 'acme/handbook' }];
const TWO_BRAINS = [...ONE_BRAIN, { id: 'p-2', name: 'runbooks', qualifiedName: 'acme/runbooks' }];
const CLOUD_OFFLINE: CloudState = { fail: 'cloud-unreachable', projects: [] };
const CLOUD_BUSY: CloudState = {
  fail: null,
  projects: [],
  error: { code: 'cloud-unavailable', message: 'Cloud is busy.', retryable: true },
};
const CLOUD_FORBIDDEN: CloudState = {
  fail: null,
  projects: [],
  error: { code: 'forbidden', message: 'This account cannot list projects.', retryable: false },
};

let hostHome: HostHome;
let host: Awaited<ReturnType<typeof runBackgroundHost>> | undefined;
let releaseCloud: () => void = () => undefined;
const clients: Client[] = [];

beforeEach(() => {
  menuPushes.timesSooner = 20;
  hostHome = createHostHome();
  apiToken.fail = 'discovery-failed';
  apiToken.asked = 0;
  apiToken.answered = Promise.resolve();
  cloudList.projects = [];
  cloudList.error = undefined;
  account.connectionClosed.mockClear();
  account.status = 'unknown';
  account.listeners = [];
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  releaseCloud();
  for (const client of clients.splice(0)) client.close();
  if (host && typeof host !== 'string') await host.stop('stop');
  host = undefined;
  hostHome.remove();
});

const setCloud = (state: CloudState) => {
  apiToken.fail = state.fail;
  cloudList.projects = state.projects;
  cloudList.error = state.error;
};

const holdCloudAnswers = () => {
  ({ promise: apiToken.answered, resolve: releaseCloud } = Promise.withResolvers<void>());
  return apiToken.asked;
};

const cloudState = async (client: Client, menuOpen = true) => {
  const view = (await client.request('menu-view', { menuOpen })) as {
    reach: string;
    cloud: readonly unknown[];
  };
  const { cloudReach } = (await client.request('status')) as { cloudReach: string };
  return `${view.reach} · ${view.cloud.length} · ${cloudReach}`;
};

async function startHostAtLogin() {
  writeFederatedMcpPointer(hostHome.home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://cloud.example/auth',
    keyringService: 'test',
  });
  host = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
  const probe = await connectControlSocket(host.paths.controlSocketPath, {
    unprovenForTest: true,
    client: 'cli',
    version: 'test',
  });
  clients.push(probe);
  return {
    socketPath: host.paths.controlSocketPath,
    hostCloud: () => cloudState(probe),
  };
}

async function connectMenu(socketPath: string) {
  const client = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'tray',
    version: 'test',
  });
  clients.push(client);
  const eventRefreshes = new Set<Promise<void>>();
  const menu = {
    cloud: '',
    connected: Promise.resolve(),
    async load(menuOpen: boolean) {
      try {
        menu.cloud = await cloudState(client, menuOpen);
      } catch (error) {
        menu.cloud = `menu-view failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    refresh: () => menu.load(true),
    async quiet() {
      await client.request('status');
      await Promise.all(eventRefreshes);
    },
  };
  await client.subscribe(['folders', 'menu'], (_topic, event) => {
    if (event.kind === 'stopping') return;
    const refresh: Promise<void> = menu.load(false).finally(() => eventRefreshes.delete(refresh));
    eventRefreshes.add(refresh);
  });
  menu.connected = menu.refresh();
  return menu;
}

async function startOfflineTray() {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  setCloud(CLOUD_OFFLINE);
  const { socketPath } = await startHostAtLogin();
  const menu = await connectMenu(socketPath);
  await menu.connected;
  await vi.waitFor(() => expect(menu.cloud).toBe(OFFLINE), { timeout: 5_000 });
  return { socketPath, menu, initial: apiToken.asked };
}

test('the tray recovers from offline without a synced folder or reopening the menu', async () => {
  const { socketPath, menu, initial } = await startOfflineTray();
  setCloud({ fail: null, projects: ONE_BRAIN });
  await vi.advanceTimersByTimeAsync(DISCOVERY_RELIST_MS);
  await vi.waitFor(() => expect(menu.cloud).toBe(ONE_LISTED), { timeout: 5_000 });

  await vi.advanceTimersByTimeAsync(DISCOVERY_RELIST_MS / 2);
  const app = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  await app.request('app-polling', { state: 'active' });
  await app.request('app-polling', { state: 'paused' });
  await vi.advanceTimersByTimeAsync(DISCOVERY_RELIST_MS * 2);
  expect(apiToken.asked).toBe(initial + 1);
}, 40_000);

test('folder sync coming back online refreshes the offline tray before the next tick', async () => {
  const createWatch = vi.spyOn(bindings, 'createCloudReachabilityWatch');
  onTestFinished(() => createWatch.mockRestore());
  const { menu, initial } = await startOfflineTray();
  menuPushes.timesSooner = 1;
  const watch = createWatch.mock.results[0];
  assert(watch.type === 'return');
  const brain = 'https://cloud.example/brains/p-1';
  watch.value.observe(brain, { kind: 'reachability', reachable: false, detail: null });
  setCloud({ fail: null, projects: ONE_BRAIN });
  watch.value.observe(brain, { kind: 'reachability', reachable: true, detail: null });
  await vi.waitFor(() => expect(menu.cloud).toBe(ONE_LISTED), { timeout: 5_000 });
  expect(apiToken.asked).toBe(initial + 1);
}, 40_000);

test.each([
  { outcome: 'offline', cloud: CLOUD_OFFLINE, view: OFFLINE, retries: 1 },
  { outcome: 'busy', cloud: CLOUD_BUSY, view: RETRYING, retries: 1 },
  { outcome: 'forbidden', cloud: CLOUD_FORBIDDEN, view: RETRYING, retries: 0 },
])(
  'returning retries a paused tray check only for temporary failures ($outcome)',
  async ({ cloud, view, retries }) => {
    const { socketPath, menu, initial } = await startOfflineTray();
    menuPushes.timesSooner = 1;
    setCloud(cloud);
    await vi.advanceTimersByTimeAsync(DISCOVERY_RELIST_MS);
    await menu.quiet();
    await vi.waitFor(() => expect(menu.cloud).toBe(view), { timeout: 5_000 });
    expect(apiToken.asked).toBe(initial + 1);

    setCloud({ fail: null, projects: ONE_BRAIN });
    holdCloudAnswers();
    const app = await connectControlSocket(socketPath, {
      unprovenForTest: true,
      client: 'app',
      version: 'test',
    });
    clients.push(app);
    await app.request('app-polling', { state: 'active' });
    await app.request('app-polling', { state: 'active' });
    releaseCloud();
    const expected = retries ? ONE_LISTED : view;
    await vi.waitFor(() => expect(menu.cloud).toBe(expected), { timeout: 5_000 });
    expect(apiToken.asked).toBe(initial + 1 + retries);
  },
  40_000,
);

test('a detached menu bar skips healthy discovery and a desktop without idle reports retains its cadence', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  setCloud({ fail: null, projects: ONE_BRAIN });
  const { socketPath } = await startHostAtLogin();
  const tray = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'tray',
    version: 'test',
  });
  clients.push(tray);
  await vi.waitFor(async () => expect(await cloudState(tray)).toBe(ONE_LISTED), { timeout: 5_000 });
  const initial = apiToken.asked;
  await vi.advanceTimersByTimeAsync(DISCOVERY_RELIST_MS * 2);
  expect(apiToken.asked).toBe(initial);
  await expect(tray.request('app-polling', { state: 'paused' })).rejects.toMatchObject({
    code: 'unsupported',
  });

  const app = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'older',
  });
  clients.push(app);
  await expect(app.request('app-polling', { state: 'invalid' })).rejects.toMatchObject({
    code: 'bad-request',
  });
  await vi.advanceTimersByTimeAsync(DISCOVERY_RELIST_MS);
  await vi.waitFor(() => expect(apiToken.asked).toBe(initial + 1), { timeout: 5_000 });
}, 40_000);

test('one active desktop keeps discovery running until it disconnects', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  setCloud({ fail: null, projects: ONE_BRAIN });
  const { socketPath, hostCloud } = await startHostAtLogin();
  const active = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'test',
  });
  const paused = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'test',
  });
  clients.push(active, paused);
  await vi.waitFor(async () => expect(await hostCloud()).toBe(ONE_LISTED), { timeout: 5_000 });
  const initial = apiToken.asked;
  await active.request('app-polling', { state: 'active' });
  await paused.request('app-polling', { state: 'paused' });
  await vi.advanceTimersByTimeAsync(DISCOVERY_RELIST_MS);
  await vi.waitFor(() => expect(apiToken.asked).toBe(initial + 1), { timeout: 5_000 });

  active.close();
  await vi.waitFor(() => expect(account.connectionClosed).toHaveBeenCalled(), { timeout: 5_000 });
  await vi.advanceTimersByTimeAsync(DISCOVERY_RELIST_MS);
  expect(apiToken.asked).toBe(initial + 1);
  await paused.request('app-polling', { state: 'active' });
  await vi.waitFor(() => expect(apiToken.asked).toBe(initial + 2), { timeout: 5_000 });
}, 40_000);

test('desktop idle pauses automatic discovery, but a menu request still lists brains and return catches up once', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  setCloud({ fail: null, projects: ONE_BRAIN });
  const { socketPath, hostCloud } = await startHostAtLogin();
  const app = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  await vi.waitFor(async () => expect(await hostCloud()).toBe(ONE_LISTED), { timeout: 5_000 });
  const initial = apiToken.asked;

  await app.request('app-polling', { state: 'paused' });
  await vi.advanceTimersByTimeAsync(DISCOVERY_RELIST_MS * 2);
  expect(apiToken.asked).toBe(initial);
  setCloud({ fail: null, projects: TWO_BRAINS });
  await vi.waitFor(async () => expect(await hostCloud()).toBe(TWO_LISTED), { timeout: 5_000 });
  expect(apiToken.asked).toBe(initial + 1);

  await vi.advanceTimersByTimeAsync(1.5 * DISCOVERY_RELIST_MS);
  expect(apiToken.asked).toBe(initial + 1);
  await app.request('app-polling', { state: 'active' });
  await vi.waitFor(() => expect(apiToken.asked).toBe(initial + 2), { timeout: 5_000 });
  await vi.advanceTimersByTimeAsync(0.75 * DISCOVERY_RELIST_MS);
  expect(apiToken.asked).toBe(initial + 2);
  await vi.advanceTimersByTimeAsync(0.25 * DISCOVERY_RELIST_MS);
  await vi.waitFor(() => expect(apiToken.asked).toBe(initial + 3), { timeout: 5_000 });
}, 40_000);

test('a Cloud list that failed at login is tried again within a minute, not five', async () => {
  writeFederatedMcpPointer(hostHome.home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://cloud.example/auth',
    keyringService: 'test',
  });
  host = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
  const client = await connectControlSocket(host.paths.controlSocketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'test',
  });
  const cloud = async () => cloudState(client);

  await vi.waitFor(async () => expect(await cloud()).toBe(RETRYING));

  apiToken.fail = 'cloud-unreachable';
  vi.setSystemTime(Date.now() + 61_000);
  await vi.waitFor(async () => expect(await cloud()).toBe(OFFLINE), { timeout: 3_000 });
  client.close();
}, 40_000);

test.each([
  {
    change: 'a failed list recovers with a project',
    before: { fail: 'discovery-failed', projects: [] },
    beforeCloud: RETRYING,
    after: { fail: null, projects: ONE_BRAIN },
    laterMs: 3 * 60_000,
    afterCloud: ONE_LISTED,
    logged: 'cloud project list changed: unavailable -> online, 1 project(s)',
  },
  {
    change: 'a failed list finds Cloud offline',
    before: { fail: 'discovery-failed', projects: [] },
    beforeCloud: RETRYING,
    after: CLOUD_OFFLINE,
    laterMs: 61_000,
    afterCloud: OFFLINE,
    logged: 'cloud project list changed: unavailable -> offline, 0 project(s)',
  },
  {
    change: 'a listed account gains a project',
    before: { fail: null, projects: ONE_BRAIN },
    beforeCloud: ONE_LISTED,
    after: { fail: null, projects: TWO_BRAINS },
    laterMs: 5 * 60_000 + 1_000,
    afterCloud: TWO_LISTED,
    logged: 'cloud project list changed: online -> online, 2 project(s)',
  },
])(
  'an open menu shows the Cloud list it started once that list settles ($change)',
  async ({ before, beforeCloud, after, laterMs, afterCloud, logged }) => {
    setCloud(before);
    const { socketPath, hostCloud } = await startHostAtLogin();
    const menu = await connectMenu(socketPath);
    await vi.waitFor(async () => expect(await hostCloud()).toBe(beforeCloud), {
      timeout: 5_000,
    });
    await menu.connected;
    await menu.quiet();

    setCloud(after);
    const asked = holdCloudAnswers();
    vi.setSystemTime(Date.now() + laterMs);
    void menu.refresh();
    await vi.waitFor(() => expect(apiToken.asked).toBeGreaterThan(asked), { timeout: 5_000 });
    await menu.quiet();
    releaseCloud();

    await vi.waitFor(async () => expect(await hostCloud()).toBe(afterCloud), {
      timeout: 5_000,
    });
    await vi.waitFor(() => expect(menu.cloud).toBe(afterCloud), { timeout: 5_000 });
    if (typeof host !== 'object') throw new Error('the host did not start');
    const { logPath } = host.paths;
    await vi.waitFor(() => expect(readFileSync(logPath, 'utf8')).toContain(logged), {
      timeout: 5_000,
    });
    expect(readFileSync(logPath, 'utf8')).not.toMatch(/handbook|runbooks|p-1|p-2/);
  },
  40_000,
);

test.each([
  {
    outcome: 'finds a project',
    cloud: { fail: null, projects: ONE_BRAIN },
    settledCloud: ONE_LISTED,
  },
  {
    outcome: 'cannot be read',
    cloud: { fail: 'discovery-failed', projects: [] },
    settledCloud: RETRYING,
  },
])(
  'a menu shows the first Cloud list its first open started once that list settles (the list $outcome)',
  async ({ cloud, settledCloud }) => {
    setCloud(cloud);
    const { socketPath, hostCloud } = await startHostAtLogin();
    const asked = holdCloudAnswers();
    const menu = await connectMenu(socketPath);
    await vi.waitFor(() => expect(apiToken.asked).toBeGreaterThan(asked), { timeout: 5_000 });
    await menu.quiet();
    releaseCloud();

    await vi.waitFor(async () => expect(await hostCloud()).toBe(settledCloud), {
      timeout: 5_000,
    });
    await vi.waitFor(() => expect(menu.cloud).toBe(settledCloud), { timeout: 5_000 });
  },
  40_000,
);

test.each([
  {
    failure: 'the account broker is briefly down',
    cloud: { fail: 'discovery-failed', projects: [] },
    retriedAfter30s: true,
  },
  {
    failure: 'Cloud needs a newer app',
    cloud: { fail: 'cloud-incompatible', projects: [] },
    retriedAfter30s: false,
  },
  {
    failure: 'Cloud sent a project list this version cannot read',
    cloud: { fail: null, projects: 'not a project list' },
    retriedAfter30s: false,
  },
  {
    failure: 'Cloud answers that retrying will help',
    cloud: CLOUD_BUSY,
    retriedAfter30s: true,
  },
  {
    failure: 'Cloud answers that retrying will not help',
    cloud: CLOUD_FORBIDDEN,
    retriedAfter30s: false,
  },
])(
  'a menu view lists Cloud again 30 s after a failure only when retrying can help ($failure)',
  async ({ cloud, retriedAfter30s }) => {
    setCloud(cloud);
    const { hostCloud } = await startHostAtLogin();
    await vi.waitFor(async () => expect(await hostCloud()).toBe(RETRYING), { timeout: 5_000 });
    const failedAt = Date.now();
    const askedAtFailure = apiToken.asked;
    expect(askedAtFailure).toBeGreaterThan(0);

    vi.setSystemTime(failedAt + 31_000);
    expect(await hostCloud()).toBe(RETRYING);
    expect(apiToken.asked > askedAtFailure).toBe(retriedAfter30s);

    const askedBeforeFiveMinutes = apiToken.asked;
    vi.setSystemTime(failedAt + 5 * 60_000 + 31_000);
    expect(await hostCloud()).toBe(RETRYING);
    expect(apiToken.asked).toBeGreaterThan(askedBeforeFiveMinutes);
  },
  40_000,
);

test('the menu follows the account the app reads: signing in with no account event shows Cloud brains on the first open after the 30 s recheck, not five minutes later', async () => {
  setCloud({ fail: null, projects: ONE_BRAIN });
  account.status = 'signed-out';
  host = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
  const menu = await connectMenu(host.paths.controlSocketPath);
  await menu.connected;
  await vi.waitFor(
    async () => {
      await menu.refresh();
      expect(menu.cloud).toMatch(/^signed-out · 0 · /);
    },
    { timeout: 5_000 },
  );
  await menu.quiet();

  writeFederatedMcpPointer(hostHome.home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://cloud.example/auth',
    keyringService: 'test',
  });
  account.status = 'signed-in';
  vi.setSystemTime(Date.now() + 31_000);
  await vi.waitFor(
    async () => {
      await menu.refresh();
      expect(menu.cloud).toBe(ONE_LISTED);
    },
    { timeout: 5_000 },
  );
}, 40_000);

test('a menu view carries no menu layout even when asked for one, and the menu bar’s own reply carries only the rows it reads, so an account the uncapped brains submenu admits fits in one reply either way', async () => {
  setCloud({
    fail: null,
    projects: Array.from({ length: 600 }, (_, index) => ({
      id: `p-${index}`,
      name: `handbook-and-runbooks-${index}`,
      qualifiedName: `acme/handbook-and-runbooks-${index}`,
    })),
  });
  const { socketPath } = await startHostAtLogin();
  const cli = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'cli',
    version: 'test',
  });
  clients.push(cli);
  await vi.waitFor(
    async () => {
      const view = menuViewSchema.parse(await cli.request('menu-view', { menuOpen: true }));
      expect(view.cloud).toHaveLength(600);
    },
    { timeout: 5_000 },
  );
  expect(await cli.request('menu-view', { menuOpen: true })).not.toHaveProperty('layout');
  const flagged = await cli.request('menu-view', { layout: true });
  expect(flagged).not.toHaveProperty('layout');
  expect(menuViewSchema.parse(flagged).cloud).toHaveLength(600);
  const menuBar = (await cli.request('menu-bar', {})) as MenuBarReply;
  expect(menuBar.cloud).toHaveLength(600);
  expect(Object.keys(menuBar.cloud[0] ?? {}).sort()).toEqual(['id', 'name', 'tone']);
  expect(menuBar.layout.submenus.projects.length).toBeGreaterThan(600);
}, 40_000);

test('a first sign-in on a host no menu has opened lists Cloud, so a tray that never opens a menu shows the Cloud brains', async () => {
  setCloud({ fail: null, projects: ONE_BRAIN });
  account.status = 'signed-out';
  host = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
  const tray = await connectControlSocket(host.paths.controlSocketPath, {
    unprovenForTest: true,
    client: 'tray',
    version: 'test',
  });
  clients.push(tray);
  expect(await cloudState(tray, false)).toMatch(/^signed-out · 0 · /);
  const asked = apiToken.asked;

  writeFederatedMcpPointer(hostHome.home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://cloud.example/auth',
    keyringService: 'test',
  });
  account.status = 'signed-in';
  for (const listener of account.listeners) listener('https://cloud.example', true);

  await vi.waitFor(() => expect(apiToken.asked).toBeGreaterThan(asked), { timeout: 5_000 });
  await vi.waitFor(async () => expect(await cloudState(tray, false)).toBe(ONE_LISTED), {
    timeout: 5_000,
  });
}, 40_000);

test('the menu bar’s own request lists Cloud only when it says a menu just opened', async () => {
  setCloud({ fail: null, projects: ONE_BRAIN });
  const { socketPath } = await startHostAtLogin();
  const menuBar = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'tray',
    version: 'test',
  });
  clients.push(menuBar);
  const before = apiToken.asked;
  expect(((await menuBar.request('menu-bar', {})) as MenuBarReply).cloud).toEqual([]);
  expect(apiToken.asked).toBe(before);

  await menuBar.request('menu-bar', { menuOpen: true });
  await vi.waitFor(() => expect(apiToken.asked).toBeGreaterThan(before), { timeout: 5_000 });
  await vi.waitFor(
    async () =>
      expect(((await menuBar.request('menu-bar', {})) as MenuBarReply).cloud).toHaveLength(1),
    { timeout: 5_000 },
  );
}, 40_000);

test('a menu bar reply over the frame limit is logged once while it stays too large, and again once it fits', async () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `p-${index}`,
      name: `handbook-and-runbooks-${index}`,
      qualifiedName: `acme/handbook-and-runbooks-${index}`,
    }));
  setCloud({ fail: null, projects: many(1_500) });
  const { socketPath } = await startHostAtLogin();
  const menuBar = await connectControlSocket(socketPath, {
    unprovenForTest: true,
    client: 'tray',
    version: 'test',
  });
  clients.push(menuBar);
  if (typeof host !== 'object') throw new Error('the host did not start');
  const { logPath } = host.paths;
  await vi.waitFor(
    async () => {
      await menuBar.request('menu-bar', { menuOpen: true }).catch(() => undefined);
      expect(readFileSync(logPath, 'utf8')).toContain('control reply to menu-bar is');
    },
    { timeout: 5_000 },
  );
  for (let request = 0; request < 3; request++)
    await expect(menuBar.request('menu-bar', {})).rejects.toMatchObject({
      message: 'Reply too large.',
    });
  const tooLarge = () =>
    readFileSync(logPath, 'utf8').split('control reply to menu-bar is').length - 1;
  expect(tooLarge()).toBe(1);

  setCloud({ fail: null, projects: ONE_BRAIN });
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
  await vi.waitFor(
    async () => {
      await menuBar.request('menu-bar', { menuOpen: true }).catch(() => undefined);
      expect(readFileSync(logPath, 'utf8')).toContain('control reply to menu-bar fits again');
    },
    { timeout: 5_000 },
  );
  expect(tooLarge()).toBe(1);
}, 40_000);
