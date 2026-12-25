import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../../../background-host/testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../../../background-host/testing/local-folder-brain.test-helper.ts';
import { FULL_MCP_COMMAND } from './full-mcp-command.ts';
import { childrenOf, MODERN, openSession } from './relay-session.test-helper.ts';

const SESSION_MEMORY_LIMIT_MIB = 90;
let hostHome: HostHome;
let host: HostProcess | undefined;
let notes: Awaited<ReturnType<typeof createLocalFolderBrain>>;

async function startHost() {
  host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  const { control } = await host.confirmed();
  control.close();
}

async function stopHost() {
  host?.sigkill();
  await host?.exited;
}

beforeEach(async () => {
  hostHome = createHostHome();
  host = undefined;
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await stopHost();
  await stopHostAndServers(hostHome.paths, [notes.lockDir]);
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

function privateMemoryMib(pid: number): number {
  if (process.platform === 'linux') {
    const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const private_ = [...rollup.matchAll(/^Private_(?:Clean|Dirty):\s+(\d+) kB$/gm)];
    if (private_.length === 0) throw new Error(`no private memory in: ${rollup}`);
    return private_.reduce((total, [, kib]) => total + Number(kib), 0) / 1024;
  }
  const report = execFileSync('/usr/bin/footprint', ['-p', String(pid)], { encoding: 'utf8' });
  const [, amount, unit] = /Footprint:\s*([\d.]+)\s*(KB|MB|GB)/.exec(report) ?? [];
  if (amount === undefined || unit === undefined) throw new Error(`no footprint in: ${report}`);
  return Number(amount) * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit as 'KB' | 'MB' | 'GB'];
}

test.skipIf(process.platform === 'win32')(
  'an agent session holds little memory while the background app is running',
  async () => {
    await startHost();
    const session = openSession(hostHome);
    await session.initialize();
    const listed = await session.request('tools/list');
    expect(listed.result?.tools?.map((tool) => tool.name)).toContain('exec');
    expect(privateMemoryMib(session.pid)).toBeLessThan(SESSION_MEMORY_LIMIT_MIB);
  },
  120_000,
);

test('a running background app answers the session, writes included, with no second server', async () => {
  await startHost();
  const session = openSession(hostHome);
  await session.initialize();
  expect(await session.run('echo "one\u2028two" > a.md && cat a.md')).toBe('one\u2028two\n');
  if (process.platform !== 'win32') expect(childrenOf(session.pid)).toEqual([]);
}, 120_000);

test('a session started in a folder with a non-Latin name runs in the brain that folder belongs to', async () => {
  await startHost();
  const folder = join(notes.contentRoot, '山田 太郎');
  mkdirSync(folder);
  const session = openSession(hostHome, '--cwd', folder);
  await session.initialize();
  const answer = await session.request('tools/call', {
    name: 'exec',
    arguments: { command: 'cat note.md' },
  });
  expect(answer.result?.structuredContent?.stdout).toBe('# notes\n');
  if (process.platform !== 'win32') expect(childrenOf(session.pid)).toEqual([]);
}, 120_000);

test('a session pinned to an id with letters no request header can carry gets the answer for an unknown brain', async () => {
  await startHost();
  const session = openSession(hostHome, 'mcp', '--brain-id', '山');
  await session.initialize();
  const answer = await session.request('tools/call', {
    name: 'exec',
    arguments: { command: 'cat note.md' },
  });
  expect(answer.result?.structuredContent?.error?.code).toBe('brain-required');
  if (process.platform !== 'win32') expect(childrenOf(session.pid)).toEqual([]);
}, 120_000);

test('with the background app closed the session still works and does not start the app', async () => {
  const session = openSession(hostHome);
  await session.initialize();
  const listed = await session.request('tools/list');
  expect(listed.result?.tools?.map((tool) => tool.name)).toContain('exec');
  expect(await session.run('echo one > a.md && cat a.md')).toBe('one\n');
  expect(existsSync(hostHome.paths.discoveryPath)).toBe(false);
  if (process.platform !== 'win32') expect(childrenOf(session.pid)).toHaveLength(1);
}, 120_000);

test.each([
  ['the session', []],
  ['its own server', [FULL_MCP_COMMAND, 'relay-test']],
])(
  'a call refused while the tools are still starting gets nothing but its answer from %s, and the next call works',
  async (_, command) => {
    const session = openSession(hostHome, ...command);
    const refused = await session.request('tools/call', {
      name: 'exec',
      arguments: {},
      _meta: MODERN,
    });
    expect(refused.result?.isError).toBe(true);
    expect(await session.run('cat note.md', MODERN)).toBe('# notes\n');
    expect(session.received.map(({ id }) => id)).toEqual([1, 2]);
  },
  120_000,
);

test('a session listening for tool changes moves between the closed and running app and loses no write', async () => {
  const session = openSession(hostHome);
  await session.request('server/discover', { _meta: MODERN });
  session.send({
    id: 'listen',
    method: 'subscriptions/listen',
    params: { notifications: { toolsListChanged: true }, _meta: MODERN },
  });
  await session.waitFor(
    () =>
      session.received.find(
        (answer) => answer.method === 'notifications/subscriptions/acknowledged',
      ),
    'the relay to acknowledge the subscription',
    60_000,
  );
  await session.run('echo closed >> log.md', MODERN);
  await startHost();
  expect(await session.run('echo running >> log.md && cat log.md', MODERN)).toBe(
    'closed\nrunning\n',
  );
  if (process.platform !== 'win32') expect(childrenOf(session.pid)).toEqual([]);
  await stopHost();
  expect(await session.run('echo closed again >> log.md && cat log.md', MODERN)).toBe(
    'closed\nrunning\nclosed again\n',
  );
}, 120_000);

test('a call cancelled while the app is closed does not keep the session on its own server', async () => {
  const session = openSession(hostHome);
  await session.initialize();
  await session.run('ls');
  session.startSleep('cancelled');
  await session.request('tools/list');
  session.cancel('cancelled');
  await startHost();
  await session.request('tools/list');
  if (process.platform !== 'win32') expect(childrenOf(session.pid)).toEqual([]);
}, 120_000);

test('a relative --cwd works while the background app is closed', async () => {
  mkdirSync(join(hostHome.home, 'work'));
  const session = openSession(hostHome, '--cwd', 'work');
  await session.initialize();
  expect(await session.run('echo one')).toBe('one\n');
}, 120_000);
