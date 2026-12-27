import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, type TestContext, test } from 'vitest';
import { logsCurrentPath } from './telemetry-file-sink.ts';

const PRIMITIVE = new URL('./polled-path-watcher.ts', import.meta.url).href;
const LOGGER = new URL('./logger.ts', import.meta.url).href;

const WATCHER_WITH_A_THROWING_ON_ERROR = `
const [primitive, dir, logger, listFailure] = process.argv.slice(1);
const { startPolledPathWatcher } = await import(primitive);
const { loggerFactory } = await import(logger);
const { writeFileSync } = await import('node:fs');
const { join } = await import('node:path');
loggerFactory.configure({ pinoConfig: { fileSink: { projectDir: dir, maxBytes: 1_000_000 } } });
const watched = join(dir, 'watched.txt');
const unstatable = join(dir, 'x'.repeat(300));
writeFileSync(watched, 'before');
const listPathsFailure = () => {
  const err = new Error('listPaths failed');
  if (listFailure === 'unserializable') {
    Object.defineProperty(err, 'detail', {
      enumerable: true,
      get() {
        throw new Error('detail cannot be read');
      },
    });
  }
  return err;
};
let phase = 'starting';
const say = (line) => process.stdout.write(line + '\\n');
const stop = await startPolledPathWatcher({
  listPaths: async () => {
    if (phase === 'list-failing') throw listPathsFailure();
    return phase === 'path-failing' ? [watched, unstatable] : [watched];
  },
  onEvent: (event, path) => {
    if (phase !== 'editing' || event !== 'change' || path !== watched) return;
    say('edit-delivered');
    void stop().then(() => loggerFactory.flushAllFileSinks());
  },
  onError: (err, path) => {
    if (phase === 'path-failing' && path === unstatable) {
      say('path-error-reported ' + err.code);
      phase = 'list-failing';
    } else if (phase === 'list-failing' && path === undefined) {
      say('list-error-reported ' + err.message);
      phase = 'editing';
      writeFileSync(watched, 'after, and longer');
    }
    throw new Error('onError threw');
  },
});
phase = 'path-failing';
say('started');
`;

const WATCHER_OF_A_FILE_STAMPED_AHEAD = `
const [primitive, dir, stampsAhead] = process.argv.slice(1);
const fs = await import('node:fs');
const { syncBuiltinESMExports } = await import('node:module');
const { join } = await import('node:path');
const DAY_MS = 86_400_000;
const DAY_NS = 86_400_000_000_000n;
const NS_PER_S = 1_000_000_000n;
const SAMPLES = 30;
const watched = join(dir, 'watched.txt');
let reads = 0;
const readFile = fs.promises.readFile;
fs.promises.readFile = function (path, ...rest) {
  if (String(path) === watched) reads += 1;
  return Reflect.apply(readFile, this, [path, ...rest]);
};
if (stampsAhead === 'mtime and ctime') {
  const stat = fs.promises.stat;
  fs.promises.stat = async function (path, ...rest) {
    const stats = await Reflect.apply(stat, this, [path, ...rest]);
    if (String(path) === watched && typeof stats.ctimeNs === 'bigint') {
      Object.assign(stats, { mtimeNs: stats.mtimeNs + DAY_NS, ctimeNs: stats.ctimeNs + DAY_NS });
    }
    return stats;
  };
}
syncBuiltinESMExports();
const { startPolledPathWatcher } = await import(primitive);
fs.writeFileSync(watched, 'before');
if (stampsAhead === 'mtime') {
  const ahead = new Date(Date.now() + DAY_MS);
  fs.utimesSync(watched, ahead, ahead);
}
const stamped = await fs.promises.stat(watched, { bigint: true });
const nowNs = BigInt(Date.now()) * 1_000_000n;
const readsAtSample = [];
const events = [];
let revision = 0;
const stop = await startPolledPathWatcher({
  listPaths: async () => {
    readsAtSample.push(reads);
    if (readsAtSample.length === SAMPLES + 1 || readsAtSample.length === SAMPLES + 6) {
      fs.writeFileSync(watched, revision === 0 ? 'BEFORE' : 'before');
      revision += 1;
    }
    return [watched];
  },
  onEvent: (event, path) => {
    events.push({ event, path, revision });
    if (revision === 2) void stop();
  },
  onError: (err) => {
    process.stderr.write(String(err) + '\\n');
    process.exitCode = 1;
  },
});
process.once('beforeExit', () => {
  process.stdout.write(JSON.stringify({
    mtimeAheadOfNowS: Number((stamped.mtimeNs - nowNs) / NS_PER_S),
    ctimeAheadOfNowS: Number((stamped.ctimeNs - nowNs) / NS_PER_S),
    mtimeAheadOfCtimeS: Number((stamped.mtimeNs - stamped.ctimeNs) / NS_PER_S),
    readsInEarlySamples: readsAtSample[6] - readsAtSample[1],
    readsInLateSamples: readsAtSample[SAMPLES] - readsAtSample[SAMPLES - 5],
    events,
  }) + '\\n');
});
`;

type ListFailure = 'serializable' | 'unserializable';

type StampsAhead = 'mtime' | 'mtime and ctime';

