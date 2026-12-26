import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { flushDesktopLogger, getLogger, getRootDesktopLogger } from './desktop-logger.ts';

describe('a process that exits in the same tick it first logs', () => {
  test('exits cleanly and the line reaches the log file', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-desktop-logs-exit-'));
    const loggerUrl = pathToFileURL(join(import.meta.dirname, 'desktop-logger.ts')).href;
    const { OPENKNOWLEDGE_CHANNEL: _channel, ...inheritedEnv } = process.env;
    try {
      const child = spawnSync(
        process.execPath,
        [
          '--conditions=development',
          '--input-type=module',
          '-e',
          `const { getLogger } = await import(${JSON.stringify(loggerUrl)});
           getLogger('exit-probe').info({}, 'logged before exit');
           process.exit(0);`,
        ],
        {
          encoding: 'utf-8',
          timeout: 20_000,
          env: {
            ...inheritedEnv,
            HOME: home,
            USERPROFILE: home,
            NODE_ENV: 'production',
            OK_LOG_LEVEL: 'info',
          },
        },
      );
      expect(child.stderr).not.toContain('sonic boom is not ready yet');
      expect(child.status, `signal=${child.signal}\n${child.stderr}`).toBe(0);
      const logFiles = readdirSync(home, { recursive: true, encoding: 'utf-8' }).filter((f) =>
        /desktop\.\d{4}-\d{2}-\d{2}\.log$/.test(f),
      );
      expect(logFiles).toHaveLength(1);
      expect(readFileSync(join(home, logFiles[0] as string), 'utf-8')).toContain(
        'logged before exit',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

function logsOfTodayAndTomorrow(logs: string): string[] {
  mkdirSync(logs, { recursive: true });
  return [Date.now(), Date.now() + 24 * 60 * 60 * 1000].map((day) =>
    join(logs, `desktop.${new Date(day).toISOString().slice(0, 10)}.log`),
  );
}

function logOnAFullDisk(logs: string): void {
  for (const log of logsOfTodayAndTomorrow(logs)) symlinkSync('/dev/full', log);
}

function noLogFile(logs: string): void {
  for (const log of logsOfTodayAndTomorrow(logs)) mkdirSync(log);
}

function noLogsFolder(logs: string): void {
  mkdirSync(dirname(logs), { recursive: true });
  writeFileSync(logs, 'a file where the logs folder belongs');
}

const WINDOWS_OPENS_FOLDERS = process.platform === 'win32';

test.for([
  { log: 'is on a full disk', arrange: logOnAFullDisk, drops: 1 },
  { log: 'cannot be created', arrange: noLogFile, drops: WINDOWS_OPENS_FOLDERS ? 1 : 0 },
  { log: 'has no folder', arrange: noLogsFolder, drops: 0 },
])(
  'a process whose log $log goes on, keeps no more than a bounded backlog, and still flushes and exits',
  { timeout: 30_000 },
  ({ arrange, drops }, { skip }) => {
    skip(arrange === logOnAFullDisk && !existsSync('/dev/full'), 'needs /dev/full');
    const home = mkdtempSync(join(tmpdir(), 'ok-desktop-logs-unwritable-'));
    arrange(join(home, '.openknowledge', 'logs'));
    const loggerUrl = pathToFileURL(join(import.meta.dirname, 'desktop-logger.ts')).href;
    try {
      const child = spawnSync(
        process.execPath,
        [
          '--conditions=development',
          '--input-type=module',
          '-e',
          `const { default: pino } = await import('pino');
           const { flushDesktopLogger, getLogger, getRootDesktopLogger } =
             await import(${JSON.stringify(loggerUrl)});
           let drops = 0;
           getRootDesktopLogger()[pino.symbols.streamSym].on?.('drop', () => { drops += 1; });
           getLogger('full-disk').info({}, 'first line');
           setTimeout(() => {
             for (const line of ['a', 'b']) getLogger('full-disk').info({}, line.repeat(600_000));
             flushDesktopLogger();
             process.stdout.write('went on, drops: ' + drops);
           }, 50);`,
        ],
        {
          cwd: import.meta.dirname,
          encoding: 'utf-8',
          timeout: 20_000,
          killSignal: 'SIGKILL',
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            NODE_ENV: 'production',
            OPENKNOWLEDGE_CHANNEL: 'stable',
            OPENKNOWLEDGE_LOG_LEVEL: 'info',
          },
        },
      );
      expect(child.stdout, `signal=${child.signal}\n${child.stderr}`).toBe(
        `went on, drops: ${drops}`,
      );
      expect(child.status, child.stderr).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('the log goes on once a full disk has space again', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-desktop-logs-space-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  vi.stubEnv('OPENKNOWLEDGE_LOG_LEVEL', 'info');
  vi.resetModules();
  const { getLogger: freshLogger, getRootDesktopLogger: freshRoot } = await import(
    './desktop-logger.ts'
  );
  const log = freshLogger('space-again');
  const fullDisk = vi.spyOn(fs, 'writeSync');
  onTestFinished(async () => {
    fullDisk.mockRestore();
    const stream = (
      freshRoot() as unknown as Record<symbol, NodeJS.EventEmitter & { end(): void }>
    )[pino.symbols.streamSym];
    const closed = once(stream, 'close');
    stream.end();
    await closed;
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(home, { recursive: true, force: true });
  });

  fullDisk.mockImplementation(() => {
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  });
  for (const size of [10_000, 100, 1])
    for (let line = 0; line < 200; line += 1) log.info({}, 'x'.repeat(size));
  const [file = ''] = readdirSync(join(home, '.openknowledge', 'logs'));
  const written = () => readFileSync(join(home, '.openknowledge', 'logs', file), 'utf-8');
  expect(written()).toBe('');
  fullDisk.mockRestore();
  for (const line of ['noticed', 'after']) log.info({}, line);
  expect(written()).toContain('x'.repeat(10_000));
  expect(written()).toMatch(/"msg":"after"\}\n$/);
});

describe('flushDesktopLogger', () => {
  test('does not throw when called before any logging has initialized the destination', () => {
    expect(() => flushDesktopLogger()).not.toThrow();
  });

  test('does not throw after the destination has been initialized by a log call', () => {
    getLogger('test-flush').info({}, 'init destination');
    expect(() => flushDesktopLogger()).not.toThrow();
    expect(() => flushDesktopLogger()).not.toThrow();
  });
});

describe('error serialization (what the raw-err discipline buys)', () => {
  test("this package's root logger binds the stack-preserving serializer on both err keys", () => {
    const serializers = (
      getRootDesktopLogger() as unknown as Record<symbol, Record<string, unknown>>
    )[pino.symbols.serializersSym];
    for (const key of ['err', 'error'] as const) {
      const serializer = serializers?.[key];
      expect(serializer).toBe(pino.stdSerializers.err);
      const rendered = (serializer as (e: Error) => { message?: string; stack?: string })(
        new Error('boom-probe'),
      );
      expect(rendered.message).toBe('boom-probe');
      expect(rendered.stack ?? '').toContain('boom-probe');
    }
  });
});

describe('logs dir per channel', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  test('importing under an unsupported OPENKNOWLEDGE_CHANNEL does not throw', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'bogus');
    vi.resetModules();
    await expect(import('./desktop-logger.ts')).resolves.toBeDefined();
  });

  test('Beta writes logs under ~/.openknowledge-beta/logs, not ~/.openknowledge/logs', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-desktop-logs-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    vi.resetModules();
    try {
      const { getRootDesktopLogger } = await import('./desktop-logger.ts');
      const stream = (
        getRootDesktopLogger() as unknown as Record<symbol, NodeJS.EventEmitter & { end(): void }>
      )[pino.symbols.streamSym];
      const closed = once(stream, 'close');
      stream.end();
      await closed;
      expect(existsSync(join(home, '.openknowledge-beta', 'logs'))).toBe(true);
      expect(existsSync(join(home, '.openknowledge', 'logs'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
