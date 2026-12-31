import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicWriteFile } from '@inkeep/openknowledge-core/server';
import { parseAppState } from './state-store.ts';

const LEGACY_DIR_NAME = 'Open Knowledge';
const TARGET_DIR_NAME = 'OpenKnowledge';
const STATE_FILE = 'state.json';

type UserDataMigrationStatus =
  | 'skipped-non-darwin'
  | 'skipped-not-target-name'
  | 'skipped-already-initialized'
  | 'skipped-no-legacy-dir'
  | 'skipped-unrecognized-legacy'
  | 'migrated'
  | 'failed';

export interface UserDataMigrationResult {
  status: UserDataMigrationStatus;
  legacyDir?: string;
  targetDir?: string;
  error?: string;
}

interface MigrationLogger {
  event(payload: { event: string; [key: string]: unknown }): void;
}

const DEFAULT_LOGGER: MigrationLogger = {
  event: (payload) => console.warn(JSON.stringify(payload)),
};

export interface MigrateLegacyUserDataOptions {
  userDataDir: string;
  platform: NodeJS.Platform;
  logger?: MigrationLogger;
}

function readOurState(stateFilePath: string): string | null {
  if (!existsSync(stateFilePath)) return null;
  const raw = readFileSync(stateFilePath, 'utf8');
  try {
    return parseAppState(JSON.parse(raw) as unknown) === null ? null : raw;
  } catch {
    return null;
  }
}

export async function migrateLegacyUserDataDir(
  opts: MigrateLegacyUserDataOptions,
): Promise<UserDataMigrationResult> {
  const { userDataDir, platform } = opts;
  const logger = opts.logger ?? DEFAULT_LOGGER;

  if (platform !== 'darwin') {
    return { status: 'skipped-non-darwin' };
  }

  if (basename(userDataDir) !== TARGET_DIR_NAME) {
    return { status: 'skipped-not-target-name' };
  }

  const targetDir = userDataDir;
  const legacyDir = join(dirname(userDataDir), LEGACY_DIR_NAME);

  if (existsSync(join(targetDir, STATE_FILE))) {
    return { status: 'skipped-already-initialized', targetDir };
  }

  if (!existsSync(legacyDir)) {
    return { status: 'skipped-no-legacy-dir', targetDir };
  }

  try {
    const state = readOurState(join(legacyDir, STATE_FILE));
    if (state === null) {
      logger.event({ event: 'userdata-migration-unrecognized-legacy', legacyDir });
      return { status: 'skipped-unrecognized-legacy', legacyDir, targetDir };
    }

    mkdirSync(targetDir, { recursive: true });
    await atomicWriteFile(join(targetDir, STATE_FILE), state);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.event({ event: 'userdata-migration-failed', legacyDir, targetDir, error });
    return { status: 'failed', legacyDir, targetDir, error };
  }

  logger.event({ event: 'userdata-migration-succeeded', legacyDir, targetDir });
  return { status: 'migrated', legacyDir, targetDir };
}