interface StampedAheadReport {
  events: { event: string; path: string; revision: number }[];
  ctimeAheadOfNowS: number;
  mtimeAheadOfNowS: number;
  mtimeAheadOfCtimeS: number;
  readsInEarlySamples: number;
  readsInLateSamples: number;
}

interface LoggedError {
  code?: string;
  message?: string;
}

interface PrimitiveLogRecord {
  name?: string;
  path?: string;
  err?: LoggedError;
  error?: LoggedError;
}

async function runChild(
  { onTestFinished, expect }: TestContext,
  script: string,
  ...args: string[]
) {
  const dir = mkdtempSync(join(tmpdir(), 'ok-polled-watcher-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const ownedScript = `process.stdin.once('end', () => process.exit(1)).resume().unref();\n${script}`;
  const child = spawn(
    process.execPath,
    [
      '--conditions=@inkeep/source',
      '--input-type=module',
      '--eval',
      ownedScript,
      PRIMITIVE,
      dir,
      ...args,
    ],
    {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OK_CONSOLE_LEVEL: 'silent',
        OK_FILE_LEVEL: 'trace',
      },
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.once('error', (error) => {
    stderr += error.message;
  });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  onTestFinished(async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    await closed;
  });
  expect(await closed, `the watcher process exit code; stderr: ${stderr}`).toBe(0);
  return { dir, home, stdout: stdout.split('\n').filter(Boolean), stderr };
}

async function watchAFileStampedAhead(context: TestContext, stampsAhead: StampsAhead) {
  const { expect } = context;
  const { dir, stdout, stderr } = await runChild(
    context,
    WATCHER_OF_A_FILE_STAMPED_AHEAD,
    stampsAhead,
  );
  expect(stdout, `expected one watcher report; stderr: ${stderr}`).toHaveLength(1);
  const report: StampedAheadReport = JSON.parse(stdout.join(''));
  const path = join(dir, 'watched.txt');
  expect(report.events).toEqual([
    { event: 'change', path, revision: 1 },
    { event: 'change', path, revision: 2 },
  ]);
  expect(
    report.mtimeAheadOfNowS,
    'seconds the modification time lies ahead of the host clock',
  ).toBeGreaterThan(3);
  return report;
}

function primitiveLogRecords(logPath: string): PrimitiveLogRecord[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line): PrimitiveLogRecord => JSON.parse(line))
    .filter((record) => record.name === 'polled-path-watcher');
}

describe('startPolledPathWatcher when its onError callback throws', () => {
  test.for<[string, ListFailure]>([
    ['a failing path and a failing listPaths', 'serializable'],
    ['a failing path and a failing listPaths whose error cannot be serialized', 'unserializable'],
  ])('keeps the process alive and keeps polling through %s', async ([, listFailure], context) => {
    const { expect } = context;
    const { dir, home, stdout, stderr } = await runChild(
      context,
      WATCHER_WITH_A_THROWING_ON_ERROR,
      LOGGER,
      listFailure,
    );

    expect(
      stdout,
      `the watcher process must report both errors and then deliver the later edit; stderr: ${stderr}`,
    ).toEqual([
      'started',
      'path-error-reported ENAMETOOLONG',
      'list-error-reported listPaths failed',
      'edit-delivered',
    ]);
    if (listFailure !== 'serializable') return;

    const logPath = logsCurrentPath(dir, home);
    expect(
      primitiveLogRecords(logPath).map(({ err, error, path }) => ({
        reported: err?.code ?? err?.message,
        path,
        thrown: error?.message,
      })),
      `the records the primitive wrote to ${logPath}`,
    ).toEqual([
      { reported: 'ENAMETOOLONG', path: join(dir, 'x'.repeat(300)), thrown: 'onError threw' },
      { reported: 'listPaths failed', path: undefined, thrown: 'onError threw' },
    ]);
  });
});

describe('startPolledPathWatcher on a file whose timestamps lie ahead of the host clock', () => {
  test.concurrent('stops reading the file once its change time is past the timestamp bound when only its modification time was set ahead, and still reports a later same-size rewrite', async (context) => {
    const { expect } = context;
    const report = await watchAFileStampedAhead(context, 'mtime');

    expect(
      report.mtimeAheadOfCtimeS,
      'seconds the modification time lies ahead of the change time',
    ).toBeGreaterThan(3);
    expect(
      report.readsInEarlySamples,
      "reads of the file in samples 1-5, inside the change time's bound",
    ).toBeGreaterThan(0);
    expect(
      report.readsInLateSamples,
      "reads of the file in samples 25-29, past the change time's bound",
    ).toBe(0);
  });

  test.concurrent('keeps reading the file while its change time lies ahead as well (both timestamps modelled a day ahead at the stat seam)', async (context) => {
    const { expect } = context;
    const report = await watchAFileStampedAhead(context, 'mtime and ctime');

    expect(
      report.ctimeAheadOfNowS,
      'seconds the change time lies ahead of the host clock',
    ).toBeGreaterThan(3);
    expect(report.readsInLateSamples, 'reads of the file in samples 25-29').toBeGreaterThan(0);
  });
});
