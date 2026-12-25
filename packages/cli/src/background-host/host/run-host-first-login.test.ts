import { ChildProcess } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { DESKTOP_PRODUCTS, OK_CHANNEL_ENV } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  connectControlSocket,
  LOCAL_ENDPOINT_REQUEST,
  LOCAL_HOST_SANDBOX_MARKER,
  OK_TEST_STATE_ROOT_ENV,
  readGatewayDiscovery,
  readStartAtLoginChoice,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { discoverLocalBrains, openLocalBrain } from '@inkeep/openknowledge-local-brain';
import {
  acquireServerLock,
  publishRetireSecret,
  releaseServerLock,
} from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { bindingRoot } from '../../../../local-brain/src/packaged-discovery.test-helper.ts';
import { resolveInstalledNativeBinding } from '../../../../sqlite-storage/src/db/installed-native-binding.test-helper.ts';
import { BUILT_HELPER } from '../../brain-checks/brain-checks.test-helper.ts';
import { recordsHelper } from '../../brain-checks/held-records.test-helper.ts';
import { runBrainCli } from '../../brain-cli.ts';
import * as endpoint from '../endpoint/local-endpoint.ts';
import { createHostHome } from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';
import { GATEWAY_LAUNCH_WAIT_MS } from './gateway-client.ts';
import { launchBackgroundHost } from './launch.ts';
import { runBackgroundHost } from './run-host.ts';
import { TEST_LOGIN_ITEM_TOOL_ENV } from './start-at-login.ts';
import * as retries from './start-retries.ts';

const mac = vi.hoisted(() => ({ darwinRelease: '23.0.0' }));

vi.mock(import('@inkeep/openknowledge-core/constants/product'), async (load) => {
  const product = await load();
  return {
    ...product,
    startAtLoginNeedsNewerMacOS: () =>
      product.startAtLoginNeedsNewerMacOS('darwin', mac.darwinRelease),
  };
});

vi.mock(import('./launch.ts'), async (load) => ({
  ...(await load()),
  launchBackgroundHost: vi.fn(),
}));

vi.mock(import('../auth/host-auth.ts'), async (load) => {
  const auth = await load();
  return {
    ...auth,
    startHostCloudAuth: (options) =>
      auth.startHostCloudAuth({
        ...options,
        store: {
          backend: async () => 'memory',
          list: async () => [],
          read: async () => null,
          write: async () => 'memory',
          clear: async () => undefined,
        },
      }),
  };
});

async function appEntry(home: string) {
  const resources = join(home, 'Contents', 'Resources');
  const dist = join(resources, 'cli', 'dist');
  await bindingRoot(dist, readFileSync(resolveInstalledNativeBinding()));
  writeFileSync(join(resources, 'app.asar'), '');
  return join(dist, 'cli.mjs');
}

