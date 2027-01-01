import { type BigIntStats, lstatSync, readFileSync } from 'node:fs';
import { lstat, link as nodeLink, unlink as nodeUnlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { filesystemIdentity } from '@inkeep/openknowledge-core/server';
import { publishFile, syncFileAndParents } from '@inkeep/openknowledge-native-config';
import { messageOf } from './error-message.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';
import type { PublicationLinkReplace } from './materializer.ts';
import { isMissingFile } from './publication.ts';
import { countPublicationLinkFallback } from './telemetry.ts';

export type PublicationLinkFallback =
  | 'no-hard-links'
  | 'link-failed'
  | 'replace-refused'
  | 'read-only-page'
  | 'probe-failed';

export interface LinkReplaceOptions {
  readonly link?: (existing: string, newPath: string) => Promise<void>;
  readonly unlink?: (path: string) => Promise<void>;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sync?: (path: string) => Promise<void>;
  readonly logger?: Pick<DaemonLogger, 'warn'>;
  readonly platform?: NodeJS.Platform;
}

const POSIX_VOLUME_REFUSALS: ReadonlySet<string> = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

const WINDOWS_VOLUME_REFUSALS: ReadonlySet<string> = new Set(['EISDIR', 'ENOTSUP', 'ENOSYS']);

const WINDOWS_OPEN_FILE_WAITS_MS = [20, 40, 80, 160];

async function entry(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

async function identity(path: string): Promise<string | null> {
  const found = await entry(path);
  return found === null ? null : filesystemIdentity(found);
}

async function readOnly(path: string): Promise<boolean> {
  try {
    return (Number((await lstat(path)).mode) & 0o200) === 0;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

async function device(path: string): Promise<bigint> {
  return (await lstat(dirname(path), { bigint: true })).dev;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

export function createLinkReplace(options: LinkReplaceOptions = {}): PublicationLinkReplace {
  const link = options.link ?? nodeLink;
  const unlink = options.unlink ?? nodeUnlink;
  const rename =
    options.rename ??
    (async (from: string, to: string) => {
      publishFile(from, to, true);
    });
  const sync =
    options.sync ??
    (async (path: string) => {
      syncFileAndParents(path);
    });
  const logger = options.logger ?? getDaemonLogger('publication-link-replace');
  const windows = (options.platform ?? process.platform) === 'win32';
  const volumeRefusals = windows ? WINDOWS_VOLUME_REFUSALS : POSIX_VOLUME_REFUSALS;
  const openFileWaits = windows ? WINDOWS_OPEN_FILE_WAITS_MS : [];
  const logged = new Set<string>();
  const declined = new Set<bigint>();
  const fallBack = (reason: PublicationLinkFallback, scope: string, data: object): false => {
    countPublicationLinkFallback(reason);
    if (!logged.has(scope)) {
      logged.add(scope);
      logger.warn(
        { reason, ...data },
        'Replacing existing files in two steps instead of a hard link and one rename',
      );
    }
    return false;
  };
  const failedHere = (
    reason: 'link-failed' | 'replace-refused' | 'read-only-page' | 'probe-failed',
    target: string,
    error: unknown,
  ) => {
    const directory = dirname(target);
    return fallBack(reason, `${reason}:${directory}`, { directory, error: messageOf(error) });
  };
  const refusedHere = (
    restoring: boolean,
    reason: 'link-failed' | 'read-only-page' | 'probe-failed',
    target: string,
    error: unknown,
  ): false => {
    if (restoring) throw error;
    return failedHere(reason, target, error);
  };
  return {
    async supports(target, purpose) {
      const restoring = purpose === 'restore';
      let volume: bigint;
      try {
        volume = await device(target);
      } catch (error) {
        return refusedHere(restoring, 'probe-failed', target, error);
      }
      if (declined.has(volume)) {
        if (restoring) throw new Error('The volume refused a hard link earlier');
        return fallBack('no-hard-links', `no-hard-links:${volume}`, {
          directory: dirname(target),
        });
      }
      if (windows) {
        let locked: boolean;
        try {
          locked = await readOnly(target);
        } catch (error) {
          return refusedHere(restoring, 'probe-failed', target, error);
        }
        if (locked)
          return refusedHere(
            restoring,
            'read-only-page',
            target,
            new Error('Windows does not rename over a read-only file'),
          );
      }
      return true;
    },
    async link(target, aside, owned) {
      const restoring = owned.source === 'stage';
      try {
        await link(target, aside);
      } catch (error) {
        if ((await identity(aside)) !== null) throw error;
        if (isMissingFile(error)) return false;
        const code = errorCode(error);
        if (code === 'ENOSPC') throw error;
        if (code === undefined || !volumeRefusals.has(code))
          return refusedHere(restoring, 'link-failed', target, error);
        let volume: bigint;
        try {
          volume = await device(target);
        } catch {
          return refusedHere(restoring, 'link-failed', target, error);
        }
        declined.add(volume);
        if (restoring) throw error;
        return fallBack('no-hard-links', `no-hard-links:${volume}`, {
          directory: dirname(target),
          error: messageOf(error),
        });
      }
      const linked = await entry(aside);
      if (linked?.isFile() && filesystemIdentity(linked) === owned.fileIdentity) return true;
      if (linked !== null) await unlink(aside);
      return refusedHere(
        restoring,
        'link-failed',
        target,
        new Error('Publication target changed during its link'),
      );
    },
    async replace(from, to, owned, beforeRename) {
      const restoring = owned.source === 'stage';
      if (!restoring) await sync(from);
      for (let tries = 0; ; tries++) {
        beforeRename?.();
        const page = lstatSync(to, { bigint: true, throwIfNoEntry: false });
        if (page === undefined || filesystemIdentity(page) !== owned.fileIdentity)
          throw new Error('Publication target changed before its replacement');
        if (owned.text !== undefined && !readFileSync(to).equals(owned.text)) return false;
        try {
          await rename(from, to);
          break;
        } catch (error) {
          if (restoring || (await identity(to)) !== owned.fileIdentity) throw error;
          const wait = openFileWaits[tries];
          if (wait === undefined) return failedHere('replace-refused', to, error);
          await delay(wait);
        }
      }
      if (restoring)
        await sync(to).catch((error: unknown) => {
          logger.warn(
            { directory: dirname(to), error: messageOf(error) },
            'Put a changed file back on its page, but flushing it to the disk failed',
          );
        });
      return true;
    },
  };
}
