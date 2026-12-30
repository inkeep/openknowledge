import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
} from '@inkeep/openknowledge-core/cloud-constants';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import { assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { createHostHome } from '../background-host/testing/host-process.test-helper.ts';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../background-host/testing/local-folder-brain.test-helper.ts';
import { runBrainCli } from '../brain-cli.ts';
import { readPlainExec } from './plain-exec.ts';
import { quickExec, type StartedExec } from './quick-exec.ts';
import { standInHost } from './stand-in-host.test-helper.ts';

interface Answer {
  readonly status?: number;
  readonly body?: unknown;
  readonly breaksOff?: boolean;
  readonly goesAway?: boolean;
}

const answersWith = (structuredContent: object, more: object = {}): Answer => ({
  body: {
    jsonrpc: '2.0',
    id: 1,
    result: {
      resultType: 'complete',
      content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
      structuredContent,
      ...more,
    },
  },
});

const LISTED = answersWith({ stdout: 'a.md\n', exitCode: 0, cwd: '/brain' });

beforeEach(() => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  for (const name of [
    'OK_BRAIN',
    'OK_BRAIN_ID',
    'OK_PROJECT',
    'OK_PROJECT_ID',
    'OK_CLOUD_ORIGIN',
    'OK_AGENT_NAME',
    'OK_CONNECTION_ID',
    'OK_CLOUD_SIGN_IN_FILE',
    'http_proxy',
    'HTTP_PROXY',
    'https_proxy',
    'HTTPS_PROXY',
  ])
    vi.stubEnv(name, undefined);
  vi.stubEnv('OK_NO_BACKGROUND_HOST', '0');
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
});

async function runningHost(answer: Answer | ((call: number) => Answer)) {
  const requests: { readonly headers: Record<string, unknown>; readonly body: unknown }[] = [];
  const host = await standInHost(async (request, response) => {
    const {
      host: _host,
      authorization,
      'content-length': _length,
      connection: _connection,
      ...headers
    } = request.headers;
    const sent = Buffer.concat(await request.toArray()).toString('utf8');
    requests.push({
      headers: { ...headers, authorization },
      body: JSON.parse(sent),
    });
    const {
      status = 200,
      body,
      breaksOff,
      goesAway,
    } = typeof answer === 'function' ? answer(requests.length) : answer;
    if (goesAway) {
      await host.leave();
      return void request.socket.destroy();
    }
    response.writeHead(status, { 'content-type': 'application/json', 'content-length': '100000' });
    if (breaksOff) return void response.write('{"result":', () => response.destroy());
    response.end(JSON.stringify(body).padEnd(100_000));
  });
  const typed = (text: string | undefined) => {
    if (text === undefined) return;
    const stdin = Readable.from([Buffer.from(text)]);
    const spy = vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as typeof process.stdin);
    onTestFinished(() => spy.mockRestore());
  };
  const printing = () => {
    const printed = { out: '', err: '' };
    const io = {
      out: (text: string) => {
        printed.out += text;
      },
      err: (text: string) => {
        printed.err += text;
      },
    };
    return { printed, io };
  };
  const full = async (argv: string[], started?: StartedExec) => {
    const { printed, io } = printing();
    const code = await runBrainCli(argv, {
      home: host.home,
      gateway: true,
      io,
      ...(started ? { started } : {}),
    });
    return { code, ...printed };
  };
  return {
    ...host,
    requests,
    async throughFullProgram(argv: string[], stdin?: string) {
      typed(stdin);
      const run = await full(argv);
      return { ...run, requests: requests.splice(0) };
    },
    async throughQuickPath(argv: string[], stdin?: string) {
      typed(stdin);
      const plain = readPlainExec(argv);
      assert.isDefined(plain);
      const { printed, io } = printing();
      const quick = await quickExec(plain, io);
      const printedItself = typeof quick === 'number';
      const run = printedItself ? { code: quick, ...printed } : await full(argv, quick);
      return { run: { ...run, requests: requests.splice(0) }, printedItself };
    },
  };
}