test.for(['prompt', 'delayed'])(
  'the first Start at login command applies background on an empty app install with %s discovery',
  async (schedule, { onTestFinished }) => {
    const { home, remove } = createHostHome();
    onTestFinished(remove);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv(OK_CHANNEL_ENV, 'beta');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.beta, home);
    mkdirSync(paths.stateRoot, { mode: 0o700 });
    writeFileSync(thisComputersSettingsFile(paths).path, 'background:\n  showIcon: true\n');
    writeFileSync(join(home, LOCAL_HOST_SANDBOX_MARKER), '');
    const cliEntry = await appEntry(home);
    const tool = join(home, 'login-item.mjs');
    const registered = join(home, 'registered');
    writeFileSync(
      tool,
      `
import { existsSync, writeFileSync } from 'node:fs';
const path = ${JSON.stringify(registered)};
if (process.argv[2] === 'register') writeFileSync(path, '');
process.stdout.write(JSON.stringify({ system: existsSync(path) ? 'registered' : 'not_registered' }));
`,
    );
    const env = {
      HOME: home,
      USERPROFILE: home,
      SystemRoot: process.env.SystemRoot,
      [OK_CHANNEL_ENV]: 'beta',
      [OK_TEST_STATE_ROOT_ENV]: join(home, 'test-state'),
      [TEST_LOGIN_ITEM_TOOL_ENV]: tool,
      NODE_OPTIONS: '--conditions=development',
    };

    const now = Date.now;
    let elapsed = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
    onTestFinished(() => clock.mockRestore());
    const launches = tracingChannel('child_process.spawn').end;
    const helpers = new Set<ChildProcess>();
    const held = new Map<ChildProcess, unknown>();
    let finished = false;
    const observe = (event: unknown) => {
      if (!event || typeof event !== 'object' || !('process' in event)) return;
      const child = event.process;
      if (!(child instanceof ChildProcess) || !child.spawnargs.includes(recordsHelper)) return;
      helpers.add(child);
      child.on('message', (message) => {
        if (typeof message !== 'object' || message === null || !('held' in message)) return;
        if (finished || schedule === 'prompt') {
          child.send('release');
          return;
        }
        held.set(child, message.held);
        elapsed = GATEWAY_LAUNCH_WAIT_MS;
      });
    };
    launches.subscribe(observe);
    onTestFinished(() => {
      launches.unsubscribe(observe);
    });

    let starting: Promise<Awaited<ReturnType<typeof runBackgroundHost>> | undefined> | undefined;
    let launchError: Error | undefined;
    let launchErrorThrown = false;
    const launcher = vi.mocked(launchBackgroundHost);
    onTestFinished(() => {
      launcher.mockReset();
    });
    launcher.mockImplementation(({ trigger }) => {
      starting = runBackgroundHost({
        kind: 'app',
        trigger,
        channel: 'beta',
        cliEntry,
        home,
        env,
        port: 0,
        brainCheckHelper: { entry: recordsHelper, args: [] },
        ...(schedule === 'delayed' ? { brainCheckBound: async () => undefined } : {}),
      }).catch((error: unknown) => {
        launchError = error instanceof Error ? error : new Error(String(error));
        return undefined;
      });
      return { failure: () => launchError?.message, logWriteError: () => undefined };
    });
    onTestFinished(async () => {
      finished = true;
      for (const child of held.keys()) if (child.connected) child.send('release');
      const host = await starting;
      if (launchError && !launchErrorThrown) throw launchError;
      if (typeof host === 'object') await host.stop('stop');
    });

    expect(readGatewayDiscovery(paths)).toBeNull();
    expect(readStartAtLoginChoice(paths)).toBe('off');
    let out = '';
    const code = await runBrainCli(['start-at-login', 'background', '--format', 'json'], {
      home,
      cwd: home,
      env,
      installKind: 'app',
      startAtLoginPlatform: 'darwin',
      io: {
        out: (text) => {
          out += text;
        },
        err: (text) => {
          throw new Error(text);
        },
      },
    });
    if (launchError) {
      launchErrorThrown = true;
      throw launchError;
    }
    expect(starting).toBeDefined();
    if (schedule === 'delayed' && helpers.size > 0) {
      expect([...held.values()]).toContainEqual({ records: [] });
    }
    const { pid, port, host } = JSON.parse(readFileSync(paths.discoveryPath, 'utf8'));
    expect({ pid, host }).toEqual({ pid: process.pid, host: 'app' });
    expect(
      {
        code,
        reply: JSON.parse(out),
        saved: readStartAtLoginChoice(paths),
        registered: existsSync(registered),
      },
      `app host port ${port}, held replies ${held.size}`,
    ).toEqual({
      code: 0,
      reply: { chosen: 'background', system: 'registered' },
      saved: 'background',
      registered: true,
    });
  },
);

function cloudHome() {
  const { home, paths, remove } = createHostHome();
  onTestFinished(remove);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv(OK_CHANNEL_ENV, 'cloud');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  return { home, stateRoot: paths.stateRoot, settings: thisComputersSettingsFile(paths).path };
}

async function importUnnamed(home: string, stateRoot: string) {
  const folder = join(home, 'field');
  mkdirSync(join(folder, '.openknowledge'), { recursive: true });
  writeFileSync(join(folder, '.openknowledge', 'config.yml'), '');
  writeFileSync(join(folder, 'note.md'), '# Notes\n');
  const brain = await openLocalBrain({
    projectDir: folder,
    folder,
    initialName: 'Field notebook',
    stateRoot,
  });
  brain.close();
  expect(discoverLocalBrains({ stateRoot })).toContainEqual(
    expect.objectContaining({ projectId: brain.projectId, reason: 'not-yet-named' }),
  );
  return brain.projectId;
}

async function startPackagedApp(home: string, env: NodeJS.ProcessEnv = {}) {
  const host = await runBackgroundHost({
    kind: 'app',
    trigger: 'cli',
    channel: 'cloud',
    home,
    cliEntry: await appEntry(home),
    env: {
      HOME: home,
      USERPROFILE: home,
      SystemRoot: process.env.SystemRoot,
      [OK_CHANNEL_ENV]: 'cloud',
      NODE_OPTIONS: '--conditions=development',
      ...env,
    },
    port: 0,
    brainCheckHelper: BUILT_HELPER,
    brainCheckBound: () => new Promise(() => {}),
  });
  if (typeof host === 'string') throw new Error(`Expected a fresh app host, got ${host}`);
  return host;
}

