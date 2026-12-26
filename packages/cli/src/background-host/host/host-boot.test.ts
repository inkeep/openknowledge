import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_ME_SETTINGS_THEMES_PATH } from '@inkeep/openknowledge-core/local-api';
import {
  connectControlSocket,
  ensurePrivateRunDir,
  LOCAL_ENDPOINT_REQUEST,
  LocalEndpointReplySchema,
  QUIT_REQUEST,
  readClientInfo,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { openPageSession } from '../endpoint/page-stand-in.test-helper.ts';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';

let hostHome: HostHome;
let hosts: HostProcess[];

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
});

afterEach(async () => {
  try {
    await stopHostAndServers(hostHome.paths);
  } finally {
    for (const host of hosts) {
      host.sigkill();
      await host.exited;
    }
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

function start(
  args: readonly string[] = [],
  env: Record<string, string> = {},
  port = 0,
  launch: { readonly stderr?: number } = {},
) {
  const host = startHostProcess(
    { ...hostHome, env: { ...hostHome.env, ...env } },
    ['--port', String(port), ...args],
    launch,
  );
  hosts.push(host);
  return host;
}

function startThatWarnsOnEachThemesRead(launch: { readonly stderr?: number } = {}) {
  const themes = join(hostHome.paths.stateRoot, 'themes');
  writeFileSync(themes, 'a file where the themes folder belongs');
  const host = start(
    ['--host-kind', 'app', '--trigger', 'app'],
    {
      OK_DESKTOP_E2E_SMOKE: '1',
      OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
      OK_CONSOLE_LEVEL: 'silent',
      LOG_LEVEL: '',
    },
    0,
    launch,
  );
  return { host, themes };
}

async function openAppPage(host: HostProcess) {
  const { control } = await host.confirmed();
  const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
    unprovenForTest: true,
  });
  const page = await openPageSession(
    LocalEndpointReplySchema.parse(await app.request(LOCAL_ENDPOINT_REQUEST, {})),
  );
  onTestFinished(() => {
    page.drop();
    app.close();
    control.close();
  });
  return { control, readThemes: () => page.request({ path: LOCAL_ME_SETTINGS_THEMES_PATH }) };
}

test.skipIf(process.platform === 'win32')(
  'the ready menu reports the bound port when an explicit port is requested, and client info survives its stop',
  async () => {
    const requestedPort = await freePort();
    const host = start([], {}, requestedPort);
    const { control, discovery } = await host.confirmed();
    expect(discovery.pid).toBe(host.child.pid);
    const info = readClientInfo(hostHome.paths);
    expect(info).toEqual({
      localMcpUrl: `${discovery.url}/mcp`,
      cloudMcpUrl: expect.stringMatching(/^https?:\/\/[^/]+\/mcp$/),
      cloudOrigin: expect.stringMatching(/^https?:\/\/[^/]+$/),
    });
    expect(info?.cloudMcpUrl).toBe(`${info?.cloudOrigin}/mcp`);
    const view = (await control.request('menu-view')) as Record<string, unknown>;
    expect(view.mcp).toEqual({
      state: 'ready',
      localUrl: `${discovery.url}/mcp`,
      port: Number(new URL(discovery.url).port),
      agents: 0,
    });
    expect(view.cloudMcpUrl).toBe(info?.cloudMcpUrl);
    expect(view.summary).toMatch(/^MCP server ready · /);
    await control.request('stop');
    control.close();
    expect(await host.exited).toBe(0);
    expect(readClientInfo(hostHome.paths)).toEqual(info);
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a start that fails after taking the gateway exits non-zero, which its starter reads as a failed start',
  async () => {
    const failed = startHostProcess(hostHome, ['--port', '-1']);
    hosts.push(failed);
    expect(await failed.exited).not.toBe(0);
    expect(readFileSync(hostHome.paths.logPath, 'utf8')).toContain('options.port');
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a start that fails before its fatal-error handlers are installed still exits non-zero',
  async () => {
    ensurePrivateRunDir(hostHome.paths);
    mkdirSync(hostHome.paths.tokenPath);
    const failed = start();
    expect(await failed.exited).not.toBe(0);
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a launch request belongs to the start that takes the gateway: a colliding start leaves it, and a Quit discards it',
  async () => {
    const running = start();
    const { control } = await running.confirmed();
    writeLaunchRequest(hostHome.paths, { trigger: 'user', by: 'tray' });
    const colliding = start(['--trigger', 'login']);
    expect(await colliding.exited).toBe(0);
    expect(existsSync(hostHome.paths.launchRequestPath)).toBe(true);
    expect(await control.request(QUIT_REQUEST, { by: 'tray' })).toEqual({ outcome: 'quitting' });
    control.close();
    expect(await running.exited).toBe(0);
    expect(existsSync(hostHome.paths.launchRequestPath)).toBe(false);
  },
  90_000,
);

test.skipIf(process.platform === 'win32')(
  'a malformed launch request is logged, and the start falls back to its own trigger',
  async () => {
    ensurePrivateRunDir(hostHome.paths);
    writeFileSync(hostHome.paths.launchRequestPath, '{"trigger":"reboot"}', { mode: 0o600 });
    const host = start(['--trigger', 'login']);
    const { control } = await host.confirmed();
    expect(await control.request('status')).toMatchObject({ trigger: 'login' });
    control.close();
    expect(readFileSync(hostHome.paths.logPath, 'utf8')).toContain(
      `the launch request at ${hostHome.paths.launchRequestPath} could not be read`,
    );
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  "server code's warnings reach the process's error output as JSON lines, whatever level its starter gave its own terminal",
  async () => {
    const { host, themes } = startThatWarnsOnEachThemesRead();
    let errorOutput = '';
    host.child.stderr?.on('data', (chunk) => {
      errorOutput += String(chunk);
    });
    const outputEnded = once(host.child, 'close');
    const { control, readThemes } = await openAppPage(host);

    await readThemes();
    await control.request('stop');
    await outputEnded;

    const lines = errorOutput
      .split('\n')
      .filter((line) => line.includes('"saved-themes"'))
      .map((line) => JSON.parse(line));
    expect(lines).toEqual([
      {
        level: 40,
        time: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
        pid: host.child.pid,
        name: 'saved-themes',
        root: themes,
        reason: expect.any(String),
        msg: `failed to read saved-theme store at ${themes} — treating as empty`,
      },
    ]);
  },
  60_000,
);

test.skipIf(!existsSync('/dev/full'))(
  'a process whose error output is on a full disk still answers after such a warning, and stops when asked',
  async () => {
    const stderr = openSync('/dev/full', 'w');
    onTestFinished(() => closeSync(stderr));
    const { host } = startThatWarnsOnEachThemesRead({ stderr });
    const { control, readThemes } = await openAppPage(host);

    await readThemes();
    await readThemes();
    expect(await control.request('status')).toMatchObject({ trigger: 'app' });
    await control.request('stop');
    expect(await host.exited).toBe(0);
  },
  60_000,
);
