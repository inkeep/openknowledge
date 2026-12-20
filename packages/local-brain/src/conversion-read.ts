import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BrainOpenRefusalCode } from '@inkeep/openknowledge-core';
import { localBrainDirectory } from '@inkeep/openknowledge-core/brain-discovery';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import { readBrainSummary } from './brain-summary.ts';
import {
  type BrainLocatorConversion,
  isBrainGeneration,
  isBrainId,
  isMissingPathError,
  NewerBrainLocatorError,
  parseLocatorConversion,
  readBrainLocatorSync,
  UnrecognisedBrainIdError,
} from './locator-read.ts';

const RECORDS_DIRECTORY = 'converted';

export type BrainConversion = BrainLocatorConversion;

export interface BrainConversionRecord extends BrainConversion {
  readonly version: 1;
  readonly root: string;
  readonly device: string;
  readonly inode: string;
  readonly localProjectId: string;
  readonly generation?: string;
  readonly releasing?: true;
}

export interface BrainConversionStatus extends BrainConversion {
  readonly root: string;
  readonly localProjectId: string | null;
  readonly source: 'record' | 'locator';
}

export function recordsDirectory(stateRoot: string): string {
  return join(stateRoot, RECORDS_DIRECTORY);
}

export function conversionRecordPath(stateRoot: string, rootRealpath: string): string {
  return join(
    recordsDirectory(stateRoot),
    `${createHash('sha256').update(rootRealpath).digest('hex')}.json`,
  );
}

export function brainConversionRecordPath(stateRoot: string, brainId: string): string {
  return join(
    recordsDirectory(stateRoot),
    `brain-${createHash('sha256').update(brainId).digest('hex')}.json`,
  );
}

function parseRecord(value: unknown): BrainConversionRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const conversion = parseLocatorConversion(raw);
  if (
    !conversion ||
    raw.version !== 1 ||
    typeof raw.root !== 'string' ||
    typeof raw.device !== 'string' ||
    typeof raw.inode !== 'string' ||
    typeof raw.localProjectId !== 'string' ||
    (raw.generation !== undefined && !isBrainGeneration(raw.generation)) ||
    (raw.releasing !== undefined && raw.releasing !== true)
  )
    return null;
  return {
    version: 1,
    ...conversion,
    root: raw.root,
    device: raw.device,
    inode: raw.inode,
    localProjectId: raw.localProjectId,
    ...(raw.generation === undefined ? {} : { generation: raw.generation }),
    ...(raw.releasing === true ? { releasing: true } : {}),
  };
}

function readRecordFile(path: string): BrainConversionRecord | null | 'unreadable' {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) return 'unreadable';
    return parseRecord(JSON.parse(readFileSync(path, 'utf8'))) ?? 'unreadable';
  } catch {
    return 'unreadable';
  }
}

function readBrainRecord(stateRoot: string, brainId: string) {
  const record = readRecordFile(brainConversionRecordPath(stateRoot, brainId));
  if (!record || record === 'unreadable') return record;
  return record.localProjectId === brainId && record.generation ? record : 'unreadable';
}

