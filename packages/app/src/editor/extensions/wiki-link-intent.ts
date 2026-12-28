import { documentEditorKind } from '@/components/document-editor-kind';
import { resolveLinkTargetIntent } from '@/components/link-target-intent';
import type { PageListCacheSnapshot } from '../page-list-cache';
import { getWikiLinkResolutionCandidates, resolveWikiLinkTargetPath } from './wiki-link-helpers';

type WikiLinkPages = Pick<
  PageListCacheSnapshot,
  'pages' | 'folderPaths' | 'pagesBySlug' | 'pagesByBasename'
>;

function wikiDocumentName(target: string, pages: WikiLinkPages): string {
  if (target.includes('/') || documentEditorKind(target) === 'markdown') return target;
  return resolveWikiLinkTargetPath(target, pages) ?? target;
}

export function resolveWikiLinkIntent(target: string, cache: WikiLinkPages | null) {
  return resolveLinkTargetIntent(cache ? wikiDocumentName(target, cache) : target, {
    pages: cache?.pages ?? new Set<string>(),
    folderPaths: cache?.folderPaths ?? new Set<string>(),
    pagesBySlug: cache?.pagesBySlug,
    pagesByBasename: cache?.pagesByBasename,
    fallbackTargets: getWikiLinkResolutionCandidates(target),
  });
}
