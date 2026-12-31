import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { NATIVE_SIGN_IN_RESOURCE_PATH } from '@inkeep/openknowledge-core';
import { writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test } from 'vitest';
import { pid1Reaps } from '../../../../../test-support/capabilities.test-helper.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = join(HERE, '..', '..', '..', 'dist', 'cli.mjs');

const CLOUD_RESOURCE = `https://cloud.example.com${NATIVE_SIGN_IN_RESOURCE_PATH}`;

const STARTUP_BUDGET_MS = 21_000;
const PARENTED_SURVIVAL_MS = 3_000;
const EXIT_BUDGET_MS = 12_000;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function diagnoseStuckChild(childPid: number, errPath: string): string {
  let ppid: string;
  try {
    ppid = execFileSync('ps', ['-o', 'ppid=', '-p', String(childPid)], {
      encoding: 'utf-8',
    }).trim();
  } catch {
    ppid = 'gone';
  }
  let stderr: string;
  try {
    stderr = readFileSync(errPath, 'utf-8').trim();
  } catch (err) {
    stderr = `<unreadable: ${String(err)}>`;
  }
  return `pid=${childPid} ppid=${ppid || 'gone'} stderr=${stderr || '<empty>'}`;
}

async function pollUntil(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 200,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await wait(intervalMs);
  }
  return predicate();
}

describe.each([
  { name: 'mcp', command: ['mcp'], answeredWithoutCloud: 'not JSON' },
  {
    name: 'host mcp-proxy',
    command: ['host', 'mcp-proxy', '--resource', CLOUD_RESOURCE],
    answeredWithoutCloud: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'upload', arguments: { path: 'diagram.png' } },
    }),
  },
])('open-knowledge $name orphan reaping (PRD-6917)', ({ command, answeredWithoutCloud }) => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        fn();
      } catch {}
    }
  });

  test('exits when its launching parent dies even if stdin never EOFs (no orphan to launchd)', async (ctx) => {
    ctx.skip(!pid1Reaps, 'PID 1 must reap the orphans this test waits on');
    const dir = mkdtempSync(join(tmpdir(), 'ok-orphan-reaping-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const home = join(dir, 'home');
    writeFederatedMcpPointer(home, {
      resource: CLOUD_RESOURCE,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'openknowledge-cloud-host',
    });

    const fifo = join(dir, 'mcp.stdin');
    execFileSync('mkfifo', [fifo]);
    const mcpErr = join(dir, 'mcp.err');
    writeFileSync(mcpErr, '');
    const mcpOut = join(dir, 'mcp.out');
    writeFileSync(mcpOut, '');

    const keeperScript = join(dir, 'keeper.mjs');
    writeFileSync(
      keeperScript,
      [
        "import { openSync, writeSync } from 'node:fs';",
        'const [fifoPath, message] = process.argv.slice(2);',
        'writeSync(openSync(fifoPath, "a"), message);',
        'setInterval(() => {}, 1 << 30);',
      ].join('\n'),
      'utf-8',
    );
    const keeper = spawn(process.execPath, [keeperScript, fifo, `${answeredWithoutCloud}\n`], {
      detached: true,
      stdio: 'ignore',
    });
    keeper.unref();
    cleanups.push(() => keeper.kill('SIGKILL'));

    const parentScript = join(dir, 'parent.mjs');
    writeFileSync(
      parentScript,
      [
        "import { spawn } from 'node:child_process';",
        "import { openSync } from 'node:fs';",
        'const [cliEntry, fifoPath, outPath, errPath, ...command] = process.argv.slice(2);',
        'const rfd = openSync(fifoPath, "r");',
        'const ofd = openSync(outPath, "a");',
        'const efd = openSync(errPath, "a");',
        'const child = spawn("node", [cliEntry, ...command], {',
        '  cwd: process.cwd(),',
        '  stdio: [rfd, ofd, efd],',
        '});',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal source emitted into the spawned child script, not a template string in this file
        'process.stdout.write(`CHILDPID:${child.pid}\\n`);',
        'setInterval(() => {}, 1 << 30);',
      ].join('\n'),
      'utf-8',
    );

    const parent = spawn(
      process.execPath,
      [parentScript, CLI_ENTRY, fifo, mcpOut, mcpErr, ...command],
      {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOME: home, USERPROFILE: home },
      },
    );
    cleanups.push(() => parent.kill('SIGKILL'));

    let stdoutBuf = '';
    parent.stdout.on('data', (chunk) => {
      stdoutBuf += String(chunk);
    });
    const spawned = () => stdoutBuf.match(/CHILDPID:(\d+)\n/);
    const answered = await pollUntil(
      () => spawned() !== null && readFileSync(mcpOut, 'utf-8').includes('\n'),
      STARTUP_BUDGET_MS,
      100,
    );
    const childPid = Number(spawned()?.[1]);
    expect(
      answered,
      answered
        ? ''
        : `grandchild answered nothing within ${STARTUP_BUDGET_MS}ms — ${diagnoseStuckChild(childPid, mcpErr)}`,
    ).toBe(true);
    const diedWhileParented = await pollUntil(() => !isAlive(childPid), PARENTED_SURVIVAL_MS, 250);
    expect(diedWhileParented).toBe(false);

    parent.kill('SIGKILL');

    const exited = await pollUntil(() => !isAlive(childPid), EXIT_BUDGET_MS, 250);
    expect(
      exited,
      exited
        ? ''
        : `orphan still alive ${EXIT_BUDGET_MS}ms after its host was SIGKILLed — ${diagnoseStuckChild(childPid, mcpErr)}. ppid=1 means the reparenting the watch keys on DID happen, so look downstream of detection (keepalive close, shutdown); any other ppid means it never happened and the watch never had its signal.`,
    ).toBe(true);
  }, 40_000);
});
