import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { buildMinidump } from '../../../src/main/minidump.test-helper.ts';
import {
  appCrashDumpsSince,
  type CrashDumpTestInfo,
  type CrashDumpWatch,
  collectAppCrashDumps,
  crashDumpWatchFor,
  failIfEarlierAttemptFoundCrashDump,
} from './crash-dumps';

const QUIT_REQUESTED_AT_MS = Date.parse('2026-09-22T15:30:19.277Z');
const DARWIN_SIMULATED_DUMP = 0x4350_7378;
const FOREIGN_MODULE = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface CrashpadFixture {
  crashDumps: string;
  mainModule: string;
  watch(platform?: NodeJS.Platform): CrashDumpWatch;
  writeDump(relativePath: string, bytes: Buffer, mtimeMs: number): string;
}

function crashpadFixture(executable: (bundleRoot: string) => string): CrashpadFixture {
  const root = tmpDir('ok-crash-dumps-');
  const crashDumps = join(root, 'electron-userdata', 'Crashpad');
  mkdirSync(crashDumps, { recursive: true });
  const mainModule = executable(join(root, 'electron-dist'));
  return {
    crashDumps,
    mainModule,
    watch: (platform = 'win32') => crashDumpWatchFor(crashDumps, mainModule, platform),
    writeDump(relativePath, bytes, mtimeMs) {
      const path = join(crashDumps, relativePath);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, bytes);
      utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
      return path;
    },
  };
}

function windowsFixture(): CrashpadFixture {
  return crashpadFixture((bundleRoot) => join(bundleRoot, 'electron.exe'));
}

describe('which dumps count against the quit', () => {
  test('a new dump from the app counts; an earlier one and another app’s do not', () => {
    const fixture = windowsFixture();
    fixture.writeDump(
      'reports/old.dmp',
      buildMinidump([fixture.mainModule]),
      QUIT_REQUESTED_AT_MS - 60_000,
    );
    const watch = fixture.watch();
    const owned = fixture.writeDump(
      'reports/new.dmp',
      buildMinidump([fixture.mainModule]),
      QUIT_REQUESTED_AT_MS + 10,
    );
    fixture.writeDump(
      'reports/foreign.dmp',
      buildMinidump([FOREIGN_MODULE]),
      QUIT_REQUESTED_AT_MS + 20,
    );

    expect(appCrashDumpsSince(watch)).toEqual([owned]);
  });

  test('a dump whose main module cannot be read still counts as a crash from the app', () => {
    const fixture = windowsFixture();
    const watch = fixture.watch();
    const unreadable = fixture.writeDump(
      'reports/unknown.dmp',
      buildMinidump([fixture.mainModule], { nameByteLength: 3 }),
      QUIT_REQUESTED_AT_MS,
    );

    expect(appCrashDumpsSince(watch)).toEqual([unreadable]);
  });

  test('an earlier dump rewritten after the watch began counts again', () => {
    const fixture = windowsFixture();
    const path = fixture.writeDump(
      'reports/rewritten.dmp',
      buildMinidump([fixture.mainModule]),
      QUIT_REQUESTED_AT_MS - 60_000,
    );
    const watch = fixture.watch();
    utimesSync(path, new Date(QUIT_REQUESTED_AT_MS + 5), new Date(QUIT_REQUESTED_AT_MS + 5));

    expect(appCrashDumpsSince(watch)).toEqual([path]);
  });

  test('a macOS dump written without crashing does not count; one from a crash does', () => {
    const fixture = crashpadFixture((bundleRoot) =>
      join(bundleRoot, 'OpenKnowledge.app', 'Contents', 'MacOS', 'OpenKnowledge').replaceAll(
        '\\',
        '/',
      ),
    );
    const watch = fixture.watch('darwin');
    fixture.writeDump(
      'completed/simulated.dmp',
      buildMinidump([fixture.mainModule], { exceptionCode: DARWIN_SIMULATED_DUMP }),
      QUIT_REQUESTED_AT_MS,
    );
    const crashed = fixture.writeDump(
      'pending/crashed.dmp',
      buildMinidump([fixture.mainModule], { exceptionCode: 1 }),
      QUIT_REQUESTED_AT_MS + 1,
    );

    expect(appCrashDumpsSince(watch)).toEqual([crashed]);
  });

  test('a crash directory that never appeared holds no dump', () => {
    const fixture = windowsFixture();
    const watch = crashDumpWatchFor(
      join(fixture.crashDumps, 'never-created'),
      fixture.mainModule,
      'win32',
    );

    expect(appCrashDumpsSince(watch)).toEqual([]);
  });

  test('a crash directory that cannot be read fails the scan instead of reading as clean', () => {
    const fixture = windowsFixture();
    const watch = fixture.watch();
    rmSync(fixture.crashDumps, { recursive: true });
    writeFileSync(fixture.crashDumps, '');

    expect(() => appCrashDumpsSince(watch)).toThrow(/ENOTDIR/);
  });

  test('a dump whose metadata cannot be read fails the scan instead of being dropped', () => {
    const fixture = windowsFixture();
    const watch = fixture.watch();
    const reports = join(fixture.crashDumps, 'reports');
    mkdirSync(reports);
    symlinkSync(join(reports, 'loop.dmp'), join(reports, 'loop.dmp'));

    expect(() => appCrashDumpsSince(watch)).toThrow(/ELOOP/);
  });
});