async function connectTray(host: Awaited<ReturnType<typeof startPackagedApp>>) {
  const tray = await connectControlSocket(host.paths.controlSocketPath, {
    unprovenForTest: true,
    client: 'tray',
    version: 'test',
  });
  onTestFinished(() => tray.close());
  return tray;
}

test.each([
  { macOS: 13, darwinRelease: '22.6.0', offered: false },
  { macOS: 14, darwinRelease: '23.0.0', offered: true },
])(
  'on macOS $macOS the background process offers Start at login: $offered',
  async ({ darwinRelease, offered }) => {
    const previous = mac.darwinRelease;
    mac.darwinRelease = darwinRelease;
    onTestFinished(() => {
      mac.darwinRelease = previous;
    });
    const { home } = cloudHome();
    writeFileSync(join(home, LOCAL_HOST_SANDBOX_MARKER), '');
    const tool = join(home, 'login-item.mjs');
    writeFileSync(
      tool,
      `process.stdout.write(${JSON.stringify(JSON.stringify({ system: 'not_registered' }))});`,
    );
    const host = await startPackagedApp(home, {
      [OK_TEST_STATE_ROOT_ENV]: join(home, 'test-state'),
      [TEST_LOGIN_ITEM_TOOL_ENV]: tool,
    });
    onTestFinished(() => host.stop('stop'));
    const app = await connectControlSocket(host.paths.controlSocketPath, {
      unprovenForTest: true,
      client: 'app',
      version: 'test',
    });
    onTestFinished(() => app.close());
    expect(await app.request(LOCAL_ENDPOINT_REQUEST, {})).toMatchObject({
      offersStartAtLogin: offered,
    });
  },
);

test('a packaged app with an unnamed import names it before it starts serving', async () => {
  const { home, stateRoot } = cloudHome();
  const id = await importUnnamed(home, stateRoot);
  const laterNaming = vi
    .spyOn(retries, 'createStartRetries')
    .mockReturnValueOnce({ add() {}, begin() {}, close: async () => {} });
  onTestFinished(() => laterNaming.mockRestore());

  const host = await startPackagedApp(home);
  onTestFinished(() => host.stop('stop'));
  const tray = await connectTray(host);
  expect(await tray.request('menu-view', { menuOpen: false })).toMatchObject({
    local: [{ id, name: 'Field notebook' }],
  });
});

test('brains that appear while an empty packaged app starts are listed, named and sent the recording choice', async () => {
  const { home, stateRoot, settings } = cloudHome();
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  writeFileSync(settings, 'diagnostics:\n  record: false\n');
  const sent: unknown[] = [];
  const server = createServer(async (request, response) => {
    const body = await json(request);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    sent.push({ url: request.url, body });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });
  const { port } = server.address() as AddressInfo;

  const { startLocalEndpoint } = endpoint;
  let unnamed: string | undefined;
  let named: string | undefined;
  const arrival = vi
    .spyOn(endpoint, 'startLocalEndpoint')
    .mockImplementationOnce(async (options) => {
      expect(await options.listBrains({ continuation: true })).toEqual([]);
      unnamed = await importUnnamed(home, stateRoot);
      const brain = await createLocalFolderBrain('notes', { stateRoot, channel: 'cloud', home });
      const { lockDir } = brain;
      if (!lockDir) throw new Error('The brain has no lock directory');
      acquireServerLock(lockDir, {
        port,
        url: `http://127.0.0.1:${port}`,
        worktreeRoot: brain.contentRoot,
      });
      onTestFinished(() => releaseServerLock(lockDir));
      await publishRetireSecret(lockDir);
      named = brain.projectId;
      return startLocalEndpoint(options);
    });
  onTestFinished(() => arrival.mockRestore());

  const host = await startPackagedApp(home);
  onTestFinished(() => host.stop('stop'));
  await expect
    .poll(() => sent, { timeout: 10_000 })
    .toContainEqual({ url: '/v1/local/server/diagnostics', body: { record: false } });
  const tray = await connectTray(host);
  await expect
    .poll(() => tray.request('menu-view', { menuOpen: false }), { timeout: 10_000 })
    .toMatchObject({
      local: expect.arrayContaining([
        expect.objectContaining({ id: unnamed, name: 'Field notebook' }),
        expect.objectContaining({ id: named }),
      ]),
    });
});