function recordNames(stateRoot: string): string[] {
  const directory = recordsDirectory(stateRoot);
  try {
    if (!lstatSync(directory).isDirectory())
      throw new Error('Invalid Cloud move records directory');
    return readdirSync(directory).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

export class UnreadableCloudMoveError extends Error {
  readonly code = 'unreadable-brain-metadata' satisfies BrainOpenRefusalCode;

  constructor() {
    super('Cannot read the local Cloud move');
    this.name = 'UnreadableCloudMoveError';
  }
}

export function recordsForMutation(stateRoot: string, brainId: string, roots: readonly string[]) {
  const current = readBrainRecord(stateRoot, brainId);
  if (current === 'unreadable') throw new UnreadableCloudMoveError();
  const own = new Set(roots.map((root) => conversionRecordPath(stateRoot, root)));
  const legacy: { path: string; record: BrainConversionRecord }[] = [];
  for (const name of recordNames(stateRoot)) {
    if (name.startsWith('brain-')) continue;
    const path = join(recordsDirectory(stateRoot), name);
    const record = readRecordFile(path);
    if (record === 'unreadable') {
      if (own.has(path)) throw new Error('Cannot identify an earlier Cloud move');
      continue;
    }
    if (record?.localProjectId === brainId) legacy.push({ path, record });
  }
  return { current, legacy };
}

export function brainConversionRecords(stateRoot: string): BrainConversionRecord[] {
  return recordNames(stateRoot)
    .map((name) => readRecordFile(join(recordsDirectory(stateRoot), name)))
    .filter((record) => record !== null && record !== 'unreadable');
}

function realRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

export interface RecordedLocator {
  readonly projectId: string;
  readonly conversion?: BrainLocatorConversion | null;
}

export function readRecordedLocatorSync(
  rootPath: string,
  ceiling: LocatorVersionCeiling,
): RecordedLocator | null {
  try {
    return readBrainLocatorSync(rootPath, ceiling);
  } catch (error) {
    if (error instanceof NewerBrainLocatorError) throw error;
    if (error instanceof UnrecognisedBrainIdError)
      return { projectId: error.projectId, conversion: error.conversion };
    return null;
  }
}

export function recordForBrain(stateRoot: string, brainId: string, root?: string) {
  const current = readBrainRecord(stateRoot, brainId);
  if (current !== null) return current;
  const summary = readBrainSummary(localBrainDirectory(stateRoot, brainId));
  const known = summary?.brainId === brainId ? summary.rootPath : root;
  if (known !== undefined) {
    const direct = readRecordFile(conversionRecordPath(stateRoot, known));
    if (direct === 'unreadable' || direct?.localProjectId === brainId) return direct;
    if (summary?.brainId === brainId && known === root) return null;
  }
  try {
    for (const name of recordNames(stateRoot)) {
      if (name.startsWith('brain-')) continue;
      const record = readRecordFile(join(recordsDirectory(stateRoot), name));
      if (record === 'unreadable') {
        if (known === undefined) return 'unreadable';
      } else if (record?.localProjectId === brainId) return record;
    }
  } catch {
    return 'unreadable';
  }
  return null;
}

export function recordedBrainConversion(
  stateRoot: string,
  brainId: string,
): BrainConversion | 'unreadable' | null {
  const record = recordForBrain(stateRoot, brainId);
  return !record || record === 'unreadable' ? record : conversionOf(record);
}

export function conversionOf(record: BrainConversion): BrainConversion {
  return {
    state: record.state,
    projectUrl: record.projectUrl,
    cloudProjectId: record.cloudProjectId,
    attemptId: record.attemptId,
    at: record.at,
  };
}

export function brainConversionStatusSync(
  root: string,
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
  brainId: string,
): BrainConversionStatus | null {
  const path = realRoot(root);
  const locator = readRecordedLocatorSync(path, ceiling);
  return statusOf(
    path,
    recordForBrain(stateRoot, brainId, path),
    locator?.projectId === brainId ? locator : null,
  );
}

export function statusOf(
  path: string,
  found: ReturnType<typeof recordForBrain>,
  locator: RecordedLocator | null,
): BrainConversionStatus | null {
  if (found === 'unreadable' && !locator?.conversion) throw new UnreadableCloudMoveError();
  const recorded: BrainConversionStatus[] = [];
  if (found && found !== 'unreadable')
    recorded.push({
      ...conversionOf(found),
      root: path,
      localProjectId: found.localProjectId,
      source: 'record',
    });
  if (locator?.conversion)
    recorded.push({
      ...locator.conversion,
      root: path,
      localProjectId: locator.projectId,
      source: 'locator',
    });
  return recorded.find(isFinishableOrFinished) ?? null;
}

function isFinishableOrFinished(conversion: BrainConversionStatus): boolean {
  return conversion.state === 'converted' || isBrainId(conversion.localProjectId);
}

export function isConversionOf(conversion: BrainConversionStatus, brainId: string): boolean {
  return conversion.localProjectId === null || conversion.localProjectId === brainId;
}