describe('a crash dump found on one attempt of a test', () => {
  function attempt(testId: string, outputDir: string) {
    const attached: string[] = [];
    const info: CrashDumpTestInfo = {
      testId,
      project: { outputDir },
      attach: async (_name, options) => {
        attached.push(options?.path ?? '');
      },
    };
    return { attached, info };
  }

  async function quitThatCrashed(testId: string, outputDir: string) {
    const fixture = windowsFixture();
    const watch = fixture.watch();
    const dump = fixture.writeDump(
      'reports/app-crash.dmp',
      buildMinidump([fixture.mainModule]),
      QUIT_REQUESTED_AT_MS,
    );
    const { attached, info } = attempt(testId, outputDir);
    expect(await collectAppCrashDumps(watch, info)).toEqual(['app-crash.dmp']);
    expect(attached).toEqual([dump]);
  }

  test('is attached, and fails every later attempt of that test and of no other', async () => {
    const outputDir = tmpDir('ok-crash-attempts-');
    await quitThatCrashed('restart-test', outputDir);

    for (let later = 1; later <= 2; later += 1)
      expect(() =>
        failIfEarlierAttemptFoundCrashDump(attempt('restart-test', outputDir).info),
      ).toThrow('app-crash.dmp');
    expect(() =>
      failIfEarlierAttemptFoundCrashDump(attempt('another-test', outputDir).info),
    ).not.toThrow();
  });

  test('still fails later attempts when its record cannot be read', async () => {
    const outputDir = tmpDir('ok-crash-attempts-');
    await quitThatCrashed('restart-test', outputDir);
    const records = readdirSync(outputDir, { recursive: true, withFileTypes: true }).filter(
      (entry) => entry.isFile(),
    );
    expect(records).not.toEqual([]);
    for (const record of records) {
      const recordPath = join(record.parentPath, record.name);
      rmSync(recordPath);
      mkdirSync(recordPath);
    }

    expect(() =>
      failIfEarlierAttemptFoundCrashDump(attempt('restart-test', outputDir).info),
    ).toThrow(/EISDIR/);
  });

  test('a quit that left only another app’s dump attaches nothing and leaves later attempts free to pass', async () => {
    const fixture = windowsFixture();
    const watch = fixture.watch();
    fixture.writeDump('reports/foreign.dmp', buildMinidump([FOREIGN_MODULE]), QUIT_REQUESTED_AT_MS);
    const outputDir = tmpDir('ok-crash-attempts-');
    const { attached, info } = attempt('restart-test', outputDir);

    expect(await collectAppCrashDumps(watch, info)).toEqual([]);
    expect(attached).toEqual([]);
    expect(() => failIfEarlierAttemptFoundCrashDump(info)).not.toThrow();
  });
});
