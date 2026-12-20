import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import { inspectLocalStore } from '@inkeep/openknowledge-sqlite-storage/local-store-inspector';
import {
  canShareFileId,
  compareRecordedDirectory,
  readBrainDirectoryIdentity,
} from './brain-directory-identity.ts';
import {
  type BrainConversionRecord,
  type BrainConversionStatus,
  brainConversionRecords,
  readRecordedLocatorSync,
  recordForBrain,
  statusOf,
  UnreadableCloudMoveError,
} from './conversion-read.ts';
import { type RootIdentity, rootIdentityOf } from './inventory.ts';
import { isBrainId } from './locator-read.ts';
import { brainDatabasePath, isRegularFile } from './state-root.ts';

function probeDirectory(root: string): { path: string; directory?: RootIdentity } {
  try {
    const path = realpathSync(root);
    const stat = lstatSync(path, { bigint: true });
    return stat.isDirectory() ? { path, directory: rootIdentityOf(path, stat) } : { path };
  } catch {
    return { path: resolve(root) };
  }
}

export interface ConversionFolder {
  readonly identity: RootIdentity;
  readonly stateRoot: string;
  readonly nativeBinding: string | undefined;
}

export function readConversionBinding(
  { identity, stateRoot, nativeBinding }: ConversionFolder,
  projectId: string,
  generation: string | undefined,
) {
  const databasePath = brainDatabasePath(stateRoot, projectId);
  if (!isRegularFile(databasePath))
    return { ok: false, detail: 'The local brain database is missing or inaccessible.' } as const;
  const store = inspectLocalStore(databasePath, {
    includeRootIdentity: true,
    ...(nativeBinding === undefined ? {} : { nativeBinding }),
  });
  if (!store.ok) return store;
  const [binding] = store.bindings;
  if (
    store.brains.length !== 1 ||
    store.brains[0].brainId !== projectId ||
    store.bindings.length !== 1 ||
    binding.bindingId !== projectId ||
    binding.projectId !== projectId ||
    (generation !== undefined && binding.generation !== generation) ||
    binding.state === 'preparing' ||
    !binding.rootIdentity
  )
    return null;
  const comparison = compareRecordedDirectory({
    recorded: binding.rootIdentity,
    current: readBrainDirectoryIdentity(identity),
  });
  return {
    ok: true as const,
    state: binding.state,
    rootIdentity: binding.rootIdentity,
    comparison,
  };
}

function holdsDirectory(
  folder: ConversionFolder,
  record: BrainConversionRecord,
  namedByLocator: boolean,
): boolean | 'unknown' {
  const { identity: directory } = folder;
  if (!canShareFileId(record, directory)) return false;
  const samePlace =
    record.device === directory.device && (namedByLocator || record.root === directory.path);
  if (!isBrainId(record.localProjectId)) return samePlace;
  const binding = readConversionBinding(folder, record.localProjectId, record.generation);
  if (!binding?.ok || binding.rootIdentity.inode !== record.inode) return samePlace || 'unknown';
  return binding.comparison === 'full-match' || (binding.comparison !== 'different' && samePlace);
}

export function directoryConversionSync(
  root: string,
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
  nativeBinding?: string,
): BrainConversionStatus | null {
  const { path, directory } = probeDirectory(root);
  const locator = readRecordedLocatorSync(path, ceiling);
  const named =
    locator && isBrainId(locator.projectId)
      ? recordForBrain(stateRoot, locator.projectId, path)
      : null;
  if (named === 'unreadable' || !directory) return statusOf(path, named, locator);
  const folder = { identity: directory, stateRoot, nativeBinding };
  const namedMatch = named && holdsDirectory(folder, named, true);
  if (namedMatch === true) return statusOf(path, named, locator);
  let unknown = namedMatch === 'unknown';
  let held: BrainConversionRecord | null = null;
  for (const record of brainConversionRecords(stateRoot)) {
    if (record.localProjectId === named?.localProjectId) continue;
    const match = holdsDirectory(folder, record, false);
    if (match === 'unknown') unknown = true;
    else if (match) {
      held ??= record;
      if (record.generation !== undefined) return statusOf(path, record, null);
    }
  }
  if (!held && unknown) throw new UnreadableCloudMoveError();
  return statusOf(path, held, named || held ? null : locator);
}
