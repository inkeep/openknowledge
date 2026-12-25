import { getLogger } from '@inkeep/openknowledge-server';
import type { AssetStore } from '@inkeep/openknowledge-server/storage-runtime';
import type { FingerprintPaths } from './asset-lane.ts';

const log = getLogger('local-asset-store');

type FoundAsset = Extract<Awaited<ReturnType<AssetStore['get']>>, { ok: true }>;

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
): AssetStore {
  const { findDuplicate, listNames, readSha256 } = base;
  return {
    put: (path, source) => base.put(path, source),
    ...(base.replace === undefined ? {} : { replace: base.replace.bind(base) }),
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
          const found = await base.get(candidate, options);
          if (found.ok) {
            const { asset, readable } = await readAhead(found);
            if (readable) return asset;
            unreadableCopy ??= asset;
          } else unreadable ||= found.reason === 'storage-error';
        }
      }
      const direct = await base.get(path, options);
      if (direct.ok) return direct;
      if (unreadableCopy !== undefined) return unreadableCopy;
      return unreadable ? { ok: false, reason: 'storage-error' } : direct;
    },
    ...(findDuplicate ? { findDuplicate: findDuplicate.bind(base) } : {}),
    ...(listNames ? { listNames: listNames.bind(base) } : {}),
    ...(readSha256 ? { readSha256: readSha256.bind(base) } : {}),
  };
}
