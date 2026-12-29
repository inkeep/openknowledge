import { resolveSkillBundleWikiTarget } from '../constants/cc1.ts';
import { type DocExtension, docExtensionOf, wikiLinkStem } from '../constants/doc-extensions.ts';
import {
  type AssetLinkTarget,
  classifyWikiLinkTarget,
  type DocLinkTarget,
  type ExternalLinkTarget,
  resolveAssetBrainPath,
  wikiAssetTargetPath,
} from './link-targets.ts';
import { type BasenameIndex, createBasenameIndex } from './path-resolve.ts';
import { encodeHrefPath } from './resolve-internal-href.ts';
import { toWikiLinkSlug } from './slug.ts';
import { compareSpellings, identityKey, leafKey, wikiAssetPathKey } from './target-identity.ts';
import { asTargetNamespace, isTargetNamespace, resolveName } from './target-namespace.ts';

export interface WikiLinkLookupIndex {
  readonly pages: ReadonlySet<string>;
  readonly pagesBySlug: ReadonlyMap<string, string>;
  readonly pagesByBasename?: ReadonlyMap<string, string>;
  readonly candidatesForSlug?: (slug: string) => Iterable<string>;
  readonly candidatesForBasename?: (slug: string) => Iterable<string>;
  readonly assetPaths?: ReadonlySet<string>;
  readonly assetTargetKeys?: ReadonlySet<string>;
  readonly filePaths?: ReadonlySet<string>;
}

export type WikiLinkPagesInput = ReadonlySet<string> | WikiLinkLookupIndex;

function isLookupIndex(input: WikiLinkPagesInput): input is WikiLinkLookupIndex {
  return 'pagesBySlug' in input;
}

function getPagesSet(input: WikiLinkPagesInput): ReadonlySet<string> {
  return isLookupIndex(input) ? input.pages : input;
}

function getAssetPathsSet(input: WikiLinkPagesInput, assetPaths?: ReadonlySet<string>) {
  return isLookupIndex(input) ? (input.assetPaths ?? new Set<string>()) : (assetPaths ?? new Set());
}

function getFilePathsSet(input: WikiLinkPagesInput, filePaths?: ReadonlySet<string>) {
  return isLookupIndex(input) ? (input.filePaths ?? new Set<string>()) : (filePaths ?? new Set());
}

export function buildPagesBySlugIndex(
  pages: ReadonlySet<string>,
  slugFn: (text: string) => string,
): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  for (const page of pages) {
    const key = slugFn(wikiLinkStem(page));
    const previous = index.get(key);
    if (key && (previous === undefined || compareSpellings(page, previous) < 0)) {
      index.set(key, page);
    }
  }
  return index;
}

export function buildPagesByBasenameIndex(
  pages: ReadonlySet<string>,
  slugFn: (text: string) => string,
): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  const sorted = [...pages].sort(compareSpellings);
  for (const page of sorted) {
    const key = slugFn(leafOf(wikiLinkStem(page)));
    if (key && !index.has(key)) index.set(key, page);
  }
  return index;
}

export interface WikiLinkTargetLookup {
  readonly resolvePage: (spelling: string) => string | undefined;
  readonly pageWithSlug: (slug: string) => string | undefined;
  readonly pagesWithSlug: (slug: string) => readonly string[];
  readonly pageWithBasenameSlug: (slug: string) => string | undefined;
  readonly pagesWithBasenameSlug: (slug: string) => readonly string[];
}

function pagesMatching(
  pages: ReadonlySet<string>,
  slug: string,
  slugOf: (page: string) => string,
  candidates?: Iterable<string>,
): string[] {
  if (candidates !== undefined) return [...candidates].sort(compareSpellings);
  return [...pages].filter((page) => slugOf(page) === slug).sort(compareSpellings);
}

function bestPage(
  pages: ReadonlySet<string>,
  slug: string,
  slugOf: (page: string) => string,
): string | undefined {
  let bestMatch: string | undefined;
  for (const page of pages) {
    if (slugOf(page) !== slug) continue;
    if (bestMatch === undefined || compareSpellings(page, bestMatch) < 0) bestMatch = page;
  }
  return bestMatch;
}

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function pathSlugOf(page: string): string {
  return toWikiLinkSlug(wikiLinkStem(page));
}

function basenameSlugOf(page: string): string {
  return toWikiLinkSlug(leafOf(wikiLinkStem(page)));
}

