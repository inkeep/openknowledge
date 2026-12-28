import { type Dirent, readFileSync, realpathSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import {
  compileIgnoreFile,
  NonRegularIgnoreFileError,
  readFolderIgnoreFile,
} from '@inkeep/openknowledge-server';
import { z } from 'zod';
import {
  type AssetHold,
  cloudNameFold,
  type HoldReason,
  type PathFold,
  pathFold,
} from './asset-model.ts';
import { CustodyIntegrityError } from './custody-errors.ts';
import { isMissingEntry } from './errno.ts';
import { messageOf } from './error-message.ts';
import { toPosix } from './folder-escape.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';

export const LOCAL_ONLY_FILE = 'local-only.json';

const ACKNOWLEDGED_REASONS: ReadonlySet<HoldReason> = new Set([
  'too-large',
  'unsupported-file',
  'empty-file',
]);

const LocalOnlyListSchema = z.looseObject({
  version: z.literal(1),
  files: z.array(z.unknown()).optional(),
  kept: z.array(z.string()).optional(),
  movedTwins: z.array(z.string()).optional(),
  ignoreFiles: z.array(z.object({ directory: z.string(), content: z.string() })).optional(),
  leftOut: z.array(z.string()).optional(),
});

type LocalOnlyList = z.infer<typeof LocalOnlyListSchema>;
type RetainedIgnoreFile = NonNullable<LocalOnlyList['ignoreFiles']>[number];

interface LocalOnlyFile {
  readonly relPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string | null;
}

export interface LocalOnlyFiles {
  retainIgnoreFile(folder: string, relPath: string): void;
  ignoreFile(folder: string, directory: string): string | undefined;
  beginScan(folder: string):
    | {
        observe(directory: string, entries: readonly Dirent[]): void;
        skipped(directory: string): void;
        finish(): void;
      }
    | undefined;
  noteLeftOut(relPaths: readonly string[]): void;
  leftOut(relPath: string): boolean;
  forgetLeftOut(relPath: string): void;
  covers(hold: AssetHold): boolean;
  keeps(relPath: string): boolean;
}

export function writeLocalOnlyFiles(
  stateDir: string,
  kept: readonly string[],
  moved: readonly { readonly relPath: string }[],
): void {
  const keptNames = new Set(kept.map(cloudNameFold));
  const keptPaths = new Set(kept.map(pathFold));
  const movedTwins = moved
    .filter(
      ({ relPath }) => keptNames.has(cloudNameFold(relPath)) && !keptPaths.has(pathFold(relPath)),
    )
    .map(({ relPath }) => relPath);
  atomicWriteFileSync(
    join(stateDir, LOCAL_ONLY_FILE),
    `${JSON.stringify({ version: 1, files: [], kept, movedTwins }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

function parseEntry(value: unknown): LocalOnlyFile | null {
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.relPath !== 'string' || entry.relPath.length === 0) return null;
  if (typeof entry.size !== 'number' || typeof entry.mtimeMs !== 'number') return null;
  if (entry.sha256 !== null && typeof entry.sha256 !== 'string') return null;
  return {
    relPath: entry.relPath,
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    sha256: entry.sha256,
  };
}

export function isIgnoreFile(relPath: string): boolean {
  return posix.basename(relPath).toLowerCase() === '.gitignore';
}

export function isWithin(directory: string, path: string): boolean {
  return directory === '' || path === directory || path.startsWith(`${directory}/`);
}

function rulesOf(directory: string): string | null {
  try {
    return readFolderIgnoreFile(directory);
  } catch (err) {
    if (err instanceof NonRegularIgnoreFileError) return null;
    throw err;
  }
}

function hasRules(directory: string): boolean {
  try {
    return readFolderIgnoreFile(directory) !== null;
  } catch {
    return false;
  }
}

function readList(file: string): LocalOnlyList {
  let text: string;
  try {
    text = readFileSync(file, 'utf-8');
  } catch (err) {
    if (isMissingEntry(err)) return { version: 1, files: [] };
    throw err;
  }
  try {
    return LocalOnlyListSchema.parse(JSON.parse(text));
  } catch (err) {
    throw new CustodyIntegrityError(`${file} cannot be read: ${messageOf(err)}`);
  }
}

export function readLocalOnlyFiles(
  stateDir: string,
  logger: DaemonLogger = getDaemonLogger('local-only-files'),
): LocalOnlyFiles {
  const file = join(stateDir, LOCAL_ONLY_FILE);
  let list = readList(file);
  let retained: ReadonlyMap<string, RetainedIgnoreFile> = new Map(
    list.ignoreFiles?.map((ignoreFile) => [ignoreFile.directory, ignoreFile]),
  );
  const leftOut = new Set(list.leftOut?.map(pathFold));
  const byFold = new Map<PathFold, LocalOnlyFile>();
  const kept = new Set<string>();
  for (const raw of list.files ?? []) {
    const entry = parseEntry(raw);
    if (entry === null) continue;
    byFold.set(pathFold(entry.relPath), entry);
    kept.add(cloudNameFold(entry.relPath));
  }
  for (const relPath of list.kept ?? []) if (relPath.length > 0) kept.add(cloudNameFold(relPath));
  const movedTwins = new Set((list.movedTwins ?? []).map(pathFold));
  const save = (change: Pick<LocalOnlyList, 'ignoreFiles' | 'leftOut'>) => {
    const next = { ...list, ...change };
    atomicWriteFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flush: true });
    list = next;
  };
  const retain = (next: ReadonlyMap<string, RetainedIgnoreFile>) => {
    save({ ignoreFiles: [...next.values()] });
    retained = next;
  };
  return {
    retainIgnoreFile(folder, relPath) {
      if (!isIgnoreFile(relPath)) return;
      const absolute = join(folder, posix.dirname(relPath));
      const content = rulesOf(absolute);
      if (content === null) return;
      const directory = toPosix(
        relative(realpathSync.native(folder), realpathSync.native(absolute)),
      );
      retain(new Map(retained).set(directory, { directory, content }));
      logger.info(
        { folder: directory },
        'the ignore rules of a folder stay in force at its old place',
      );
    },
    ignoreFile(folder, directory) {
      if (retained.size === 0) return undefined;
      return retained.get(toPosix(relative(folder, directory)))?.content;
    },
    beginScan(folder) {
      if (retained.size === 0) return undefined;
      const pending = new Map(
        [...retained].map(([dir, ignoreFile]) => [
          dir,
          { ignoreFile, matches: compileIgnoreFile(ignoreFile.content, dir) },
        ]),
      );
      const replaced = new Set<string>();
      return {
        observe(directory, entries) {
          if (pending.has(directory) && hasRules(join(folder, directory))) replaced.add(directory);
          for (const [dir, { matches }] of pending) {
            if (replaced.has(dir) || !isWithin(dir, directory)) continue;
            if (
              entries.some((entry) =>
                matches(posix.join(directory, entry.name) + (entry.isDirectory() ? '/' : '')),
              )
            )
              pending.delete(dir);
          }
        },
        skipped(directory) {
          for (const dir of pending.keys())
            if (isWithin(directory, dir) || (isWithin(dir, directory) && !replaced.has(dir)))
              pending.delete(dir);
        },
        finish() {
          const still = [...retained].filter(
            ([dir, each]) => pending.get(dir)?.ignoreFile !== each,
          );
          if (still.length === retained.size) return;
          const ended = [...retained.keys()].filter((dir) => !still.some(([each]) => each === dir));
          try {
            retain(new Map(still));
            logger.info({ folders: ended }, 'the ignore rules kept for folders ended');
          } catch (err) {
            logger.warn({ err, folders: ended }, 'ended ignore rules stay on the list for now');
          }
        },
      };
    },
    noteLeftOut(relPaths) {
      leftOut.clear();
      for (const relPath of relPaths) leftOut.add(pathFold(relPath));
      if (isDeepStrictEqual(list.leftOut ?? [], relPaths)) return;
      try {
        save({ leftOut: [...relPaths] });
      } catch (err) {
        logger.warn({ err }, 'which synced files are left out here could not be noted for now');
      }
    },
    leftOut: (relPath) => leftOut.has(pathFold(relPath)),
    forgetLeftOut(relPath) {
      leftOut.delete(pathFold(relPath));
    },
    covers(hold) {
      if (!ACKNOWLEDGED_REASONS.has(hold.reason)) return false;
      const entry = byFold.get(pathFold(hold.relPath));
      if (entry === undefined) return false;
      const { fingerprint } = hold;
      if (fingerprint.kind === 'bytes') return entry.sha256 === fingerprint.sha256;
      if (fingerprint.kind === 'stat')
        return entry.size === fingerprint.hints.size && entry.mtimeMs === fingerprint.hints.mtimeMs;
      return false;
    },
    keeps(relPath) {
      return kept.has(cloudNameFold(relPath)) && !movedTwins.has(pathFold(relPath));
    },
  };
}