test.for([
  ['a read', ['--brain', 'team/notes', 'exec', 'ls'], LISTED],
  ['a read as JSON', ['exec', '--brain', 'notes', '--json', 'ls'], LISTED],
  [
    'a command that fails',
    ['exec', 'cat', 'none.md'],
    answersWith({ stdout: '', stderr: 'cat: none.md: No such file', exitCode: 1, cwd: '/brain' }),
  ],
  [
    'a write with a summary and a folder',
    ['exec', '--summary', 'Add it', '-w', 'notes', 'echo hi > a.md'],
    answersWith({
      stdout: '',
      exitCode: 0,
      cwd: '/brain/notes',
      wrote: [{ path: '/brain/notes/a.md', op: 'create', bytes: 3 }],
      advisories: [{ path: '/brain/notes/a.md', warnings: [{ code: 'content_divergence' }] }],
    }),
  ],
  [
    'a repeated write',
    ['exec', 'rm a.md'],
    answersWith({
      stdout: '',
      exitCode: 0,
      cwd: '/brain',
      duplicateOf: { committedAt: 'today', files: 1, changedSince: 2 },
    }),
  ],
] as const)('%s is sent and printed as the full program does it', async ([_, argv, answer]) => {
  vi.stubEnv('CLAUDECODE', '1');
  vi.stubEnv('OK_AGENT_NAME', 'Ada');
  vi.stubEnv('OK_CONNECTION_ID', 'session-1');
  const host = await runningHost(answer);

  const quick = await host.throughQuickPath([...argv]);

  expect(quick).toEqual({ run: await host.throughFullProgram([...argv]), printedItself: true });
  expect(quick.run.requests).toHaveLength(1);
});

test.for([
  ['OK_BRAIN', 'notes', GATEWAY_BRAIN_HEADER],
  ['OK_BRAIN_ID', 'brn_notes', GATEWAY_BRAIN_ID_HEADER],
] as const)(
  "a command carries its agent's brain from %s and the account of its chat as the full program does",
  async ([name, value, header]) => {
    const host = await runningHost(LISTED);
    const signInFile = join(host.home, 'chat-sign-in.json');
    writeFileSync(
      signInFile,
      JSON.stringify({ resource: 'https://x.test/mcp', token: 't', expiresAt: 1, accountId: 'a' }),
      { mode: 0o600 },
    );
    const outsideTheChat = await host.throughQuickPath(['exec', 'ls']);
    vi.stubEnv(name, value);
    vi.stubEnv('OK_CLOUD_SIGN_IN_FILE', signInFile);
    vi.stubEnv('OK_CONNECTION_ID', 'thread-1');

    const quick = await host.throughQuickPath(['exec', 'ls']);

    expect(quick).toEqual({
      run: await host.throughFullProgram(['exec', 'ls']),
      printedItself: true,
    });
    expect(quick.run.requests).toMatchObject([{ headers: { [header]: value } }]);
    if (process.platform !== 'win32')
      expect(quick.run.requests[0]?.headers.authorization).not.toBe(
        outsideTheChat.run.requests[0]?.headers.authorization,
      );
  },
);

test('text on standard input is sent once and as the full program sends it', async () => {
  const wrote = answersWith({
    stdout: '',
    exitCode: 0,
    cwd: '/brain',
    wrote: [{ path: '/brain/a.md', op: 'create', bytes: 7 }],
  });
  const host = await runningHost(wrote);
  const argv = ['exec', '-i', 'cat > a.md'];

  const quick = await host.throughQuickPath(argv, "it's ä\n");

  expect(quick).toEqual({
    run: await host.throughFullProgram(argv, "it's ä\n"),
    printedItself: true,
  });
  expect(quick.run.requests).toMatchObject([
    { body: { params: { arguments: { stdin: "it's ä\n" } } } },
  ]);
});

