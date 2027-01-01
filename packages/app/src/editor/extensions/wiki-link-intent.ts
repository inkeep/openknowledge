import { assertNeverLinkTarget } from '@inkeep/openknowledge-core/utils/link-targets';
import {
  resolveWikiLinkAssetTarget,
  resolveWikiLinkTarget,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { documentEditorKind } from '@/components/document-editor-kind';
import { resolveLinkTargetIntent } from '@/components/link-target-intent';
import { activationTarget, type MarkdownLinkDestination } from '../markdown-link-destination';
import type { PageListCacheSnapshot } from '../page-list-cache';
import { wikiHrefAnchor } from '../wiki-embed-target';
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

export function resolveWikiLink(
  { target, anchor }: { readonly target: string; readonly anchor: string | null },
  cache: PageListCacheSnapshot | null,
): MarkdownLinkDestination | null {
  const link = resolveWikiLinkTarget(target, anchor, cache ?? new Set<string>());
  if (link === null) return null;
  switch (link.kind) {
    case 'external':
      return link;
    case 'asset': {
      const assets = cache?.assetPaths ?? new Set<string>();
      const file = resolveWikiLinkAssetTarget(link.url, assets, cache?.filePaths);
      return file === null
        ? { kind: 'unlisted-file', brainRelPath: link.url.replace(/^\//, '') }
        : { kind: 'file', file: activationTarget(link.url, file, link.ext) };
    }
    case 'doc': {
      const intent = cache && resolveWikiLinkIntent(target, cache);
      if (intent?.kind !== 'navigate') return null;
      const { hashPath: documentPath } = intent;
      return { kind: 'page', documentPath, anchor: wikiHrefAnchor({ anchor: link.anchor }) };
    }
    default:
      return assertNeverLinkTarget(link);
  }
}
