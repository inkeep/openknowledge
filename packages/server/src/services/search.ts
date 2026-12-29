import type {
  BrainSearchIntent,
  BrainSearchRanking,
  SearchScope,
  SearchSuccess,
} from '@inkeep/openknowledge-core';
import { fileNameTitle } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { brainSearchBasename } from '@inkeep/openknowledge-core/search/brain-search';
import { parseDocId } from '../storage/doc-id.ts';
import type { DocRegistry } from '../storage/providers.ts';

export interface SearchService {
  buildSearchResponse(params: {
    query: string;
    intent: BrainSearchIntent;
    ranking: BrainSearchRanking | undefined;
    scopes: SearchScope[] | undefined;
    limit: number | undefined;
    signal?: AbortSignal;
    remainingMs?: () => number | undefined;
    requestId?: string;
  }): Promise<SearchSuccess>;
  prewarm(): void;
}

type SearchItem = SearchSuccess['items'][number];

function movedTo(item: SearchItem, path: string): SearchItem {
  const oldName = brainSearchBasename(item.path);
  const newName = brainSearchBasename(path);
  const titles = new Map([
    [fileNameTitle(oldName), fileNameTitle(newName)],
    [oldName, newName],
  ]);
  return { ...item, path, title: titles.get(item.title) ?? item.title };
}

export function searchAtCurrentPaths(
  search: Pick<SearchService, 'buildSearchResponse'>,
  registry: Pick<DocRegistry, 'pathForId'>,
): Pick<SearchService, 'buildSearchResponse'> {
  const current = (item: SearchItem): SearchItem[] => {
    if (item.kind !== 'document') return [item];
    const path = registry.pathForId(parseDocId(item.id));
    if (path === undefined) return [];
    return [path === item.path ? item : movedTo(item, path)];
  };
  return {
    async buildSearchResponse(params) {
      const answer = await search.buildSearchResponse(params);
      return { ...answer, items: answer.items.flatMap(current) };
    },
  };
}