export function wikiLinkTargetLookup(input: WikiLinkPagesInput): WikiLinkTargetLookup {
  const pages = asTargetNamespace('document', getPagesSet(input));
  if (isLookupIndex(input)) {
    return {
      resolvePage: (spelling) => pages.resolve(spelling),
      pageWithSlug: (slug) => input.pagesBySlug.get(slug),
      pagesWithSlug: (slug) =>
        pagesMatching(pages, slug, pathSlugOf, input.candidatesForSlug?.(slug)),
      pageWithBasenameSlug: (slug) => input.pagesByBasename?.get(slug),
      pagesWithBasenameSlug: (slug) =>
        pagesMatching(pages, slug, basenameSlugOf, input.candidatesForBasename?.(slug)),
    };
  }
  return {
    resolvePage: (spelling) => pages.resolve(spelling),
    pageWithSlug: (slug) => bestPage(pages, slug, pathSlugOf),
    pagesWithSlug: (slug) => pagesMatching(pages, slug, pathSlugOf),
    pageWithBasenameSlug: (slug) => bestPage(pages, slug, basenameSlugOf),
    pagesWithBasenameSlug: (slug) => pagesMatching(pages, slug, basenameSlugOf),
  };
}

export function getWikiLinkResolutionCandidates(target: string): string[] {
  const trimmed = target.trim();
  if (!trimmed) return [];
  const slug = toWikiLinkSlug(trimmed);
  return slug.length > 0 && slug !== trimmed ? [slug] : [];
}

export function resolveWikiLinkTargetPath(
  target: string,
  input: WikiLinkPagesInput,
): string | undefined {
  return resolveWikiLinkTargetIn(target, wikiLinkTargetLookup(input));
}

export type WikiEmbedFileResolver = (target: string, sourcePath: string) => string | null;

export interface ResolvedWikiEmbed {
  readonly kind: 'file' | 'page';
  readonly path: string;
}

export function resolveWikiEmbed(
  target: string,
  sourceDocumentPath: string,
  lookup: WikiLinkLookupIndex,
  fileNamed: WikiEmbedFileResolver | undefined,
): ResolvedWikiEmbed | undefined {
  const file = fileNamed?.(target, sourceDocumentPath) ?? null;
  if (file !== null) return { kind: 'file', path: file };
  const page = resolveEmbeddedPage(target, sourceDocumentPath, lookup);
  return page === undefined ? undefined : { kind: 'page', path: page };
}

function resolveEmbeddedPage(
  target: string,
  sourceDocumentPath: string,
  lookup: WikiLinkLookupIndex,
): string | undefined {
  const besidePage = resolveAssetBrainPath(encodeHrefPath(target), sourceDocumentPath, {
    literal: false,
  });
  const inSkill = resolveSkillBundleWikiTarget(target, sourceDocumentPath);
  return (
    (besidePage === null ? undefined : resolveName(lookup.pages, besidePage)) ??
    resolveWikiLinkTargetPath(target.replace(/^\/+/, ''), lookup) ??
    (besidePage === null ? undefined : resolveWikiLinkTargetPath(besidePage, lookup)) ??
    (inSkill === null ? undefined : resolveWikiLinkTargetPath(inSkill, lookup))
  );
}

export function wikiLinkTargetForPage(path: string, pages: Iterable<string>): string {
  const stem = wikiLinkStem(path);
  if (stem === path) return path;
  if (
    isTargetNamespace(pages) &&
    pages.kind === 'document' &&
    pages.has(path) &&
    stem.length > 0 &&
    stem.trim() === stem &&
    docExtensionOf(stem) === ''
  ) {
    const match = pages.lookup(stem);
    return match.kind === 'equivalent' && match.name === path ? stem : path;
  }
  const pageSet = new Set(pages).add(path);
  const stemId = identityKey('document', stem);
  for (const candidate of pageSet) {
    if (candidate !== path && identityKey('document', wikiLinkStem(candidate)) === stemId) {
      return path;
    }
  }
  return resolveWikiLinkTargetPath(stem, pageSet) === path ? stem : path;
}

function matchesDocExtension(path: string, ext: DocExtension | ''): boolean {
  return ext === '' || docExtensionOf(path) === ext;
}

