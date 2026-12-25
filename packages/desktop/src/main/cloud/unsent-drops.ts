import { lstat, readdir } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { conflictCopyPrefix } from '@inkeep/openknowledge-core/asset-naming';
import type { FolderBindingManager, OwnedAssetRoot } from '@inkeep/openknowledge-daemon/bindings';
import { errnoCode } from '../errno-code.ts';
import type { AssetDropRegistry, PendingDrop } from './asset-drops.ts';
import { logDiskRefusal, sha256OfFile } from './asset-publish.ts';
import type { PendingFile } from './sign-out-uploads.ts';
import {
  ANSWER_WAIT_EXPIRED,
  SYNCED_LOCATION_ANSWER_WAIT_MS,
  withinAnswerWait,
} from './synced-item-resolver.ts';

export interface UnsentDropsDeps {
  readonly drops: Pick<AssetDropRegistry, 'pendingAt'>;
  readonly folders: Pick<FolderBindingManager, 'accountRoots' | 'localCopies' | 'ownedRoots'>;
  readonly signedInAccountOn: (brainUrl: string) => string | null;
  readonly logger: { warn(record: Record<string, unknown>, message: string): void };
}

type SettledFiles = ReadonlyMap<string, string>;

const NOTHING_SETTLED: SettledFiles = new Map();

async function isFileOnDisk(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch (error) {
    return errnoCode(error) !== 'ENOENT';
  }
}

async function unsentPathAt(
  folder: string,
  relPath: string,
  settled: SettledFiles,
): Promise<string | undefined> {
  const isSent = async (path: string) =>
    settled.has(path) && (await sha256OfFile(join(folder, path))) === settled.get(path);
  try {
    if (!(await isSent(relPath))) return relPath;
    const within = dirname(relPath);
    for (const entry of await readdir(join(folder, within), { withFileTypes: true })) {
      const path = posix.join(within, entry.name);
      if (entry.isFile() && path.startsWith(conflictCopyPrefix(relPath)) && !(await isSent(path)))
        return path;
    }
    return undefined;
  } catch (error) {
    logDiskRefusal('hash', error);
    return relPath;
  }
}

export function createUnsentDrops(
  deps: UnsentDropsDeps,
): (brainUrl: string) => Promise<readonly PendingFile[]> {
  async function settledIn(brainUrl: string): Promise<SettledFiles> {
    let unread: Record<string, unknown>;
    try {
      const copies = await withinAnswerWait(deps.folders.localCopies(brainUrl));
      if (copies !== ANSWER_WAIT_EXPIRED)
        return new Map(
          copies
            .filter((copy) => copy.state === 'settled')
            .map(({ relPath, sha256 }) => [relPath, sha256]),
        );
      unread = { code: 'answer-wait-expired', waitMs: SYNCED_LOCATION_ANSWER_WAIT_MS };
    } catch (error) {
      unread = { err: error };
    }
    deps.logger.warn(
      { projectUrl: brainUrl, ...unread },
      'the files already in Cloud could not be read, so every added file counts as unsent',
    );
    return NOTHING_SETTLED;
  }

  function syncedFolderOf(brainUrl: string): string | undefined {
    const account = deps.signedInAccountOn(brainUrl);
    if (account === null) return undefined;
    return deps.folders.accountRoots(brainUrl, account).find(({ kind }) => kind === 'folder')
      ?.folder;
  }

  async function unsentPathOf(
    { relPath, sha256, root }: PendingDrop<OwnedAssetRoot>,
    settled: SettledFiles,
  ): Promise<string | undefined> {
    const onDisk = await isFileOnDisk(join(root.folder, relPath));
    if (root.kind === 'staging') return onDisk ? relPath : undefined;
    if (onDisk) return unsentPathAt(root.folder, relPath, settled);
    return [...settled.values()].includes(sha256) ? undefined : relPath;
  }

  return async (brainUrl) => {
    const drops = deps.drops.pendingAt(brainUrl, deps.folders.ownedRoots(brainUrl));
    const synced = syncedFolderOf(brainUrl);
    const inSynced = ({ root }: PendingDrop<OwnedAssetRoot>) =>
      root.kind === 'folder' && root.folder === synced;
    const settled = drops.some(inSynced) ? await settledIn(brainUrl) : NOTHING_SETTLED;
    const unsent: PendingFile[] = [];
    for (const drop of drops) {
      const { root } = drop;
      const relPath = await unsentPathOf(drop, inSynced(drop) ? settled : NOTHING_SETTLED);
      if (relPath !== undefined) unsent.push({ relPath, root: root.kind, account: root.account });
    }
    return unsent;
  };
}
