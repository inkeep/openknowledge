import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { brainLocatorFileNames, DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  discoverLocalBrains,
  type ImportedLocalBrain,
  openLocalBrain,
  recordImportedBrain,
} from '@inkeep/openknowledge-local-brain';
import {
  type LocalFolderHost,
  type LocalFolderHostOptions,
  startLocalFolderHost,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { onTestFinished } from 'vitest';

export interface CreateFolderBrainOptions {
  readonly stateRoot: string;
  readonly initialName?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly channel?: 'cloud' | 'stable';
  readonly home?: string;
  readonly folder?: string;
}

function withTemporaryEnv<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return run().finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

export async function createLocalFolderBrain(alias: string, options: CreateFolderBrainOptions) {
  mkdirSync(options.stateRoot, { recursive: true });
  const stateRoot = realpathSync.native(options.stateRoot);
  const channel =
    options.channel ??
    (basename(stateRoot) === DESKTOP_PRODUCTS.cloud.userHomeDirName ? 'cloud' : undefined);
  const home = options.home ?? (channel === 'cloud' ? dirname(stateRoot) : undefined);
  return withTemporaryEnv(
    {
      OPENKNOWLEDGE_CHANNEL: channel,
      HOME: home,
      USERPROFILE: home,
    },
    async () => {
      const folder = options.folder ?? join(stateRoot, 'work', alias);
      mkdirSync(join(folder, '.openknowledge'), { recursive: true });
      const folderState = brainStateRoot(folder);
      if (options.folder === undefined && folderState !== folder) {
        onTestFinished(() => rm(folderState, { recursive: true, force: true }));
      }
      writeFileSync(join(folder, '.openknowledge', 'config.yml'), '');
      const files = options.files ?? { 'note.md': `# ${alias}\n` };
      for (const [relative, content] of Object.entries(files)) {
        const target = join(folder, relative);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
      const opened = await openLocalBrain({
        projectDir: folder,
        folder,
        stateRoot,
        ...(options.initialName === undefined ? {} : { initialName: options.initialName }),
      });
      const { projectId: brainId } = opened;
      opened.close();
      await recordImportedBrain({
        projectsRoot: join(stateRoot, 'brains'),
        projectId: brainId,
        contentRoot: folder,
      });
      const found = discoverLocalBrains({ stateRoot }).find(
        (entry): entry is ImportedLocalBrain =>
          entry.kind === 'imported' && entry.projectId === brainId,
      );
      if (found === undefined) {
        throw new Error(`Created local folder brain ${alias} (${brainId}) was not discovered`);
      }
      if (found.projectRoot === undefined || found.lockDir === undefined) {
        throw new Error(`Created local folder brain ${alias} (${brainId}) has no resolved root`);
      }
      return { ...found, projectRoot: found.projectRoot, lockDir: found.lockDir };
    },
  );
}

export function refuseBrainRecords(folder: string, stateRoot: string): void {
  const imports = join(stateRoot, 'imports');
  for (const record of [
    join(brainLockDir(folder), brainLocatorFileNames()[0]),
    ...readdirSync(imports).map((name) => join(imports, name)),
  ])
    writeFileSync(
      record,
      JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), projectId: 'legacy/brain' }),
    );
}

export async function startFolderBrainHost(
  brain: Pick<ImportedLocalBrain, 'contentRoot' | 'projectRoot' | 'directory'>,
  options: Partial<Omit<LocalFolderHostOptions, 'contentDir' | 'brainDir'>> = {},
): Promise<LocalFolderHost> {
  const stateRoot = options.stateRoot ?? dirname(dirname(brain.directory));
  return startLocalFolderHost({
    brainDir: brain.projectRoot,
    contentDir: brain.contentRoot,
    stateRoot,
    host: '127.0.0.1',
    port: 0,
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    ...options,
  });
}