test('text that is not UTF-8 is refused with the message of the full program, before anything is sent', async () => {
  const host = await runningHost(LISTED);
  const argv = ['exec', '-i', 'cat > a.md'];
  expect(await host.throughQuickPath(argv, 'a\0b')).toEqual({
    run: await host.throughFullProgram(argv, 'a\0b'),
    printedItself: false,
  });
  expect(host.requests).toEqual([]);
});

test.for([
  [
    'refuses the command',
    answersWith(
      {
        stdout: '',
        exitCode: 1,
        cwd: '/brain',
        error: { code: 'brain-changed', message: 'Read it again.' },
      },
      { isError: true },
    ),
  ],
  [
    'names no reachable brain',
    answersWith({ error: { code: 'unknown-brain', message: 'No brain.' } }, { isError: true }),
  ],
  [
    'read a binary file',
    answersWith({
      stdout: '',
      exitCode: 0,
      cwd: '/brain',
      filesRead: [{ path: '/brain/a.png', downloadError: 'gone' }],
    }),
  ],
  [
    'finds several brains of that name',
    answersWith(
      { error: { code: 'ambiguous-brain', message: 'Use a/notes or b/notes.' } },
      { isError: true },
    ),
  ],
  [
    'asks for a newer version',
    answersWith(
      { error: { code: 'client-outdated', message: 'Update.', status: 426 } },
      { isError: true },
    ),
  ],
  [
    'needs a sign-in',
    answersWith(
      { error: { code: 'cloud-sign-in-required', message: 'Sign in.', retryable: false } },
      { isError: true },
    ),
  ],
  ['marks the answer as failed', answersWith({ stdout: '', exitCode: 0 }, { isError: true })],
  ['fails', { status: 500, body: { error: { message: 'Broken.' } } }],
  ['refuses the token', { status: 401, body: {} }],
  ['answers with something else', { body: { ready: true } }],
  ['breaks off', { breaksOff: true }],
] as const)(
  'when the host %s, the full program reports it and the command is not sent again',
  async ([_, answer]) => {
    const host = await runningHost(answer);

    const quick = await host.throughQuickPath(['exec', 'rm a.md']);

    expect(quick).toEqual({
      run: await host.throughFullProgram(['exec', 'rm a.md']),
      printedItself: false,
    });
    expect(quick.run.requests).toHaveLength(1);
  },
);

test('a host that is ending and ran nothing gets the command once more from the full program', async () => {
  const ending: Answer = {
    status: 503,
    body: { error: { message: 'Ending.', data: { code: 'host-ending', appliedNothing: true } } },
  };
  const host = await runningHost((call) => (call === 1 ? ending : LISTED));
  const argv = ['exec', '-i', 'cat > a.md'];

  const quick = await host.throughQuickPath(argv, 'kept\n');

  expect(quick).toEqual({
    run: await host.throughFullProgram(argv, 'kept\n'),
    printedItself: false,
  });
  expect(quick.run).toMatchObject({ code: 0, out: 'a.md\n' });
  const kept = { body: { params: { arguments: { stdin: 'kept\n' } } } };
  expect(quick.run.requests).toMatchObject([kept, kept]);
});

test('a host that stops before the request arrives is reported with nothing lost', async () => {
  const host = await runningHost(LISTED);
  await host.stopAnswering();
  const argv = ['exec', '-i', 'cat > a.md'];

  const quick = await host.throughQuickPath(argv, 'kept\n');

  expect(quick).toEqual({
    run: await host.throughFullProgram(argv, 'kept\n'),
    printedItself: false,
  });
  expect(quick.run.code).not.toBe(0);
});

