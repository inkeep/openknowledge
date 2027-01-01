import {
  assertNeverLinkTarget,
  classifyWikiLinkTarget,
} from '@inkeep/openknowledge-core/utils/link-targets';
import {
  createWikiLinkAssetResolver,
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

const fileResolvers = new WeakMap<PageListCacheSnapshot, (name: string) => string | null>();

function listedFile(name: string, cache: PageListCacheSnapshot): string | null {
  let resolve = fileResolvers.get(cache);
  if (resolve === undefined) {
    const { assetPaths = new Set<string>(), filePaths = new Set<string>() } = cache;
    resolve = createWikiLinkAssetResolver(assetPaths, filePaths);
    fileResolvers.set(cache, resolve);
  }
  return resolve(name);
}

export function resolveWikiLink(
  { target, anchor }: { readonly target: string; readonly anchor: string | null },
  cache: PageListCacheSnapshot | null,
): MarkdownLinkDestination | null {
  const named = classifyWikiLinkTarget(target, anchor);
  const file = named?.kind === 'asset' && cache ? listedFile(named.url, cache) : null;
  if (named?.kind === 'asset' && file !== null)
    return { kind: 'file', file: activationTarget(named.url, file, named.ext) };
  const pages = cache && { ...cache, assetPaths: undefined, filePaths: undefined };
  const link = resolveWikiLinkTarget(target, anchor, pages ?? new Set<string>());
  if (link === null) return null;
  switch (link.kind) {
    case 'external':
      return link;
    case 'asset':
      return { kind: 'unlisted-file', brainRelPath: link.url.replace(/^\//, '') };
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
