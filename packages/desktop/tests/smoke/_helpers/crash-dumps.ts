import {
  type Dirent,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ElectronApplication, TestInfo } from '@playwright/test';
import { appBundleRootFromExecutable } from '../../../src/main/bundle-paths.ts';
import {
  classifyMinidumpCrashKind,
  classifyMinidumpOwnership,
} from '../../../src/main/minidump-ownership.ts';

const DUMP_SCAN_DEPTH = 4;

export interface CrashDumpWatch {
  dir: string;
  appBundleRoot: string;
  platform: NodeJS.Platform;
  baseline: ReadonlyMap<string, number>;
}

type CrashDumpAttemptInfo = Pick<TestInfo, 'testId'> & {
  project: Pick<TestInfo['project'], 'outputDir'>;
};

export type CrashDumpTestInfo = Pick<TestInfo, 'attach'> & CrashDumpAttemptInfo;

function earlierAttemptRecord(testInfo: CrashDumpAttemptInfo): string {
  return join(testInfo.project.outputDir, 'crash-dumps-found', `${testInfo.testId}.txt`);
}

export function failIfEarlierAttemptFoundCrashDump(testInfo: CrashDumpAttemptInfo): void {
  let recorded: string;
  try {
    recorded = readFileSync(earlierAttemptRecord(testInfo), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(
    `an earlier attempt of this test found a crash dump from the app, so no retry of it can pass: ${recorded}`,
  );
}

function listCrashDumpFiles(dir: string, depth: number, out: Map<string, number>): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) listCrashDumpFiles(entryPath, depth - 1, out);
      continue;
    }
    if (!entry.name.toLowerCase().endsWith('.dmp')) continue;
    try {
      out.set(entryPath, statSync(entryPath).mtimeMs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function crashDumpFiles(dir: string): Map<string, number> {
  const out = new Map<string, number>();
  listCrashDumpFiles(dir, DUMP_SCAN_DEPTH, out);
  return out;
}

export function crashDumpWatchFor(
  dir: string,
  executablePath: string,
  platform: NodeJS.Platform = process.platform,
): CrashDumpWatch {
  return {
    dir,
    appBundleRoot: appBundleRootFromExecutable(executablePath, platform),
    platform,
    baseline: crashDumpFiles(dir),
  };
}

export async function watchCrashDumps(app: ElectronApplication): Promise<CrashDumpWatch> {
  const paths = await app.evaluate(({ app: electronApp }) => ({
    crashDumps: electronApp.getPath('crashDumps'),
    executable: electronApp.getPath('exe'),
  }));
  return crashDumpWatchFor(paths.crashDumps, paths.executable);
}

export async function appProcessIds(app: ElectronApplication): Promise<number[]> {
  return app.evaluate(({ app: electronApp }) =>
    electronApp.getAppMetrics().map((metric) => metric.pid),
  );
}

export function appCrashDumpsSince(watch: CrashDumpWatch): string[] {
  return [...crashDumpFiles(watch.dir)]
    .filter(([path, mtimeMs]) => (watch.baseline.get(path) ?? Number.NEGATIVE_INFINITY) < mtimeMs)
    .map(([path]) => path)
    .filter((path) => {
      const ownership = classifyMinidumpOwnership(path, watch.appBundleRoot);
      if (ownership === 'foreign') return false;
      return (
        ownership === 'unknown' || classifyMinidumpCrashKind(path, watch.platform) !== 'non-crash'
      );
    });
}

export async function collectAppCrashDumps(
  watch: CrashDumpWatch,
  testInfo: CrashDumpTestInfo,
): Promise<string[]> {
  const dumps = appCrashDumpsSince(watch);
  const names = dumps.map((path) => basename(path));
  if (names.length > 0) {
    const record = earlierAttemptRecord(testInfo);
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, names.join(', '));
  }
  for (const path of dumps) {
    await testInfo.attach(basename(path), { path, contentType: 'application/octet-stream' });
  }
  return names;
}
