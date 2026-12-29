import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDesktopProductName } from '@inkeep/openknowledge-core';
import { nativeMcpResource } from '@inkeep/openknowledge-core/cloud-auth';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { standInHost } from '../../src/brain/stand-in-host.test-helper.ts';
import { createCliBundleLayout } from '../support/cli-bundle-layout.test-helper.ts';

const cliPath = resolve(import.meta.dirname, '../../dist/cli.mjs');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-cli-bundled-')));

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('bundled Cloud CLI', () => {
  test('prints help and exits when terminal input is detected without agent environment flags', async () => {
    const preload = join(home, 'stdin-is-tty.mjs');
    writeFileSync(
      preload,
      'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });',
    );
    const child = spawn(process.execPath, ['--import', preload, cliPath, '--help'], {
      cwd: home,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OPENKNOWLEDGE_CHANNEL: 'cloud',
        CLAUDECODE: '0',
        CODEX_CI: '0',
        CODEX_THREAD_ID: '',
        OPENCODE_RUN_ID: '',
        NO_COLOR: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }, 15_000);
    try {
      const [code, signal] = await once(child, 'close');
      expect(timedOut, stdout).toBe(false);
      expect(signal).toBeNull();
      expect(code, stderr).toBe(0);
      expect(stdout).toContain('Usage:');
      expect(stderr).toBe('');
    } finally {
      clearTimeout(timeout);
    }
  });

  test('uses Cloud names in the main help', () => {
    const result = spawnSync(process.execPath, [cliPath, '--help'], {
      cwd: home,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OPENKNOWLEDGE_CHANNEL: 'cloud',
        NO_COLOR: '1',
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Usage: openknowledge-cloud');
    expect(result.stdout).not.toMatch(/^ {2}openknowledge /m);
    expect(result.stderr).toBe('');
  });
});

const TEST_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 60_000;
const REPORT_RESERVE_MS = 5_000;

interface TimedRun {
  readonly command: string;
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: Error | null;
}

function deadlineWithin(timeoutMs: number): number {
  return performance.now() + timeoutMs - REPORT_RESERVE_MS;
}

async function runBefore(
  deadline: number,
  runtime: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<TimedRun> {
  const command = `${runtime} ${JSON.stringify(argv)}`;
  const timeout = Math.floor(deadline - performance.now());
  if (timeout <= 0) throw new Error(`No time left in the test to run ${command}`);
  return new Promise((resolve) => {
    const child = execFile(
      runtime,
      [...argv],
      { cwd: home, timeout, env },
      (error, stdout, stderr) =>
        resolve({
          command,
          status: child.exitCode,
          signal: child.signalCode,
          stdout,
          stderr,
          error,
        }),
    );
    child.stdin?.end();
  });
}

function failure(run: TimedRun): string {
  return `${run.command} exited ${run.status} (signal ${run.signal}, error ${run.error?.message ?? 'none'}): ${run.stderr}`;
}

describe('packaged Cloud layout', () => {
  const resources = join(home, 'Resources');
  const cli = join(resources, 'cli');
  const entries = {
    main: join(cli, 'dist/cli.mjs'),
    command: join(cli, 'project/openknowledge.mjs'),
  };
  const helpers = [
    'OpenKnowledge Helper',
    'OpenKnowledge Beta Helper',
    'OpenKnowledge Cloud Helper',
  ] as const;
  const cloudEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    OPENKNOWLEDGE_CHANNEL: 'cloud',
    NO_COLOR: '1',
  };
  const plainExecEnv = {
    ...cloudEnv,
    ...Object.fromEntries(
      [
        'OK_BRAIN',
        'OK_BRAIN_ID',
        'OK_PROJECT_ID',
        'OK_CLOUD_ORIGIN',
        'OK_NO_BACKGROUND_HOST',
        'http_proxy',
        'HTTP_PROXY',
        'https_proxy',
        'HTTPS_PROXY',
      ].map((name) => [name, undefined]),
    ),
  };
  const helperEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: '1',
  };
  delete helperEnv.OPENKNOWLEDGE_CHANNEL;

  function runtimeFor(helper: (typeof helpers)[number]): string {
    return join(home, 'runtimes', process.platform === 'win32' ? `${helper}.exe` : helper);
  }

  beforeAll(() => {
    createCliBundleLayout(resources, 'present');
    writeFileSync(join(resources, 'app.asar'), '');
  });

  beforeAll(async () => {
    const deadline = deadlineWithin(SETUP_TIMEOUT_MS);
    for (const helper of helpers) {
      const runtime = runtimeFor(helper);
      mkdirSync(dirname(runtime), { recursive: true });
      copyFileSync(process.execPath, runtime, constants.COPYFILE_FICLONE);
      const firstRun = await runBefore(deadline, runtime, ['--version'], helperEnv);
      expect(firstRun.status, failure(firstRun)).toBe(0);
    }
  }, SETUP_TIMEOUT_MS);

  function run(deadline: number, entry: string, args: readonly string[]): Promise<TimedRun> {
    return runBefore(deadline, process.execPath, [entry, ...args], cloudEnv);
  }

  function runAsHelper(deadline: number, helper: (typeof helpers)[number]) {
    return (entry: string, args: readonly string[]): Promise<TimedRun> =>
      runBefore(deadline, runtimeFor(helper), [entry, ...args], helperEnv);
  }

  test.each(Object.entries(entries))(
    'root help through the %s entry lists the brain and main CLI commands',
    async (_name, entry) => {
      const deadline = deadlineWithin(TEST_TIMEOUT_MS);
      const names = ['mcp', 'start', 'diagnose', 'bug-report', 'preview'];
      const descriptions = new Map<string, string | undefined>();
      const owns = await Promise.all(names.map((name) => run(deadline, entry, [name, '--help'])));
      for (const [index, own] of owns.entries()) {
        const name = names[index];
        expect(own.status, failure(own)).toBe(0);
        expect(own.stdout).toContain(`Usage: openknowledge-cloud ${name}`);
        descriptions.set(name, own.stdout.split('\n')[2]);
      }
      const helps = await Promise.all(
        [['--help'], ['help'], ['--brain', 'p', '--help']].map((args) =>
          run(deadline, entry, args),
        ),
      );
      for (const help of helps) {
        expect(help.status, failure(help)).toBe(0);
        for (const name of ['brains', 'exec', 'search', 'comments', 'versions', 'upload', 'login'])
          expect(help.stdout).toMatch(new RegExp(`^  ${name} `, 'm'));
        expect(help.stdout).not.toMatch(/^ {2}(cloud|host) /m);
        for (const [name, description] of descriptions) {
          const line = help.stdout.split('\n').find((text) => text.startsWith(`  ${name} `));
          expect(line?.slice(name.length + 2).trim()).toBe(description);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ['OpenKnowledge Helper', 'openknowledge'],
    ['OpenKnowledge Beta Helper', 'openknowledge-beta'],
    ['OpenKnowledge Cloud Helper', 'openknowledge-cloud'],
  ] as const)(
    'run by %s, both entries reach the brain commands under that product name, and uninstall stays with the main CLI',
    async (helper, command) => {
      const runAs = runAsHelper(deadlineWithin(TEST_TIMEOUT_MS), helper);
      for (const entry of Object.values(entries)) {
        const [help, exec, uninstall] = await Promise.all([
          runAs(entry, ['--help']),
          runAs(entry, ['exec', '--help']),
          runAs(entry, ['uninstall', '--help']),
        ]);
        expect(help.status, failure(help)).toBe(0);
        expect(help.stdout).toContain(`Usage: ${command} `);
        for (const name of ['brains', 'exec', 'search', 'skills', 'ps', 'stop', 'open', 'status'])
          expect(help.stdout).toMatch(new RegExp(`^  ${name} `, 'm'));
        const listing = help.stdout.split('\nCommands:\n')[1]?.split('\n\n')[0] ?? '';
        expect(listing).toContain('  exec ');
        expect(listing).not.toMatch(/^ {2}uninstall /m);
        if (command !== 'openknowledge-cloud')
          expect(help.stdout).not.toContain('openknowledge-cloud');
        expect(exec.status, failure(exec)).toBe(0);
        expect(exec.stdout).toContain(`Usage: ${command} exec`);
        expect(uninstall.status, failure(uninstall)).toBe(0);
        expect(uninstall.stdout).toContain(`Usage: ${command} uninstall`);
        expect(uninstall.stdout).toContain('--purge-content');
      }
    },
    TEST_TIMEOUT_MS,
  );

  test.each(['start', 'diagnose', 'bug-report', 'preview'])(
    'both packaged entries show the same help for %s in either argument order',
    async (name) => {
      const runAs = runAsHelper(deadlineWithin(TEST_TIMEOUT_MS), 'OpenKnowledge Cloud Helper');
      const [expected, ...others] = await Promise.all([
        runAs(entries.main, [name, '--help']),
        runAs(entries.main, ['help', name]),
        runAs(entries.command, ['help', name]),
        runAs(entries.command, [name, '--help']),
      ]);
      expect(expected.status, failure(expected)).toBe(0);
      expect(expected.stdout).toContain(`Usage: openknowledge-cloud ${name}`);
      for (const result of others) {
        expect(result.status, failure(result)).toBe(0);
        expect(result.stdout).toBe(expected.stdout);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'the command entry forwards internal commands, removal notices and unknown commands',
    async () => {
      const runAs = runAsHelper(deadlineWithin(TEST_TIMEOUT_MS), 'OpenKnowledge Cloud Helper');
      const names = ['mcp', 'host', 'migrate', 'uninstall'];
      const lists = await Promise.all(
        names.map((name) => runAs(entries.command, [name, '--help'])),
      );
      for (const [index, listed] of lists.entries()) {
        const name = names[index];
        expect(listed.status, failure(listed)).toBe(0);
        expect(listed.stdout).toContain(`Usage: openknowledge-cloud ${name}`);
      }
      for (const name of ['deinit', 'nonsense']) {
        const [main, forwarded] = await Promise.all([
          runAs(entries.main, [name]),
          runAs(entries.command, [name]),
        ]);
        expect(main.status, failure(main)).toBe(1);
        expect(forwarded.status, failure(forwarded)).toBe(main.status);
        expect(forwarded.stderr).toBe(main.stderr);
        expect(forwarded.stdout).toBe('');
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a plain exec runs in the process that was started, and other brain commands keep their own',
    async () => {
      const deadline = deadlineWithin(TEST_TIMEOUT_MS);
      const processesFor = async (args: readonly string[]) => {
        const log = join(mkdtempSync(join(home, 'processes-')), 'started');
        const preload = `${log}.mjs`;
        writeFileSync(
          preload,
          `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(log)}, process.pid + '\\n');`,
        );
        const result = await runBefore(deadline, process.execPath, [entries.main, ...args], {
          ...plainExecEnv,
          OK_PROJECT: 'notes',
          NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
        });
        return {
          result,
          started: new Set(readFileSync(log, 'utf8').split('\n').filter(Boolean)).size,
        };
      };
      const [plain, other] = await Promise.all([
        processesFor(['exec', 'ls']),
        processesFor(['exec', '--schema']),
      ]);
      expect(plain.started, failure(plain.result)).toBe(1);
      expect(plain.result.status, failure(plain.result)).toBe(64);
      expect(plain.result.stderr).toContain('OK_PROJECT is set');
      expect(other.started, failure(other.result)).toBe(2);
      expect(other.result.status, failure(other.result)).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a plain exec whose program files are replaced after it was sent says that it may have run',
    async () => {
      const layout = createCliBundleLayout(mkdtempSync(join(home, 'replaced-')), 'present');
      const project = dirname(layout.brainEntry);
      let requests = 0;
      const host = await standInHost(async (_request, response) => {
        requests += 1;
        for (const file of readdirSync(project).filter((name) => name.startsWith('brain-cli-')))
          renameSync(join(project, file), join(project, `replaced-${file}`));
        const error = { code: 'brain-changed', message: 'Read it again.' };
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ result: { structuredContent: { error }, isError: true } }));
      });
      const result = await runBefore(
        deadlineWithin(TEST_TIMEOUT_MS),
        process.execPath,
        [layout.brainEntry, 'exec', 'rm a.md'],
        { ...plainExecEnv, HOME: host.home, USERPROFILE: host.home },
      );
      expect(result.status, failure(result)).toBe(69);
      expect(result.stderr).toContain('may already have run');
      expect(requests).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32').each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'a plain exec of the npm command that %s stops exits %i',
    async (signal, code) => {
      const preload = join(home, `${signal}-while-reading.mjs`);
      writeFileSync(
        preload,
        `process.stdin.on('newListener', (name) => { if (name === 'readable') process.kill(process.pid, '${signal}'); });`,
      );
      const result = await runBefore(
        deadlineWithin(TEST_TIMEOUT_MS),
        process.execPath,
        [entries.main, 'exec', '-i', 'cat'],
        { ...plainExecEnv, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` },
      );
      expect(result.status, failure(result)).toBe(code);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'brain root options before the command route by that command from either entry',
    async () => {
      const deadline = deadlineWithin(TEST_TIMEOUT_MS);
      for (const entry of Object.values(entries)) {
        const [exec, login, members] = await Promise.all([
          run(deadline, entry, ['--brain', 'p', 'exec', '--help']),
          run(deadline, entry, [`--cwd=${home}`, 'login', '--help']),
          run(deadline, entry, ['--brain', 'p', 'members', '--help']),
        ]);
        expect(exec.status, failure(exec)).toBe(0);
        expect(exec.stdout).toContain('Usage: openknowledge-cloud exec');
        expect(login.status, failure(login)).toBe(0);
        expect(login.stdout).toContain('Usage: openknowledge-cloud login');
        expect(login.stdout).toContain('--server');
        expect(members.status, failure(members)).toBe(0);
        expect(members.stdout).toContain('--op.workspaceId');
      }
    },
    TEST_TIMEOUT_MS,
  );

  test('a Cloud API tool command calls the hosted tool with the CLI sign-in and prints its JSON', async () => {
    const response = { items: [], nextCursor: null, future: { enabled: true } };
    const requests: string[] = [];
    const toolCalls: unknown[] = [];
    const api = createServer(async (request, reply) => {
      reply.setHeader('content-type', 'application/json');
      if (request.url === '/auth/.well-known/openid-configuration') {
        reply.end(
          JSON.stringify({
            issuer: `${origin}/auth`,
            authorization_endpoint: `${origin}/auth/authorize`,
            token_endpoint: `${origin}/auth/token`,
            code_challenge_methods_supported: ['S256'],
          }),
        );
        return;
      }
      if (request.url === '/auth/token') {
        reply.end(
          JSON.stringify({
            access_token: 'local-fixture-token',
            refresh_token: 'local-fixture-refresh',
            token_type: 'Bearer',
            expires_in: 600,
          }),
        );
        return;
      }
      requests.push(`${request.method} ${request.url} ${request.headers['mcp-name'] ?? ''}`);
      if (request.headers.authorization !== 'Bearer local-fixture-token') {
        reply.writeHead(401);
        reply.end('{}');
        return;
      }
      let body = '';
      for await (const chunk of request) body += chunk;
      if (request.method !== 'POST') {
        reply.writeHead(200);
        reply.end(JSON.stringify(response));
        return;
      }
      const { id, params } = JSON.parse(body);
      toolCalls.push(params);
      reply.writeHead(200);
      reply.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { content: [], structuredContent: response },
        }),
      );
    });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const address = api.address();
    if (address === null || typeof address === 'string') throw new Error('Missing API port');
    const origin = `http://127.0.0.1:${address.port}`;
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OPENKNOWLEDGE_CHANNEL: resolveDesktopProductName(),
      OK_CLOUD_ISSUER: `${origin}/auth`,
      OK_DESKTOP_E2E_SMOKE: '1',
      OK_CLOUD_TEST_CREDENTIAL_SEED: JSON.stringify([
        {
          issuer: `${origin}/auth`,
          projectUrl: nativeMcpResource(origin),
          credential: {
            clientId: 'bundled-output-cli',
            refreshToken: 'local-fixture-refresh',
            session: null,
            accessToken: null,
            accountId: 'usr_bundledcli001',
            accountEmail: null,
          },
        },
      ]),
      NO_COLOR: '1',
    };
    const runAsync = async (args: string[]) => {
      const child = spawn(process.execPath, [entries.command, ...args], {
        cwd: home,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const timeout = setTimeout(() => child.kill('SIGTERM'), 20_000);
      try {
        const [code] = await once(child, 'close');
        return { code, stdout, stderr };
      } finally {
        clearTimeout(timeout);
      }
    };
    try {
      const status = await runAsync(['status']);
      expect(status.code, status.stderr).toBe(0);
      requests.length = 0;
      toolCalls.length = 0;
      const members = await runAsync([
        'members',
        '--op.kind',
        'list_workspace',
        '--op.workspaceId',
        'acme',
        '--json',
      ]);
      expect(members.code, members.stderr).toBe(0);
      expect(JSON.parse(members.stdout)).toEqual(response);
      expect(requests).toEqual(['POST /mcp members']);
      expect(toolCalls).toMatchObject([
        { name: 'members', arguments: { op: { kind: 'list_workspace', workspaceId: 'acme' } } },
      ]);
    } finally {
      await new Promise<void>((done, fail) => api.close((error) => (error ? fail(error) : done())));
    }
  }, 60_000);
});