export function resolveWikiLinkTargetIn(
  target: string,
  lookup: WikiLinkTargetLookup,
): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const viaIdentity = lookup.resolvePage(trimmed);
  if (viaIdentity !== undefined) return viaIdentity;
  const ext = docExtensionOf(trimmed);
  if (ext !== '') {
    const stem = trimmed.slice(0, -ext.length);
    const stemMatch = resolveBySlug(stem, lookup, ext);
    if (stemMatch !== undefined) return stemMatch;
  }
  return resolveBySlug(trimmed, lookup);
}

function resolveBySlug(
  target: string,
  lookup: WikiLinkTargetLookup,
  ext: DocExtension | '' = '',
): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const targetSlug = toWikiLinkSlug(trimmed);
  const viaSlug = targetSlug
    ? withDocExtension(lookup.pageWithSlug(targetSlug), () => lookup.pagesWithSlug(targetSlug), ext)
    : undefined;
  if (viaSlug) return viaSlug;
  for (const candidate of getWikiLinkResolutionCandidates(trimmed)) {
    const viaCandidate = lookup.resolvePage(ext === '' ? candidate : `${candidate}${ext}`);
    if (viaCandidate !== undefined) return viaCandidate;
  }
  const folderIndexPath = resolveFolderIndexPath(trimmed, lookup, ext);
  if (folderIndexPath) return folderIndexPath;
  if (trimmed.includes('/') || !targetSlug) return undefined;
  return withDocExtension(
    lookup.pageWithBasenameSlug(targetSlug),
    () => lookup.pagesWithBasenameSlug(targetSlug),
    ext,
  );
}

function withDocExtension(
  winner: string | undefined,
  candidates: () => readonly string[],
  ext: DocExtension | '',
): string | undefined {
  if (winner === undefined || matchesDocExtension(winner, ext)) return winner;
  return candidates().find((page) => matchesDocExtension(page, ext));
}

export function folderIndexPaths(folder: string): string[] {
  const leaf = leafOf(folder);
  return leaf ? [`${folder}/index`, `${folder}/${leaf}`] : [`${folder}/index`];
}

function resolveFolderIndexPath(
  target: string,
  lookup: WikiLinkTargetLookup,
  ext: DocExtension | '' = '',
): string | undefined {
  const names = folderIndexPaths(target);
  for (const name of names) {
    const page = lookup.resolvePage(ext === '' ? name : `${name}${ext}`);
    if (page !== undefined) return page;
  }
  for (const name of names) {
    const slug = toWikiLinkSlug(name);
    const leafSlug = toWikiLinkSlug(leafOf(name));
    const isIndexPage = (page: string) =>
      page.includes('/') && basenameSlugOf(page) === leafSlug && matchesDocExtension(page, ext);
    const winner = lookup.pageWithSlug(slug);
    if (winner === undefined) continue;
    if (isIndexPage(winner)) return winner;
    const page = lookup.pagesWithSlug(slug).find(isIndexPage);
    if (page !== undefined) return page;
  }
  return undefined;
}

function normalizeAssetTarget(target: string): string {
  const path = wikiAssetTargetPath(target);
  return path.startsWith('/') ? path.slice(1) : path;
}

function lowestPathByKey(
  partitions: ReadonlyArray<Iterable<string>>,
  keyOf: (path: string) => string,
): Map<string, string> {
  const lowest = new Map<string, string>();
  for (const paths of partitions) {
    for (const path of paths) {
      const key = keyOf(path);
      const current = lowest.get(key);
      if (current === undefined || compareSpellings(path, current) < 0) lowest.set(key, path);
    }
  }
  return lowest;
}

export function createWikiAssetResolver(
  paths: Iterable<string>,
): (spelling: string) => string | undefined {
  const files = asTargetNamespace('file', paths);
  let folded: Map<string, string> | undefined;
  return (spelling) => {
    const resolved = files.resolve(spelling);
    if (resolved !== undefined) return resolved;
    folded ??= lowestPathByKey([files], wikiAssetPathKey);
    return folded.get(wikiAssetPathKey(spelling));
  };
}

export function wikiEmbedNamesPlace(target: string): boolean {
  return (
    target.trim().startsWith('/') ||
    (resolveAssetBrainPath(target, '', { literal: true }) ?? target).includes('/')
  );
}

export function* wikiEmbedPaths(target: string, sourcePath: string) {
  for (const from of ['', sourcePath]) {
    const path = resolveAssetBrainPath(target, from, { literal: true });
    if (path === null) continue;
    yield { path, from, literal: true };
    const decoded = resolveAssetBrainPath(target, from, { literal: false });
    if (decoded !== null && decoded !== path) yield { path: decoded, from, literal: false };
  }
}

