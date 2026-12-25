import { isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import { memoryStore } from '../bash/crdt-fs.test-helper.ts';
import type { AssetGetResult, AssetStore } from '../storage/providers.ts';
import { createSkillCatalog, type SkillCatalog } from './catalog.ts';

const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });

export function streamedAssets(
  store: Pick<ReturnType<typeof memoryStore>, 'assets'>,
): Pick<AssetStore, 'get'> {
  return {
    get: async (path) => {
      const bytes = await store.assets.read(path);
      return {
        ok: true,
        path,
        byteLength: bytes.byteLength,
        stream: new Blob([new Uint8Array(bytes)]).stream(),
      };
    },
  };
}

export function catalogOfFiles(
  files: Iterable<readonly [path: string, bytes: Uint8Array]>,
  unreadable: ReadonlySet<string> = new Set(),
  answer: () => AssetGetResult = () => ({ ok: false, reason: 'storage-error' }),
): SkillCatalog {
  const pages: Record<string, string> = {};
  const assets: Record<string, { readonly byteLength: number; readonly bytes: Uint8Array }> = {};
  for (const [path, bytes] of files) {
    if (isDocumentName(path)) pages[path] = UTF8.decode(bytes);
    else assets[path] = { byteLength: bytes.byteLength, bytes };
  }
  const store = memoryStore(pages, [], { assets });
  const { get } = streamedAssets(store);
  return createSkillCatalog({
    ...store,
    assets: {
      get: async (path) => (unreadable.has(path.replace(/^assets\//, '')) ? answer() : get(path)),
    },
  });
}
