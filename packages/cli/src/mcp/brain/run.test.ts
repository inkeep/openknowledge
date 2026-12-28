import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_PRODUCTS, OK_HOSTED_AGENT_ENV } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  confirmGatewayOwner,
  HOST_STOP_WAIT_MS,
  REGISTERED_RETIRE_WAIT_MS,
  waitForProcessExit,
} from '@inkeep/openknowledge-core/server';
import {
  assessLockHolder,
  isProcessAlive,
  readServerLock,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, test, vi } from 'vitest';
import { retireBrainServer } from '../../background-host/children/supervisor.ts';
import {
  CLI_ENTRY,
  STOP_HOST_AND_SERVERS_HOOK_MS,
} from '../../background-host/testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../../background-host/testing/local-folder-brain.test-helper.ts';

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const cleanups: (() => Promise<void>)[] = [];

async function stopHost(
  home: string,
  product: (typeof DESKTOP_PRODUCTS)[keyof typeof DESKTOP_PRODUCTS] = DESKTOP_PRODUCTS.cloud,
): Promise<void> {
  const paths = backgroundHostPaths(product, home);
  const owner = await confirmGatewayOwner(paths, {
    client: 'cli',
    version: 'test',
    lock: gatewayLock,
  });
  if (!owner) return;
  await owner.control.request('stop').catch(() => undefined);
  owner.control.close();
  const deadline = Date.now() + HOST_STOP_WAIT_MS;
  while (Date.now() < deadline && isProcessAlive(owner.discovery.pid))
    await new Promise((resolve) => setTimeout(resolve, 100));
  expect(isProcessAlive(owner.discovery.pid), 'the background host the pipe started exits').toBe(
    false,
  );
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

const plantSkill = [
  'mkdir -p .claude/skills/tasting',
  "cat > .claude/skills/tasting/SKILL.md <<'EOF'",
  '---',
  'name: tasting',
  'description: How this team writes tasting notes.',
  '---',
  'Lead with the vintage.',
  'EOF',
].join('\n');

const sourceMcpBridge = ['--conditions=development', join(packageRoot, 'src/cli.ts'), 'mcp'];
const builtEarlyPipe = [CLI_ENTRY, 'mcp'];

async function startHost(
  home: string,
  env: Record<string, string>,
  product: (typeof DESKTOP_PRODUCTS)[keyof typeof DESKTOP_PRODUCTS] = DESKTOP_PRODUCTS.cloud,
): Promise<void> {
  const paths = backgroundHostPaths(product, home);
  const child = spawn(process.execPath, [CLI_ENTRY, 'host', '--host-kind', 'cli', '--port', '0'], {
    env,
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const owner = await confirmGatewayOwner(paths, {
      client: 'cli',
      version: 'test',
      lock: gatewayLock,
    });
    if (owner) {
      owner.control.close();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('the background host did not start');
}

async function connectBridge(
  entry: string[],
  env: Record<string, string>,
  pin?: { channel: 'cloud' | 'stable'; flag: '--brain' | '--brain-id'; runningHost?: boolean },
) {
  const home = await mkdtemp(join(tmpdir(), 'ok-mcp-stdio-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const channel = pin?.channel ?? 'cloud';
  const product = DESKTOP_PRODUCTS[channel];
  const options = { home, channel, stateRoot: join(home, product.userHomeDirName) };
  const notes = await createLocalFolderBrain('notes', options);
  const lockDirs = [notes.lockDir];
  if (pin) lockDirs.push((await createLocalFolderBrain('other', options)).lockDir);
  cleanups.push(async () => {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    try {
      await stopHost(home, product);
      for (const lockDir of lockDirs) {
        const server = readServerLock(lockDir);
        if (server === null) continue;
        const deadlineAt = Date.now() + REGISTERED_RETIRE_WAIT_MS;
        const retirement = await retireBrainServer(lockDir, { deadlineAt });
        expect(
          await waitForProcessExit(server.pid, deadlineAt),
          `the folder server the pipe started exits (${JSON.stringify(retirement)})`,
        ).toBe(true);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  const childEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && entry[0] !== OK_HOSTED_AGENT_ENV,
      ),
    ),
    HOME: home,
    USERPROFILE: home,
    OPENKNOWLEDGE_CHANNEL: channel,
    ...env,
  };
  if (pin?.runningHost) await startHost(home, childEnv, product);
  const flag = pin?.flag ?? '--brain';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...entry, flag, flag === '--brain-id' ? notes.projectId : 'projects/notes'],
    cwd: home,
    env: childEnv,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-bridge-test', version: '1.0.0' });
  cleanups.push(() => client.close());
  await client.connect(transport);
  return client;
}

test.each([
  { channel: 'cloud', flag: '--brain', runningHost: false },
  { channel: 'cloud', flag: '--brain-id', runningHost: false },
  { channel: 'cloud', flag: '--brain', runningHost: true },
  { channel: 'cloud', flag: '--brain-id', runningHost: true },
  { channel: 'stable', flag: '--brain', runningHost: false },
] as const)(
  'the $channel source bridge uses $flag on the first exec without a selector (runningHost=$runningHost)',
  async (pin) => {
    const client = await connectBridge(sourceMcpBridge, {}, pin);
    const result = await client.callTool({ name: 'exec', arguments: { command: 'cat note.md' } });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ exitCode: 0, stdout: '# notes\n' });
  },
  90_000,
);

async function bridgeExec(env: Record<string, string> = {}, entry = sourceMcpBridge) {
  const client = await connectBridge(entry, env);
  const exec = async (command: string) =>
    (await client.callTool({ name: 'exec', arguments: { command } })) as {
      isError?: boolean;
      structuredContent?: { stdout?: string; brainSkills?: { skills: { name: string }[] } };
    };
  const planted = await exec(plantSkill);
  expect(planted.isError, JSON.stringify(planted)).not.toBe(true);
  const listed = await exec('ls -a');
  expect(listed.isError, JSON.stringify(listed)).not.toBe(true);
  expect(listed.structuredContent?.stdout).toContain('.claude');
  return listed.structuredContent;
}

test('the stdio bridge returns a SQLite brain skills on its results', async () => {
  expect((await bridgeExec())?.brainSkills?.skills).toEqual([
    expect.objectContaining({ name: 'tasting' }),
  ]);
}, 90_000);

test('the stdio bridge an in-app agent launches returns none', async () => {
  expect(await bridgeExec({ [OK_HOSTED_AGENT_ENV]: '1' })).not.toHaveProperty('brainSkills');
}, 90_000);

test('the built CLI early Cloud pipe returns a SQLite brain skills on its results', async () => {
  expect((await bridgeExec({}, builtEarlyPipe))?.brainSkills?.skills).toEqual([
    expect.objectContaining({ name: 'tasting' }),
  ]);
}, 90_000);

test('the built CLI early Cloud pipe an in-app agent launches returns none', async () => {
  expect(await bridgeExec({ [OK_HOSTED_AGENT_ENV]: '1' }, builtEarlyPipe)).not.toHaveProperty(
    'brainSkills',
  );
}, 90_000);

function jsonLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

test.each([
  ['the source entry', sourceMcpBridge],
  ['the built entry', builtEarlyPipe],
])(
  'through %s, the brain pipe keeps stdout to JSON-RPC lines and sends its logs and failing calls to stderr',
  async (_entry, args) => {
    const home = await mkdtemp(join(tmpdir(), 'ok-mcp-stdout-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    cleanups.push(() => stopHost(home, DESKTOP_PRODUCTS.stable));
    await createLocalFolderBrain('notes', {
      stateRoot: join(home, DESKTOP_PRODUCTS.stable.userHomeDirName),
      channel: 'stable',
    });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined &&
          entry[0] !== OK_HOSTED_AGENT_ENV &&
          entry[0] !== 'OPENKNOWLEDGE_CHANNEL',
      ),
    );
    const child = spawn(process.execPath, args, {
      cwd: home,
      env: { ...env, HOME: home, USERPROFILE: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise<number | null>((done) => child.once('close', done));
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf-8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf-8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const lines = () => stdout.split('\n').filter((line) => line.trim() !== '');
    const answered = (id: number) =>
      lines().some((line) => (jsonLine(line) as { id?: unknown } | undefined)?.id === id);
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'stdout-purity', version: '1' },
      },
    });
    await vi.waitFor(() => expect(answered(1), stderr).toBe(true), { timeout: 60_000 });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'exec', arguments: { brain: 'nobody/missing', command: 'ls' } },
    });
    await vi.waitFor(() => expect(answered(2), stderr).toBe(true), { timeout: 60_000 });
    await vi.waitFor(() => expect(stderr).toContain('[mcp] Cloud pipe ready'), {
      timeout: 60_000,
    });
    child.stdin.end();
    await exited;

    expect(
      lines().filter(
        (line) => (jsonLine(line) as { jsonrpc?: unknown } | undefined)?.jsonrpc !== '2.0',
      ),
    ).toEqual([]);
    expect(
      lines()
        .map((line) => jsonLine(line) as { id?: unknown; result?: { isError?: boolean } })
        .find((message) => message.id === 2)?.result?.isError,
    ).toBe(true);
  },
  90_000,
);