export function createWikiEmbedResolver(
  paths: Iterable<string>,
  { exactNamesOnly = false } = {},
): WikiEmbedFileResolver {
  const files = [...paths];
  let basenames: BasenameIndex | undefined;
  const resolveByName = (name: string, sourcePath: string) => {
    if (basenames === undefined) {
      basenames = createBasenameIndex();
      for (const path of files) basenames.add(path);
    }
    return basenames.resolveEmbed(name, sourcePath);
  };
  const resolvePath = createWikiAssetResolver(files);
  return (target, sourcePath) => {
    if (wikiEmbedNamesPlace(target)) {
      for (const { path, from, literal } of wikiEmbedPaths(target, sourcePath)) {
        const file = resolvePath(path);
        if (file !== undefined) return exactNamesOnly && !literal && !from ? null : file;
      }
      return null;
    }
    const exact = resolveByName(target, sourcePath);
    if (exact !== null) return exact;
    const name = resolveAssetBrainPath(target, '', { literal: exactNamesOnly });
    return resolveByName(name ?? target, sourcePath);
  };
}

export function createWikiLinkAssetResolver(
  ...partitions: ReadonlyArray<ReadonlySet<string>>
): (target: string) => string | null {
  const resolvers: ReturnType<typeof createWikiAssetResolver>[] = [];
  let byBasename: Map<string, string> | undefined;
  return (target) => {
    const normalized = normalizeAssetTarget(target);
    if (!normalized) return null;
    for (const [index, partition] of partitions.entries()) {
      resolvers[index] ??= createWikiAssetResolver(partition);
      const resolved = resolvers[index](normalized);
      if (resolved !== undefined) return resolved;
    }
    if (normalized.includes('/')) return null;
    byBasename ??= lowestPathByKey(partitions, (path) => leafKey('file', leafOf(path)));
    return byBasename.get(leafKey('file', normalized)) ?? null;
  };
}

export function resolveWikiLinkAssetTarget(
  target: string,
  assetPaths: ReadonlySet<string>,
  filePaths?: ReadonlySet<string>,
): string | null {
  return createWikiLinkAssetResolver(...(filePaths ? [assetPaths, filePaths] : [assetPaths]))(
    target,
  );
}

export function buildWikiLinkAssetTargetKeys(
  ...partitions: ReadonlyArray<Iterable<string>>
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const partition of partitions) {
    for (const path of partition) {
      keys.add(`path:${wikiAssetPathKey(path)}`);
      keys.add(`basename:${leafKey('file', path.slice(path.lastIndexOf('/') + 1))}`);
    }
  }
  return keys;
}

export function isResolvedWikiLinkTarget(
  target: string,
  pages: WikiLinkPagesInput,
  assetPaths?: ReadonlySet<string>,
  filePaths?: ReadonlySet<string>,
): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  const normalizedAsset = normalizeAssetTarget(trimmed);
  const indexedAsset = isLookupIndex(pages) ? pages.assetTargetKeys : undefined;
  if (indexedAsset !== undefined) {
    if (
      indexedAsset.has(`path:${wikiAssetPathKey(normalizedAsset)}`) ||
      (!normalizedAsset.includes('/') &&
        indexedAsset.has(`basename:${leafKey('file', normalizedAsset)}`))
    )
      return true;
  } else if (
    resolveWikiLinkAssetTarget(
      trimmed,
      getAssetPathsSet(pages, assetPaths),
      getFilePathsSet(pages, filePaths),
    )
  ) {
    return true;
  }

  return resolveWikiLinkTargetPath(trimmed, pages) !== undefined;
}

export function resolveWikiLinkTarget(
  target: string,
  anchor: string | null,
  lookup: WikiLinkPagesInput,
): DocLinkTarget | ExternalLinkTarget | AssetLinkTarget | null {
  const classified = classifyWikiLinkTarget(target, anchor);
  if (classified === null || classified.kind !== 'asset') return classified;

  const asset = resolveWikiLinkAssetTarget(
    classified.url,
    getAssetPathsSet(lookup),
    getFilePathsSet(lookup),
  );
  if (asset !== null) return classified;

  if (resolveWikiLinkTargetPath(target, lookup) === undefined) return classified;

  return {
    kind: 'doc',
    documentPath: target.trim(),
    anchor: anchor?.trim() || null,
  };
}