test.for([
  { name: 'runs on its own', served: true },
  { name: 'is not running', served: false },
])(
  "when the host goes away with the command and the brain's server $name, the command is not sent again and may have run",
  async ({ served }) => {
    const host = await runningHost({ goesAway: true });
    const stateRoot = join(host.home, DESKTOP_PRODUCTS.cloud.userHomeDirName);
    const brain = await createLocalFolderBrain('notes', { stateRoot });
    if (served) {
      const server = await startFolderBrainHost(brain, { stateRoot });
      onTestFinished(() => server.close());
    }

    const { run } = await host.throughQuickPath(['--brain', 'notes', 'exec', 'echo - >> log.md']);

    expect(run).toMatchObject({ code: 69, out: '' });
    expect(run.err).toContain('local-request-interrupted');
    expect(run.err).toContain('may already have run');
    expect(run.requests).toHaveLength(1);
    expect(existsSync(join(brain.contentRoot, 'log.md'))).toBe(false);
  },
);

test('when the full program cannot report the outcome of a sent command, the short path says that it may have run', async () => {
  const host = await runningHost({ breaksOff: true });
  const plain = readPlainExec(['exec', 'rm a.md']);
  assert.isDefined(plain);
  const io = { out: vi.fn(), err: vi.fn() };
  const started = await quickExec(plain, io);
  assert(typeof started === 'object');
  expect(started.sent?.unreported(new Error('Cannot find module brain-cli.mjs'))).toBe(69);
  expect(String(io.err.mock.calls)).toMatch(
    /local-request-interrupted: .*Cannot find module brain-cli\.mjs.*may already have run/,
  );
  expect(host.requests).toHaveLength(1);
});

test('a machine ID that cannot be read leaves the command to the full program', async () => {
  const host = await runningHost(LISTED);
  const file = join(host.home, '.openknowledge', 'machine-id');
  rmSync(file);
  mkdirSync(file);
  const quick = await host.throughQuickPath(['exec', 'ls']);
  expect(quick.printedItself).toBe(false);
  expect(quick.run).toMatchObject({ code: 0, out: 'a.md\n' });
  expect(quick.run.requests).toHaveLength(1);
});

test('a listener left on the address of a host that ended while text was still coming in gets neither text nor token', async () => {
  const host = await runningHost(LISTED);
  const slow = Readable.from(
    (async function* () {
      await host.leave();
      yield Buffer.from('kept');
    })(),
  );
  const spy = vi.spyOn(process, 'stdin', 'get').mockReturnValue(slow as typeof process.stdin);
  onTestFinished(() => spy.mockRestore());
  const plain = readPlainExec(['exec', '-i', 'cat > a.md']);
  assert.isDefined(plain);

  const started = await quickExec(plain, { out: vi.fn(), err: vi.fn() });

  assert(typeof started === 'object');
  expect(started.sent).toBeUndefined();
  expect(host.requests).toEqual([]);
  expect(String(await Readable.from(started.stdin).toArray())).toBe('kept');
});

test.for([
  ['HTTP_PROXY', 'http://proxy.example.com:8080'],
  ['https_proxy', 'http://proxy.example.com:8080'],
  ['OK_PROJECT', 'notes'],
  ['OK_CLOUD_ORIGIN', 'https://cloud.example.com'],
  ['OK_NO_BACKGROUND_HOST', '1'],
] as const)('with %s set, nothing is sent before the full program loads', async ([name, value]) => {
  const host = await runningHost(LISTED);
  vi.stubEnv(name, value);
  const plain = readPlainExec(['exec', 'ls']);
  assert.isDefined(plain);
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await quickExec(plain, io)).toBeUndefined();
  expect(host.requests).toEqual([]);
  expect(io.out).not.toHaveBeenCalled();
});

test('without a running host nothing is sent before the full program loads', async () => {
  const hostHome = createHostHome();
  onTestFinished(() => hostHome.remove());
  vi.stubEnv('HOME', hostHome.home);
  const plain = readPlainExec(['exec', 'ls']);
  assert.isDefined(plain);
  const started = await quickExec(plain, { out: vi.fn(), err: vi.fn() });
  assert(typeof started === 'object');
  expect(started.sent).toBeUndefined();
});
