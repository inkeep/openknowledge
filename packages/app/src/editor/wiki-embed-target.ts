import { ASSET_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import { newPagePath } from '@inkeep/openknowledge-core/document-path';
import { wikiLinkHoldsTarget } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import {
  buildRelativeMarkdownHref,
  classifyMarkdownHref,
  isExternalWikiTarget,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { encodeHrefPath } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import {
  createWikiEmbedResolver,
  type ResolvedWikiEmbed,
  resolveWikiEmbed,
  type WikiEmbedFileResolver,
  type WikiLinkLookupIndex,
  wikiEmbedNamesPlace,
  wikiLinkTargetForPage,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { type ListedFileTargetSource, listedFileTargets } from './listed-file-targets.ts';

export interface TrackedFileListing extends ListedFileTargetSource {
  readonly assetPaths?: ReadonlySet<string>;
  readonly assetSizes?: ReadonlyMap<string, number>;
}

export const WIKI_EMBED_COMPONENTS: ReadonlySet<unknown> = new Set([
  'WikiEmbedImage',
  'WikiEmbedVideo',
  'WikiEmbedAudio',
  'WikiEmbedFile',
]);

export function wikiEmbedPropsFor(target: string): Record<string, unknown> {
  return {
    target,
    src: `/${target}`,
    anchor: null,
    size: null,
    sourceTarget: null,
    sourceAnchor: null,
  };
}

const NO_FILES: ReadonlySet<string> = new Set();

const resolvers = new WeakMap<
  ReadonlySet<string>,
  WeakMap<ReadonlySet<string>, WikiEmbedFileResolver>
>();

function resolverFor(assetPaths: ReadonlySet<string>, filePaths: ReadonlySet<string>) {
  let byFiles = resolvers.get(assetPaths);
  if (byFiles === undefined) {
    byFiles = new WeakMap();
    resolvers.set(assetPaths, byFiles);
  }
  let resolver = byFiles.get(filePaths);
  if (resolver === undefined) {
    resolver = createWikiEmbedResolver([...assetPaths, ...filePaths]);
    byFiles.set(filePaths, resolver);
  }
  return resolver;
}

export function resolveUnresolvedWikiEmbedSrc(
  src: unknown,
  target: unknown,
  sourceDocumentPath: string,
  listing: TrackedFileListing | null,
  isWrittenAsTag = false,
): string | undefined {
  if (typeof target !== 'string' || listing === null) return undefined;
  const filePaths = listedFileTargets(listing);
  if (listing.assetPaths === undefined && filePaths === undefined) return undefined;
  if (src !== target) {
    if (typeof src !== 'string' || !src.startsWith('/') || src.startsWith('//')) return undefined;
    const path = src.slice(1);
    const listed = listing.assetPaths?.has(path) || filePaths?.has(path);
    const targetLeadsThere = () =>
      wikiEmbedNamesPlace(target) &&
      createWikiEmbedResolver([path])(target, sourceDocumentPath) !== null;
    if (listed && (isWrittenAsTag || !targetLeadsThere())) return undefined;
  }
  const resolved = resolverFor(listing.assetPaths ?? NO_FILES, filePaths ?? NO_FILES)(
    target,
    sourceDocumentPath,
  );
  return resolved === null ? undefined : `/${resolved}`;
}

export function resolveListedWikiEmbed(
  target: string,
  sourceDocumentPath: string,
  listing: TrackedFileListing & WikiLinkLookupIndex,
): ResolvedWikiEmbed | undefined {
  const fileNamed = resolverFor(
    listing.assetPaths ?? NO_FILES,
    listedFileTargets(listing) ?? NO_FILES,
  );
  return resolveWikiEmbed(target, sourceDocumentPath, listing, fileNamed);
}

export function wikiEmbedHrefAnchor(attrs: Record<string, unknown>): string | null {
  return typeof attrs.anchor === 'string' ? encodeURIComponent(attrs.anchor) : null;
}

export function resolveUnresolvedWikiEmbedHref(
  attrs: Record<string, unknown> | undefined,
  sourceDocumentPath: string,
  listing: (TrackedFileListing & WikiLinkLookupIndex) | null,
): string | undefined {
  if (attrs?.sourceForm !== 'wikiembed' || !listing) return undefined;
  const { href, target } = attrs;
  if (href !== target || typeof target !== 'string')
    return resolveUnresolvedWikiEmbedSrc(href, target, sourceDocumentPath, listing);
  const found = resolveListedWikiEmbed(target, sourceDocumentPath, listing);
  if (found?.kind === 'file') return `/${found.path}`;
  if (isExternalWikiTarget(target)) return undefined;
  const anchor = wikiEmbedHrefAnchor(attrs);
  if (found) return buildRelativeMarkdownHref(sourceDocumentPath, found.path, anchor);
  const fromTopFolder = /^(?!\.{0,2}\/).+\//.test(target);
  const missing = encodeHrefPath(fromTopFolder ? `/${target}` : target);
  if (classifyMarkdownHref(missing, sourceDocumentPath)?.kind !== 'doc') return undefined;
  return anchor ? `${missing}#${anchor}` : missing;
}

export function wikiEmbedTargetForPage(
  path: string,
  current: unknown,
  sourceDocumentPath: string,
  listing: TrackedFileListing & WikiLinkLookupIndex & { readonly folderPaths: ReadonlySet<string> },
): string | undefined {
  const { pages, folderPaths } = listing;
  const bareName = wikiLinkTargetForPage(path, pages);
  const opensFolder = !pages.has(path) && resolveName(folderPaths, bareName) !== undefined;
  const name = opensFolder ? path : bareName;
  return [current, name, `/${name}`].find((target): target is string => {
    if (typeof target !== 'string' || !wikiLinkHoldsTarget(target)) return false;
    if (ASSET_EXTENSIONS.has(extensionOf(target))) return false;
    const attrs = { sourceForm: 'wikiembed', href: target, target };
    const href = resolveUnresolvedWikiEmbedHref(attrs, sourceDocumentPath, listing) ?? target;
    const found = classifyMarkdownHref(href, sourceDocumentPath);
    if (found?.kind !== 'doc') return false;
    if (path === found.documentPath) return true;
    if (opensFolder || pages.has(found.documentPath)) return false;
    return path === newPagePath(found.documentPath);
  });
}

export function effectiveWikiEmbedSrc(
  componentName: unknown,
  props: Record<string, unknown>,
  sourceDocumentPath: string,
  listing: TrackedFileListing | null,
): unknown {
  if (!WIKI_EMBED_COMPONENTS.has(componentName)) return props.src;
  const isWrittenAsTag = !('sourceTarget' in props);
  return (
    resolveUnresolvedWikiEmbedSrc(
      props.src,
      props.target,
      sourceDocumentPath,
      listing,
      isWrittenAsTag,
    ) ?? props.src
  );
}

export function listedWikiEmbedSize(
  effectiveSrc: unknown,
  listing: TrackedFileListing | null,
): string | undefined {
  if (typeof effectiveSrc !== 'string' || listing?.assetSizes === undefined) return undefined;
  const path = resolveAssetBrainPath(effectiveSrc, '', { literal: true });
  const bytes = path === null ? undefined : listing.assetSizes.get(path);
  return bytes === undefined ? undefined : formatFileSize(bytes);
}
