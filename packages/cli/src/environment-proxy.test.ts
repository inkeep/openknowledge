import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http, { createServer, get, type Server } from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { testHomeEnvironment } from '../../../test-support/test-home-environment.test-helper.ts';
import { createCliBundleLayout } from '../tests/support/cli-bundle-layout.test-helper.ts';
import { followEnvironmentProxy, type GlobalProxySetter } from './environment-proxy.ts';

const CLOUD_HOST = 'cloud.localhost';
let install: string;
let packagedEntry: string;
let server: Server;
let proxy: Server;
let restoreShellProxy: () => void;

const portOf = (listener: Server) => (listener.address() as AddressInfo).port;
const originOf = (listener: Server) => `http://127.0.0.1:${portOf(listener)}`;
const cloud = () => `http://${CLOUD_HOST}:${portOf(server)}`;
const cloudAtServer: LookupFunction = (_host, { all }, found) =>
  all ? found(null, [{ address: '127.0.0.1', family: 4 }]) : found(null, '127.0.0.1', 4);

beforeAll(async () => {
  install = mkdtempSync(join(tmpdir(), 'ok-environment-proxy-'));
  mkdirSync(join(install, 'resources', 'cli', 'dist'), { recursive: true });
  writeFileSync(join(install, 'resources', 'app.asar'), '');
  packagedEntry = pathToFileURL(join(install, 'resources', 'cli', 'dist', 'cli.mjs')).href;
  server = createServer((_, response) => response.end('direct'));
  proxy = createServer((_, response) => response.end('proxy'));
  for (const listener of [server, proxy])
    await new Promise<void>((listening) => listener.listen(0, '127.0.0.1', listening));
  restoreShellProxy = (http as typeof http & GlobalProxySetter).setGlobalProxyFromEnv({
    HTTP_PROXY: originOf(proxy),
    NO_PROXY: '*',
  });
});

afterAll(async () => {
  restoreShellProxy();
  for (const listener of [server, proxy]) {
    listener.closeAllConnections();
    await new Promise((closed) => listener.close(closed));
  }
  rmSync(install, { recursive: true, force: true });
});

const askWithHttp = (url: string) =>
  new Promise<string>((answered, failed) => {
    get(url, { lookup: cloudAtServer }, (response) => {
      response.setEncoding('utf8').once('data', answered);
    }).once('error', failed);
  });

const askWithFetch = async (url: string) => (await fetch(url)).text();

async function reach(
  url: string,
  env: NodeJS.ProcessEnv,
  entry = packagedEntry,
  ask = askWithHttp,
): Promise<string> {
  const restore = followEnvironmentProxy(entry, env);
  try {
    return await ask(url);
  } finally {
    restore?.();
  }
}

const withProxy = (env: NodeJS.ProcessEnv = {}) => ({ HTTP_PROXY: originOf(proxy), ...env });

test.each([
  ['a proxy is set', {}, 'proxy'],
  ["Node's own variable turned the mode on already", { NODE_USE_ENV_PROXY: '1' }, 'proxy'],
  ["the mode was turned off with Node's own variable", { NODE_USE_ENV_PROXY: '0' }, 'direct'],
  ['the address is on the bypass list', { NO_PROXY: CLOUD_HOST }, 'direct'],
  [
    'the lowercase bypass list wins over the other one',
    { no_proxy: CLOUD_HOST, NO_PROXY: 'other.example' },
    'direct',
  ],
  ['every address bypasses the proxy', { NO_PROXY: '*' }, 'direct'],
])("the app's command reaches the Cloud as told when %s", async (_, env, way) => {
  expect(await reach(cloud(), withProxy(env))).toBe(way);
});

test.each([
  ['outside a sandbox', { NO_PROXY: 'example.com' }, 'direct'],
  [
    "in a sandbox whose proxy carries this computer's addresses",
    { OK_LOOPBACK_VIA_SANDBOX_PROXY: '1', SANDBOX_RUNTIME: '1', NO_PROXY: '127.0.0.1' },
    'proxy',
  ],
  ['with the sandbox mode left over outside one', { OK_LOOPBACK_VIA_SANDBOX_PROXY: '1' }, 'direct'],
  ['in a sandbox that did not ask for it', { SANDBOX_RUNTIME: '1' }, 'direct'],
  [
    "in Codex's network sandbox",
    { OK_LOOPBACK_VIA_SANDBOX_PROXY: 'codex', CODEX_NETWORK_PROXY_ACTIVE: '1' },
    'proxy',
  ],
  ["outside Codex's network sandbox", { OK_LOOPBACK_VIA_SANDBOX_PROXY: 'codex' }, 'direct'],
])('a call to this computer %s', async (_, env, way) => {
  if (process.platform !== 'win32') vi.stubEnv('no_proxy', undefined);
  vi.stubEnv('NO_PROXY', 'NO_PROXY' in env ? env.NO_PROXY : undefined);
  const answerInTunnel = (_request: unknown, socket: Duplex) => {
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    proxy.emit('connection', socket);
  };
  proxy.on('connect', answerInTunnel);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    proxy.off('connect', answerInTunnel);
  });
  const ways = {
    http: await reach(originOf(server), withProxy(env)),
    fetch: await reach(originOf(server), withProxy(env), packagedEntry, askWithFetch),
  };
  expect(ways).toEqual({ http: way, fetch: way });
});

