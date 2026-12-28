import { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { getLogger } from '@inkeep/openknowledge-server';
import type { AssetStore } from '@inkeep/openknowledge-server/storage-runtime';
import type { FingerprintPaths, LocalAssetLane } from './asset-lane.ts';

const log = getLogger('local-asset-store');

type AssetGetOptions = Parameters<AssetStore['get']>[1];
type AssetGetResult = Awaited<ReturnType<AssetStore['get']>>;
type FoundAsset = Extract<AssetGetResult, { ok: true }>;

async function readAhead(found: FoundAsset): Promise<{ asset: FoundAsset; readable: boolean }> {
  const [first, stream] = found.stream.tee();
  const reader = first.getReader();
  const readable = await reader.read().then(
    () => true,
    (err: unknown) => {
      log.warn(
        { event: 'asset.store.get-read-failed', path: found.path, err },
        '[asset-store] a copy of the asset could not be read, so the next copy is tried',
      );
      return false;
    },
  );
  void reader.cancel().catch(() => undefined);
  return { asset: { ...found, stream }, readable };
}

const CONTENT_ADDRESSED_KEY = /^assets\/sha256-([0-9a-f]{64})\.[^/]+$/;

export function diskBackedCatalogAssetStore(
  base: AssetStore,
  pathsForSha256: (sha256: string) => Promise<FingerprintPaths>,
  sha256OfOnlineFile: (path: string) => Promise<string | undefined>,
  oldBytesAreKept: (path: string, sha256: string) => Promise<boolean>,
  lane: Pick<LocalAssetLane, 'onlineFile' | 'waitUntilOnDisk'>,
): AssetStore {
  const { findDuplicate, listNames, readSha256, replace } = base;
  const get = async (
    path: string,
    options: AssetGetOptions,
    isStillWanted: () => Promise<boolean> = async () => true,
  ): Promise<AssetGetResult> => {
    const online = await lane.onlineFile(path).catch(() => undefined);
    if (online === undefined) return base.get(path, options);
    const bytes = async function* () {
      if (!(await lane.waitUntilOnDisk(online.path, options?.range?.start)))
        throw new Error('The file is only online and could not be downloaded');
      const here = (await isStillWanted()) ? await base.get(online.path, options) : undefined;
      if (!here?.ok || here.path !== online.path || here.byteLength !== online.byteLength) {
        if (here?.ok) await here.stream.cancel();
        throw new Error('The file changed while it was awaited');
      }
      yield* here.stream;
    };
    const stream = NodeReadableStream.from(bytes()) as unknown as FoundAsset['stream'];
    return { ok: true, ...online, stream };
  };
  return {
    put: (path, source) => base.put(path, source),
    ...(replace
      ? {
          replace: async (path, source, expectedSha256) =>
            (await oldBytesAreKept(path, expectedSha256))
              ? replace.call(base, path, source, expectedSha256)
              : { ok: false, reason: 'storage-error' },
        }
      : {}),
    head: (path) => base.head(path),
    delete: (path) => base.delete(path),
    async get(path, options) {
      const sha256 = CONTENT_ADDRESSED_KEY.exec(path)?.[1];
      let unreadable = false;
      let unreadableCopy: FoundAsset | undefined;
      if (sha256 !== undefined) {
        const recorded = await pathsForSha256(sha256);
        unreadable = recorded.unreadable;
        for (const candidate of recorded.intact) {
          const found = await get(candidate, options, async () =>
            (await pathsForSha256(sha256)).intact.includes(candidate),
          );
          if (found.ok) {
            const { asset, readable } = await readAhead(found);
            if (readable) return asset;
            unreadableCopy ??= asset;
          } else unreadable ||= found.reason === 'storage-error';
        }
      }
      const direct = await get(path, options);
      if (direct.ok) return direct;
      if (unreadableCopy !== undefined) return unreadableCopy;
      return unreadable ? { ok: false, reason: 'storage-error' } : direct;
    },
    ...(findDuplicate ? { findDuplicate: findDuplicate.bind(base) } : {}),
    ...(listNames ? { listNames: listNames.bind(base) } : {}),
    ...(readSha256
      ? {
          readSha256: async (path: string) =>
            (await sha256OfOnlineFile(path)) ?? readSha256.call(base, path),
        }
      : {}),
  };
}