test("Codex's mode leaves this computer's addresses direct when the proxy is another one", async () => {
  const env = {
    OK_LOOPBACK_VIA_SANDBOX_PROXY: 'codex',
    CODEX_NETWORK_PROXY_ACTIVE: '1',
    HTTP_PROXY: originOf(proxy),
    http_proxy: 'http://proxy.corp.invalid:3128',
  };
  expect(await reach(originOf(server), env)).toBe('direct');
});

test('the command installed from npm keeps connecting directly', async () => {
  expect(await reach(cloud(), withProxy(), import.meta.url)).toBe('direct');
});

test('nothing is set up when no proxy is set', () => {
  expect(followEnvironmentProxy(packagedEntry, { HTTPS_PROXY: '' })).toBeUndefined();
});

test('an address Node cannot use is named without its value, and the command goes on', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  onTestFinished(() => stderr.mockRestore());
  expect(await reach(originOf(server), { HTTPS_PROXY: 'me:secret@proxy.corp:3128' })).toBe(
    'direct',
  );
  expect(stderr).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('so this command connects directly'),
  );
  expect(String(stderr.mock.calls)).not.toContain('secret');
});

describe("the app's built command", () => {
  let resources: string;
  let programs: ReturnType<typeof createCliBundleLayout>;

  beforeAll(() => {
    resources = mkdtempSync(resolve(import.meta.dirname, '../.test-results-project-cli-'));
    programs = createCliBundleLayout(resources, 'present');
    writeFileSync(join(resources, 'app.asar'), '');
  });

  afterAll(() => {
    rmSync(resources, { recursive: true, force: true });
  });

  async function errorOutput(
    program: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ): Promise<string> {
    const home = join(resources, 'home');
    mkdirSync(home, { recursive: true });
    const environment = {
      SystemRoot: process.env.SystemRoot,
      OPENKNOWLEDGE_CHANNEL: 'cloud',
      OK_NO_BACKGROUND_HOST: '1',
      ...withProxy(env),
    };
    const { promise, resolve: ended } = Promise.withResolvers<string>();
    const child = execFile(
      process.execPath,
      [program, ...args],
      { cwd: home, env: testHomeEnvironment({ home, environment }) },
      (_failure, _output, errors) => ended(errors),
    );
    onTestFinished(async () => {
      child.kill('SIGKILL');
      await promise;
    });
    return promise;
  }

  test.each([
    [
      'goes through the proxy in a sandbox',
      { OK_LOOPBACK_VIA_SANDBOX_PROXY: '1', SANDBOX_RUNTIME: '1' },
      'proxy',
    ],
    [
      "stays off the proxy when Node's own variable turned the mode on",
      { NODE_USE_ENV_PROXY: '1' },
      'server',
    ],
  ])('a call the main program makes to this computer %s', async (_, env, way) => {
    const seen: string[] = [];
    const atServer = () => seen.push('server');
    const atProxy = (_request: unknown, socket: Duplex) => {
      seen.push('proxy');
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    };
    server.on('request', atServer);
    proxy.on('connect', atProxy);
    onTestFinished(() => {
      server.off('request', atServer);
      proxy.off('connect', atProxy);
    });
    const errors = await errorOutput(
      programs.launcher,
      ['mcp', '--port', String(portOf(server))],
      env,
    );
    expect(seen, errors).toEqual([way]);
  });

  test('a website skill import in the brain program names the proxy it cannot use', async () => {
    expect(
      await errorOutput(
        programs.brainEntry,
        ['skills', 'import', 'skills.sh/site/skills.example.invalid/writer', '--scope', 'global'],
        {},
      ),
    ).toContain('they cannot use the environment proxy');
  });
});
