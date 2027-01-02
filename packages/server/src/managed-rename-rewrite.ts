import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  buildRelativeMarkdownHref,
  classifyWikiLinkTarget,
  createCodeFenceTracker,
  createWikiEmbedResolver,
  createWikiLinkAssetResolver,
  decodeHrefPath,
  getWikiLinkText,
  parseWikiLink,
  resolveName,
  resolveSkillBundleWikiTarget,
  resolveWikiLinkTargetPath,
  toWikiLinkSlug,
  VFileMessage,
  type WikiLinkLookupIndex,
} from '@inkeep/openknowledge-core';
import { wikiLinkHoldsTarget } from '@inkeep/openknowledge-core/extensions/wiki-link';
import {
  type AttrQuote,
  replaceTagReferenceAttrs,
} from '@inkeep/openknowledge-core/markdown/raw-html';
import {
  encodeHrefPath,
  encodeMediaSrcPathSegment,
  isExternalHref,
  type JsxSrcRefTagSpec,
  prependFrontmatter,
  rawSegmentOr,
  resolveAssetBrainPath,
  resolveInternalHrefPath,
  stripFrontmatter,
} from '@inkeep/openknowledge-core/rename-links';
import { identityKey, wikiAssetPathKey } from '@inkeep/openknowledge-core/utils/target-identity';
import {
  resolveWikiEmbed,
  type WikiEmbedFileResolver,
  wikiEmbedNamesPlace,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import type { Nodes as MdastNodes, Root as MdastRoot } from 'mdast';
import {
  isAlias,
  isCollection,
  isScalar,
  isSeq,
  parseDocument,
  Scalar,
  visit,
  type YAMLMap,
} from 'yaml';
import { buildBrainWikiLinkLookup } from './brain-wiki-link-lookup.ts';
import { wikiLinkStem } from './doc-extensions.ts';
import { resolveJsxSrcRefTarget, URL_SUFFIX } from './jsx-src-ref-tags.ts';
import {
  type ReferenceUses,
  readMarkdownLinkAt,
  readWikiLinkAt,
  type WikiLinkMatch,
} from './link-syntax.ts';
import { type DefinitionSite, markdownReferences } from './local-target-occurrences.ts';
import { mdManager } from './md-manager.ts';
import {
  braceCloses,
  coverBrainPath,
  coverValuePath,
  finishLineWalk,
  formatDestination,
  frontmatterRowCount,
  HTML_TAG_READING,
  htmlCommentEndScanner,
  isFileEmbedTag,
  JSX_TAG_READING,
  keepUntil,
  leadingMarkdownPrefixLength,
  linkOrImageScanner,
  opaqueSpanScanner,
  PAGE_COVER_KEYS,
  type PageFrontmatter,
  type PropertyLink,
  pageCoverScalars,
  propertyLinks,
  type RenameRewriteResult,
  readFrontmatterMap,
  readPageFrontmatter,
  readPageProperties,
  replaceFileEmbedTargetAttrs,
  replaceUntil,
  replaceWords,
  rewriteAssetReferenceSitesInLine,
  rewriteJsxSrcRefSitesInLine,
  rewriteLinesOutsideFences,
  rewriteMarkdownLinkSitesInLine,
  rewriteSourceMoveFileSitesInLine,
  rewriteWikiLinkSitesInLine,
  scalarPositions,
  splitLines,
  startLineWalk,
  tagEndScanner,
} from './rename-reference-sites.ts';
import { foldCatalogName } from './storage/asset-naming-policy.ts';
import { doubleQuotedYamlScalar, singleQuotedYamlScalar } from './yaml-scalar-quoting.ts';

export type { RenameRewriteResult } from './rename-reference-sites.ts';

interface PageSyntax {
  readonly tableRows: ReadonlySet<number>;
  readonly replaceableWikiLinks: ReadonlySet<string>;
}

function readPageSyntax(markdown: string): PageSyntax {
  const tableRows = new Set<number>();
  const replaceableWikiLinks = new Set<string>();
  let root: MdastRoot;
  try {
    root = mdManager.parseToMdast(markdown);
  } catch (error) {
    if (!(error instanceof VFileMessage)) throw error;
    for (const [row, { line }] of splitLines(markdown).entries()) {
      if (line.includes('|')) tableRows.add(row);
    }
    return { tableRows, replaceableWikiLinks };
  }
  const visit = (node: MdastNodes, replaceable: boolean): void => {
    if (node.type === 'table' && node.position) {
      for (let line = node.position.start.line; line <= node.position.end.line; line++)
        tableRows.add(line - 1);
    }
    if (node.type === 'wikiLink' && node.position && replaceable) {
      const { line, column } = node.position.start;
      replaceableWikiLinks.add(`${line - 1}:${column - 1}`);
    }
    if (!('children' in node)) return;
    const holdsLinks = !['heading', 'link', 'linkReference'].includes(node.type);
    for (const child of node.children) visit(child, replaceable && holdsLinks);
  };
  visit(root, true);
  return { tableRows, replaceableWikiLinks };
}

type WikiLinkRenameSegments = Pick<
  WikiLinkMatch,
  'targetRaw' | 'anchor' | 'anchorRaw' | 'alias' | 'aliasRaw'
>;

function renderWikiLinkSegments(
  segments: WikiLinkRenameSegments,
  nextTarget: string,
  escapeAliasSeparator = false,
): string | null {
  if (!wikiLinkHoldsTarget(nextTarget)) return null;
  let out = `[[${nextTarget}`;
  const anchorRaw = segments.anchorRaw;
  const anchorSegmentSurvived = anchorRaw !== null && anchorRaw.trim() !== '';
  if (segments.anchor) {
    out += `#${rawSegmentOr(anchorRaw, segments.anchor, 'separatorAdjacent')}`;
  } else if (anchorSegmentSurvived) {
    const emptyAnchorRaw = rawSegmentOr(anchorRaw, '', 'separatorAdjacent');
    if (emptyAnchorRaw.length > 0) out += `#${emptyAnchorRaw}`;
  }
  const alias = segments.alias
    ? rawSegmentOr(segments.aliasRaw, segments.alias, 'alias')
    : rawSegmentOr(segments.aliasRaw, '', 'alias');
  if (alias.length > 0) {
    if (!anchorSegmentSurvived && segments.targetRaw.trim().endsWith('\\')) out += '\\';
    if (escapeAliasSeparator && !out.endsWith('\\')) out += '\\';
    out += `|${escapeAliasSeparator ? alias.replaceAll('|', '\\|') : alias}`;
  }
  return `${out}]]`;
}

const LIVE_IN_LINK_TEXT = /([`<$]|==|%%|(?<!\S)#)/;

function renderPlainTextLink(text: string, href: string): string {
  const link = { type: 'link', attrs: { href } };
  const content = text.split(LIVE_IN_LINK_TEXT).flatMap((run, at) => {
    const marks = at % 2 === 1 ? [link, { type: 'escapeMark' }] : [link];
    return run === '' ? [] : [{ type: 'text', text: run, marks }];
  });
  return mdManager.serialize({ type: 'doc', content: [{ type: 'paragraph', content }] }).trimEnd();
}

interface WikiLinkSyntax {
  readonly inTable: (row: number) => boolean;
  readonly asMarkdownLink: (link: WikiLinkMatch, row: number, href: string) => string | null;
}

function wikiLinkSyntax(markdown: string): WikiLinkSyntax {
  const mayHoldTable = markdown.includes('|');
  let known: PageSyntax | undefined;
  const syntax = () => {
    known ??= readPageSyntax(markdown);
    return known;
  };
  const inTable = (row: number) => mayHoldTable && syntax().tableRows.has(row);
  const rendered = new Map<string, string>();
  return {
    inTable,
    asMarkdownLink: (link, row, href) => {
      if (!syntax().replaceableWikiLinks.has(`${row}:${link.start}`)) return null;
      const text = getWikiLinkText(link);
      const key = `${href}\n${text}`;
      const markdownLink = rendered.get(key) ?? renderPlainTextLink(text, href);
      rendered.set(key, markdownLink);
      return inTable(row) ? markdownLink.replaceAll('|', '\\|') : markdownLink;
    },
  };
}

function splitHrefPathAndSuffix(href: string): {
  pathPart: string;
  suffix: string;
} {
  const hashIndex = href.indexOf('#');
  const hashSuffix = hashIndex >= 0 ? href.slice(hashIndex) : '';
  const beforeHash = hashIndex >= 0 ? href.slice(0, hashIndex) : href;
  const queryIndex = beforeHash.indexOf('?');
  const querySuffix = queryIndex >= 0 ? beforeHash.slice(queryIndex) : '';
  const pathPart = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  return { pathPart, suffix: `${querySuffix}${hashSuffix}` };
}

function splitInternalHrefPathAndSuffix(href: string): {
  pathPart: string;
  suffix: string;
} {
  const { pathPart, suffix } = splitHrefPathAndSuffix(href.trim());
  return { pathPart: pathPart.trim(), suffix };
}

function relativeRef(fromDocumentPath: string, targetPath: string, originalPath: string): string {
  const fromDir = posix.dirname(fromDocumentPath);
  let ref = posix.relative(fromDir === '.' ? '' : fromDir, targetPath);
  ref ||= posix.basename(targetPath);
  if (originalPath.startsWith('./') && !ref.startsWith('./') && !ref.startsWith('../')) {
    ref = `./${ref}`;
  }
  return ref;
}

function recomputeRelativeImageHref(
  originalHref: string,
  oldSourcePath: string,
  newSourcePath: string,
): string | null {
  const { pathPart, suffix } = splitHrefPathAndSuffix(originalHref);
  if (pathPart.startsWith('/') || isExternalHref(pathPart)) return null;

  const oldDir = posix.dirname(oldSourcePath);
  if (oldDir === posix.dirname(newSourcePath)) return null;

  const oldDirAnchored = oldDir === '.' ? '/' : `/${oldDir}/`;
  const assetFromRoot = posix.resolve(oldDirAnchored, pathPart).slice(1);
  return `${relativeRef(newSourcePath, assetFromRoot, pathPart)}${suffix}`;
}

function buildAssetHrefFromSource(
  originalHref: string,
  sourceDocumentPath: string,
  newAssetPath: string,
  options: { encodePath?: boolean } = {},
): string {
  const encodePath = options.encodePath ?? true;
  const formatPath = (path: string) =>
    encodePath ? encodeHrefPath(path).replaceAll('%5C', '\\') : path;
  const { pathPart, suffix } = splitHrefPathAndSuffix(originalHref);
  if (pathPart.startsWith('/')) return `/${formatPath(newAssetPath)}${suffix}`;
  return `${formatPath(relativeRef(sourceDocumentPath, newAssetPath, pathPart))}${suffix}`;
}

interface AssetMove {
  readonly from: string;
  readonly to: string;
}

type AssetMoveLookup = (path: string) => AssetMove | undefined;

function assetMoveLookup(moves: ReadonlyMap<string, string>): AssetMoveLookup {
  const folded = new Map(
    [...moves].map(([from, to]) => [foldCatalogName(from), { from, to }] as const),
  );
  const lookup: AssetMoveLookup = (path) => folded.get(foldCatalogName(path));
  return lookup;
}

interface AssetHrefRewrite {
  readonly resolveFrom: string;
  readonly buildFrom: string;
  readonly move: AssetMoveLookup;
  readonly rewritten: Set<string>;
  readonly wikiResolveFrom: string;
  readonly resolveWikiBefore: ReturnType<typeof createWikiEmbedResolver>;
  readonly resolveWikiAfter: ReturnType<typeof createWikiEmbedResolver>;
  readonly resolveWikiLinkBefore: ReturnType<typeof createWikiLinkAssetResolver>;
  readonly resolveWikiLinkAfter: ReturnType<typeof createWikiLinkAssetResolver>;
  readonly wikiFilesBefore: ReadonlySet<string>;
  readonly wikiFilesAfter: ReadonlySet<string>;
  readonly repair?: LinkRepairRule;
}

function rewriteAssetHrefWithMove(
  originalHref: string,
  rewrite: AssetHrefRewrite,
  options: { literal: boolean; encodePath?: boolean },
): { readonly href: string; readonly move: AssetMove } | null {
  const resolved = resolveAssetBrainPath(originalHref, rewrite.resolveFrom, {
    literal: options.literal,
  });
  const move = resolved === null ? undefined : rewrite.move(resolved);
  if (move === undefined || rewrite.repair?.mayChange(move.from, move.from) === false) return null;
  const href = buildAssetHrefFromSource(originalHref, rewrite.buildFrom, move.to, options);
  if (href === originalHref) return null;
  rewrite.rewritten.add(move.from);
  return { href, move };
}

function rewriteAssetHrefForRename(
  originalHref: string,
  rewrite: AssetHrefRewrite,
  options: { literal: boolean; encodePath?: boolean },
): string | null {
  return rewriteAssetHrefWithMove(originalHref, rewrite, options)?.href ?? null;
}

function sameBrainPath(left: string, right: string): boolean {
  return foldCatalogName(left) === foldCatalogName(right);
}

function formatRenameHref(pathPart: string, suffix: string, targetPath: string): string {
  const encodedPath = encodeHrefPath(targetPath);
  if (
    pathPart.startsWith('./') &&
    !encodedPath.startsWith('./') &&
    !encodedPath.startsWith('../')
  ) {
    return `./${encodedPath}${suffix}`;
  }
  return `${encodedPath}${suffix}`;
}

function endsWithSlash(href: string): boolean {
  return splitInternalHrefPathAndSuffix(href).pathPart.endsWith('/');
}

function namesPageFile(href: string): boolean {
  return PAGE_PATH_SUFFIX_RE.test(decodeHrefPath(splitInternalHrefPathAndSuffix(href).pathPart));
}

function recomputeRelativeDocHref(
  originalHref: string,
  sourceDocumentPath: string,
  documentPath: string,
  pathEnding: string,
): string {
  const { pathPart, suffix } = splitInternalHrefPathAndSuffix(originalHref);
  const docPath = pathPart.startsWith('/')
    ? `/${documentPath}${pathEnding}`
    : posix.join(
        posix.relative(posix.dirname(sourceDocumentPath), posix.dirname(documentPath)),
        `${posix.basename(documentPath)}${pathEnding}`,
      );
  return formatRenameHref(pathPart, suffix, docPath);
}

function recomputeRelativePageHref(
  originalHref: string,
  sourceDocumentPath: string,
  pagePath: string,
  pageAt: PageAtPath | undefined,
): string {
  const exact = recomputeRelativeDocHref(originalHref, sourceDocumentPath, pagePath, '');
  if (namesPageFile(originalHref)) return exact;
  const linkText = wikiLinkStem(pagePath);
  if (linkText === pagePath || PAGE_PATH_SUFFIX_RE.test(linkText)) return exact;
  if (pageAt !== undefined && pageAt(linkText) !== pagePath) return exact;
  const bare = recomputeRelativeDocHref(originalHref, sourceDocumentPath, linkText, '');
  return resolveInternalHrefPath(bare, sourceDocumentPath)?.documentPath === linkText
    ? bare
    : exact;
}

type PageAtPath = (path: string) => string | undefined;

function linkTextFor(authored: string, pagePath: string, pageAt?: PageAtPath): string {
  const text = PAGE_PATH_SUFFIX_RE.test(authored) ? pagePath : wikiLinkStem(pagePath);
  return pageAt === undefined || pageAt(text) === pagePath ? text : pagePath;
}

function recomputeRelativeFolderHref(
  originalHref: string,
  sourceDocumentPath: string,
  target: FolderLinkTarget,
): string {
  const { pathPart, suffix } = splitInternalHrefPathAndSuffix(originalHref);
  const trailingSlash = pathPart.endsWith('/') || target.pageHoldsName ? '/' : '';
  const folderPath = pathPart.startsWith('/')
    ? `/${target.folder}`
    : posix.relative(posix.dirname(sourceDocumentPath), target.folder) ||
      `../${posix.basename(target.folder)}`;
  return formatRenameHref(pathPart, suffix, `${folderPath}${trailingSlash}`);
}

const PAGE_PATH_SUFFIX_RE = /\.(md|mdx)$/i;

type RenamedFolderDestination = (path: string) => string | undefined;

function folderMoveDestination(folders: ReadonlyMap<string, string>): RenamedFolderDestination {
  const moves = [...folders]
    .map(([from, to]) => ({ from: foldCatalogName(from), depth: from.split('/').length, to }))
    .sort((left, right) => right.depth - left.depth);
  return (path) => {
    const key = foldCatalogName(path);
    for (const { from, depth, to } of moves) {
      if (key === from) return to;
      if (key.startsWith(`${from}/`)) return `${to}/${path.split('/').slice(depth).join('/')}`;
    }
    return undefined;
  };
}

export function foldersMovedWith(
  folders: ReadonlyMap<string, string>,
  movedPaths: Iterable<string>,
): Map<string, string> {
  const destination = folderMoveDestination(folders);
  const moved = new Map(folders);
  for (const path of movedPaths)
    for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
      const folder = path.slice(0, slash);
      const to = destination(folder);
      if (to === undefined) break;
      moved.set(folder, to);
    }
  return moved;
}

interface FolderLinkTarget {
  readonly folder: string;
  readonly pageHoldsName: boolean;
}

export type FolderLinkDestination = (
  href: string,
  documentPath: string,
) => FolderLinkTarget | undefined;

export interface FolderLinkDestinations {
  readonly named: FolderLinkDestination;
  readonly holding: FolderLinkDestination;
}

export function folderLinkDestinations(
  folders: ReadonlyMap<string, string>,
  movedPaths: Iterable<string>,
  context: WikiRenameContext,
  targetPathNow: (path: string) => string | undefined,
): FolderLinkDestinations {
  const holding = folderMoveDestination(folders);
  const named = new Map(
    [...foldersMovedWith(folders, movedPaths)].map(([from, to]) => [foldCatalogName(from), to]),
  );
  const linkTarget = (to: string | undefined, href: string) =>
    to === undefined
      ? undefined
      : {
          folder: to,
          pageHoldsName: !namesPageFile(href) && resolveName(context.after.pages, to) !== undefined,
        };
  return {
    named: (href, documentPath) =>
      endsWithSlash(href) ||
      (!namesPageFile(href) && resolveName(context.before.pages, documentPath) === undefined)
        ? linkTarget(named.get(foldCatalogName(documentPath)), href)
        : undefined,
    holding: (href, documentPath) => {
      const to = holding(documentPath);
      if (to === undefined) return undefined;
      const target = targetPathNow(documentPath);
      const goesAlong =
        target === undefined || identityKey('file', target) === identityKey('file', to);
      return endsWithSlash(href) || goesAlong ? linkTarget(to, href) : undefined;
    },
  };
}

export type CanonicalPath = (documentPath: string) => string;

const exactPath: CanonicalPath = (documentPath) => documentPath;

export type RenamedDocDestination = (documentPath: string) => string | undefined;

interface LinkRetargeting {
  readonly destination: RenamedDocDestination;
  readonly containingDocTo: string | undefined;
  readonly folder?: FolderLinkDestination;
  readonly repair?: LinkRepairRule;
  readonly pageAt?: PageAtPath;
}

function singleRenameRetargeting(
  sourceDocumentPath: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  rebaseContainingDoc: boolean,
): LinkRetargeting {
  return {
    destination: (documentPath) => (documentPath === oldDocumentPath ? newDocumentPath : undefined),
    containingDocTo:
      rebaseContainingDoc &&
      sourceDocumentPath === oldDocumentPath &&
      oldDocumentPath !== newDocumentPath
        ? newDocumentPath
        : undefined,
  };
}

export interface MarkdownLinkRenameOptions {
  readonly rebaseContainingDocImages?: boolean;
}

type HrefRewrite = (href: string) => string | null;

function rewriteDefinitionLine(
  line: string,
  site: DefinitionSite | undefined,
  linkHref: HrefRewrite,
  imageHref: HrefRewrite,
): RenameRewriteResult {
  if (site === undefined) return { markdown: line, rewrites: 0 };
  const { definition, column, linked } = site;
  const next = linked ? linkHref(definition.href) : imageHref(definition.href);
  if (next === null) return { markdown: line, rewrites: 0 };
  return {
    markdown:
      line.slice(0, column) +
      formatDestination(definition.hrefRaw, next) +
      line.slice(column + definition.hrefRaw.length),
    rewrites: 1,
  };
}

function rewritePageLinkDestinations(
  markdown: string,
  linkHref: HrefRewrite,
  imageHref: HrefRewrite,
): RenameRewriteResult {
  const references = markdownReferences(markdown);
  return rewriteLinesOutsideFences(markdown, (line, row) => {
    if (references?.definitionLines.has(row))
      return rewriteDefinitionLine(line, references.destinations.get(row), linkHref, imageHref);
    return rewriteMarkdownLinkSitesInLine(line, {
      referenceUses: references?.uses.get(row),
      link: ({ href }) => linkHref(href),
      image: ({ href }) => imageHref(href),
    });
  });
}

function renamedPageHref(
  href: string,
  source: string,
  destination: RenamedDocDestination,
  folder?: FolderLinkDestination,
  pageAt?: PageAtPath,
) {
  const resolved = resolveInternalHrefPath(href, source);
  if (!resolved) return null;
  const nextPath = destination(resolved.documentPath);
  if (nextPath !== undefined) return recomputeRelativePageHref(href, source, nextPath, pageAt);
  const moved = folder?.(href, resolved.documentPath);
  return moved === undefined ? null : recomputeRelativeFolderHref(href, source, moved);
}

function rewriteMarkdownLinks(
  markdown: string,
  sourceDocumentPath: string,
  retarget: LinkRetargeting,
  canonical: CanonicalPath,
): RenameRewriteResult {
  return rewritePageLinkDestinations(
    markdown,
    (href) =>
      renamedPageHref(
        href,
        sourceDocumentPath,
        (path) => retarget.destination(canonical(path)),
        retarget.folder,
        retarget.pageAt,
      ),
    (href) =>
      retarget.containingDocTo === undefined
        ? null
        : recomputeRelativeImageHref(href, sourceDocumentPath, retarget.containingDocTo),
  );
}

function renderWikiLinkOrEmbed(
  link: WikiLinkMatch,
  target: string,
  escapeAliasSeparator = false,
): string | null {
  const rendered = renderWikiLinkSegments(link, target, escapeAliasSeparator);
  return rendered !== null && link.embed ? `!${rendered}` : rendered;
}

const ATTR_VALUE_BREAKERS: Readonly<Record<AttrQuote, RegExp>> = {
  '"': /"/,
  "'": /'/,
  '“': /[“”]/,
  '': /[\s"'=<>`]/,
};

function quotedAttr(prefix: string, quote: AttrQuote, value: string): string {
  return quote === '“' ? `${prefix}“${value}”` : `${prefix}${quote}${value}${quote}`;
}

function renderAttr(prefix: string, quote: AttrQuote, value: string): string | null {
  return ATTR_VALUE_BREAKERS[quote].test(value) ? null : quotedAttr(prefix, quote, value);
}

function rewriteWikiAssetTarget(
  value: string,
  rewrite: AssetHrefRewrite,
  embed = true,
): { readonly href: string; readonly move: AssetMove } | null {
  const resolved = embed
    ? rewrite.resolveWikiBefore(value, rewrite.wikiResolveFrom)
    : rewrite.resolveWikiLinkBefore(value);
  if (resolved === null) return null;
  if (rewrite.repair?.opensWiki(value, rewrite.buildFrom, embed)) return null;
  let move = rewrite.move(resolved);
  if (embed && value.includes('/') && rewrite.wikiResolveFrom !== rewrite.buildFrom) {
    if (rewrite.resolveWikiAfter(value, rewrite.buildFrom) === (move?.to ?? resolved)) return null;
    move ??= { from: resolved, to: resolved };
  }
  if (move === undefined) return null;
  return rewriteWikiAssetTargetForMove(value, move, rewrite, embed);
}

function rewriteWikiAssetTargetForMove(
  value: string,
  move: AssetMove,
  rewrite: AssetHrefRewrite,
  embed: boolean,
): { readonly href: string; readonly move: AssetMove } | null {
  const { pathPart, suffix } = splitHrefPathAndSuffix(value);
  let target = pathPart.startsWith('/') ? `/${move.to}` : move.to;
  if (embed && pathPart.includes('/') && !move.to.includes('/')) target = `/${move.to}`;
  if (!pathPart.includes('/')) {
    const basename = posix.basename(move.to);
    const resolvedAfter = embed
      ? rewrite.resolveWikiAfter(basename, rewrite.buildFrom)
      : rewrite.resolveWikiLinkAfter(basename);
    if (resolvedAfter === move.to) target = basename;
  }
  const next = `${target}${suffix}`;
  if (next === value) return null;
  return { href: next, move };
}

function rewriteHtmlAssetAttrsInTag(tag: string, rewrite: AssetHrefRewrite): RenameRewriteResult {
  let rewrites = 0;
  const linkedByName = new Map<string, AssetMove>();
  const markdown = replaceTagReferenceAttrs(tag, ({ prefix, value, quote }) => {
    const rewritten = rewriteAssetHrefWithMove(value, rewrite, { literal: false });
    if (rewritten === null) return null;
    rewrites++;
    const name = foldCatalogName(posix.basename(rewritten.move.from));
    if (!linkedByName.has(name)) linkedByName.set(name, rewritten.move);
    return quotedAttr(prefix, quote, rewritten.href);
  });
  if (!isFileEmbedTag(markdown)) return { markdown, rewrites };
  const withTarget = replaceFileEmbedTargetAttrs(markdown, ({ prefix, value, quote }) => {
    const linkedMove = value.includes('/') ? undefined : linkedByName.get(foldCatalogName(value));
    const nextTarget =
      linkedMove !== undefined
        ? rewriteWikiAssetTargetForMove(value, linkedMove, rewrite, true)
        : value.includes('/')
          ? rewriteWikiAssetTarget(value, rewrite)
          : null;
    const rendered = nextTarget === null ? null : renderAttr(prefix, quote, nextTarget.href);
    if (rendered === null || nextTarget === null) return null;
    rewrite.rewritten.add(nextTarget.move.from);
    rewrites++;
    return rendered;
  });
  return { markdown: withTarget, rewrites };
}

function readsAsFile(wikiTarget: string): boolean {
  return classifyWikiLinkTarget(wikiTarget, null)?.kind === 'asset';
}

function wikiLinkStillReaches(link: Pick<WikiLinkMatch, 'target'>, nextTarget: string): boolean {
  return wikiLinkHoldsTarget(nextTarget) && (readsAsFile(nextTarget) || !readsAsFile(link.target));
}

interface AssetLineReading {
  readonly referenceUses?: ReferenceUses;
  readonly asMarkdownLink?: (link: WikiLinkMatch, href: string) => string | null;
  readonly startsPropertyLink?: (column: number) => boolean;
}

function rewriteAssetReferencesInLine(
  line: string,
  rewrite: AssetHrefRewrite,
  {
    referenceUses,
    asMarkdownLink = () => null,
    startsPropertyLink = () => false,
  }: AssetLineReading,
): RenameRewriteResult {
  const nextHref = (href: string) => rewriteAssetHrefForRename(href, rewrite, { literal: false });
  return rewriteAssetReferenceSitesInLine(line, {
    referenceUses,
    wiki: (link) => {
      if (startsPropertyLink(link.start)) return null;
      const nextTarget = rewriteWikiAssetTarget(link.target, rewrite, link.embed);
      if (nextTarget === null) return null;
      const rendered =
        link.embed || wikiLinkStillReaches(link, nextTarget.href)
          ? renderWikiLinkOrEmbed(link, nextTarget.href)
          : asMarkdownLink(
              link,
              buildRelativeMarkdownHref(rewrite.buildFrom, nextTarget.move.to, link.anchor),
            );
      if (rendered === null) return null;
      rewrite.rewritten.add(nextTarget.move.from);
      return rendered;
    },
    tag: (tag) => rewriteHtmlAssetAttrsInTag(tag, rewrite),
    image: ({ href }) => nextHref(href),
    link: ({ start, href }) => (startsPropertyLink(start) ? null : nextHref(href)),
  });
}

function rewriteJsxSrcAttrValue(
  spec: JsxSrcRefTagSpec,
  value: string,
  sourceDocumentPath: string,
  retarget: LinkRetargeting,
  canonical: CanonicalPath,
): string | null {
  const next = computeNextJsxSrcAttrValue(spec, value, sourceDocumentPath, retarget, canonical);
  if (next !== null && /["'<>]/.test(next)) return null;
  return next;
}

function computeNextJsxSrcAttrValue(
  spec: JsxSrcRefTagSpec,
  value: string,
  sourceDocumentPath: string,
  retarget: LinkRetargeting,
  canonical: CanonicalPath,
): string | null {
  if (spec.resolution === 'bare-doc-name') {
    const renamed = retarget.destination(canonical(value));
    if (renamed === undefined || retarget.repair?.mayChange(value, value) === false) return null;
    return linkTextFor(value, renamed, retarget.pageAt);
  }
  const resolved = resolveJsxSrcRefTarget(spec, value, sourceDocumentPath);
  if (resolved === null) return null;
  const renamedTo = retarget.destination(canonical(resolved));
  if (renamedTo === undefined && retarget.containingDocTo === undefined) return null;
  const target = renamedTo ?? retarget.folder?.(value, resolved)?.folder ?? resolved;
  const anchorPath = retarget.containingDocTo ?? sourceDocumentPath;
  const names = (src: string) => resolveJsxSrcRefTarget(spec, src, anchorPath) === target;
  if (names(value)) return null;
  if (
    retarget.repair?.mayChange(resolved, resolveJsxSrcRefTarget(spec, value, anchorPath)) === false
  )
    return null;
  const relative = encodeMediaSrcPath(relativeRef(anchorPath, target, value));
  const next =
    !value.startsWith('/') && names(relative) ? relative : encodeMediaSrcPath(`/${target}`);
  return `${next}${URL_SUFFIX.exec(value)?.[0] ?? ''}`;
}

function encodeMediaSrcPath(path: string): string {
  return path.split('/').map(encodeMediaSrcPathSegment).join('/');
}

function rewriteJsxSrcRefsInLine(
  line: string,
  sourceDocumentPath: string,
  retarget: LinkRetargeting,
  canonical: CanonicalPath,
): RenameRewriteResult {
  return rewriteJsxSrcRefSitesInLine(line, (spec, value) =>
    rewriteJsxSrcAttrValue(spec, value, sourceDocumentPath, retarget, canonical),
  );
}

export function rewriteJsxSrcRefsForDocumentRename(
  markdown: string,
  sourceDocumentPath: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  canonical: CanonicalPath = exactPath,
  folder?: FolderLinkDestination,
  repair?: LinkRepairRule,
): RenameRewriteResult {
  const retarget: LinkRetargeting = {
    ...singleRenameRetargeting(sourceDocumentPath, oldDocumentPath, newDocumentPath, true),
    folder,
    repair,
    pageAt: repair?.pageAt,
  };
  return rewriteLinesOutsideFences(markdown, (line) =>
    rewriteJsxSrcRefsInLine(line, sourceDocumentPath, retarget, canonical),
  );
}

export function rewriteJsxSrcRefsForRenameMap(
  markdown: string,
  sourceDocumentPath: string,
  destination: RenamedDocDestination,
  canonical: CanonicalPath = exactPath,
  movedTo: RenamedDocDestination = destination,
  pageAt?: PageAtPath,
): RenameRewriteResult {
  const valueFor = (spec: JsxSrcRefTagSpec, value: string, to: RenamedDocDestination) => {
    const retarget = { destination: to, containingDocTo: undefined, pageAt };
    return rewriteJsxSrcAttrValue(spec, value, sourceDocumentPath, retarget, canonical);
  };
  return rewriteLinesOutsideFences(markdown, (line) =>
    rewriteJsxSrcRefSitesInLine(line, (spec, value) =>
      valueFor(spec, value, movedTo) === null ? null : valueFor(spec, value, destination),
    ),
  );
}

interface WikiRenameLookup extends WikiLinkLookupIndex {
  readonly fileNamed?: WikiEmbedFileResolver;
}

export interface LinkRepairRule {
  readonly pageAt: PageAtPath;
  readonly mayChange: (before: string, now: string | null | undefined) => boolean;
  readonly opensWiki: (target: string, sourceDocumentPath: string, embed: boolean) => boolean;
}

export interface WikiRenameContext {
  readonly before: WikiRenameLookup;
  readonly after: WikiRenameLookup;
  readonly renames: ReadonlyMap<string, string>;
  readonly repair?: LinkRepairRule;
}

export function createWikiRenameContext(
  documentPaths: Iterable<string>,
  renameMap: ReadonlyMap<string, string>,
): WikiRenameContext {
  const renames = new Map(renameMap);
  const before = buildBrainWikiLinkLookup(documentPaths);
  const after = buildBrainWikiLinkLookup(
    [...before.pages].map((page) => renames.get(page) ?? page),
  );
  return { before, after, renames };
}

export function canonicalPathBeforeRename(context: WikiRenameContext): CanonicalPath {
  return (documentPath) => resolveName(context.before.pages, documentPath) ?? documentPath;
}

const NO_PAGE = '';

export function canonicalPathOfLinkToChange(context: WikiRenameContext): CanonicalPath {
  const canonical = canonicalPathBeforeRename(context);
  const { repair } = context;
  if (repair === undefined) return canonical;
  return (documentPath) =>
    repair.mayChange(documentPath, documentPath) ? canonical(documentPath) : NO_PAGE;
}

function resolveRenameWikiTarget(
  target: string,
  sourceDocumentPath: string,
  lookup: WikiRenameLookup,
  embed: boolean,
): string | undefined {
  if (embed) {
    const namesPage = resolveWikiEmbed(target, sourceDocumentPath, lookup, undefined) !== undefined;
    if (!namesPage) return undefined;
    const embedded = resolveWikiEmbed(target, sourceDocumentPath, lookup, lookup.fileNamed);
    return embedded?.kind === 'page' ? embedded.path : undefined;
  }
  return resolveWikiLinkTargetPath(
    resolveSkillBundleWikiTarget(target, sourceDocumentPath) ?? target,
    lookup,
  );
}

function renamedWikiTarget(
  target: string,
  source: string,
  nextSource: string,
  context: WikiRenameContext,
  embed: boolean,
) {
  const original = resolveRenameWikiTarget(target, source, context.before, embed);
  if (original === undefined) return null;
  const desired = context.renames.get(original) ?? original;
  const reaches = (name: string) =>
    resolveRenameWikiTarget(name, nextSource, context.after, embed) === desired;
  if (reaches(target)) return null;
  if (context.repair?.opensWiki(target, nextSource, embed)) return null;
  const names = [linkTextFor(target, desired), desired];
  const nextTarget = [...names, ...names.map((name) => `/${name}`)].find(reaches) ?? desired;
  return { original, desired, nextTarget };
}

const LOOKED_UP_BESIDE_PAGE = /^\.{1,2}\/|^[^/]*$/;

export function rewriteWikiLinksForRenameMap(
  markdown: string,
  sourceDocumentPath: string,
  context: WikiRenameContext,
  nextSource = context.renames.get(sourceDocumentPath) ?? sourceDocumentPath,
): RenameRewriteResult {
  const { inTable, asMarkdownLink } = wikiLinkSyntax(markdown);
  const formerPlaceKnown = resolveName(context.before.pages, sourceDocumentPath) !== undefined;
  const rewriteLink = (link: WikiLinkMatch, row: number): string | null => {
    if (link.embed && !formerPlaceKnown && LOOKED_UP_BESIDE_PAGE.test(link.target)) return null;
    const renamed = renamedWikiTarget(
      link.target,
      sourceDocumentPath,
      nextSource,
      context,
      link.embed,
    );
    if (!renamed) return null;
    const { desired, nextTarget } = renamed;
    if (!wikiLinkHoldsTarget(nextTarget)) {
      const heading = link.anchor && toWikiLinkSlug(link.anchor);
      return asMarkdownLink(link, row, buildRelativeMarkdownHref(nextSource, desired, heading));
    }
    if (link.alias) return renderWikiLinkOrEmbed(link, nextTarget);
    const display = getWikiLinkText(link);
    return renderWikiLinkOrEmbed(
      { ...link, alias: display, aliasRaw: display },
      nextTarget,
      inTable(row),
    );
  };
  return rewriteLinesOutsideFences(markdown, (line, row) =>
    rewriteWikiLinkSitesInLine(line, (link) => rewriteLink(link, row)),
  );
}

export function rewriteMarkdownLinksForDocumentRename(
  markdown: string,
  sourceDocumentPath: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  canonical: CanonicalPath = exactPath,
  options: MarkdownLinkRenameOptions = {},
): RenameRewriteResult {
  const retarget = singleRenameRetargeting(
    sourceDocumentPath,
    oldDocumentPath,
    newDocumentPath,
    options.rebaseContainingDocImages !== false,
  );
  return rewriteMarkdownLinks(markdown, sourceDocumentPath, retarget, canonical);
}

export function rewriteMarkdownLinksForRenameMap(
  markdown: string,
  sourceDocumentPath: string,
  destination: RenamedDocDestination,
  canonical: CanonicalPath = exactPath,
  folder?: FolderLinkDestination,
  pageAt?: PageAtPath,
): RenameRewriteResult {
  const retarget: LinkRetargeting = {
    destination,
    containingDocTo: undefined,
    ...(folder === undefined ? {} : { folder }),
    pageAt,
  };
  return rewriteMarkdownLinks(markdown, sourceDocumentPath, retarget, canonical);
}

export function rewriteAssetReferencesForRename(
  markdown: string,
  sourceDocumentPath: string,
  oldAssetPath: string,
  newAssetPath: string,
  filePaths: readonly string[],
): RenameRewriteResult {
  const rewritten = rewriteAssetReferencesForMoves(
    markdown,
    { from: sourceDocumentPath, to: sourceDocumentPath },
    createAssetMoveRewriteContext(new Map([[oldAssetPath, newAssetPath]]), filePaths),
  );
  return { markdown: rewritten.markdown, rewrites: rewritten.rewrites };
}

export interface AssetLinkingPage {
  readonly from: string;
  readonly to: string;
  readonly wikiFrom?: string;
}

export interface AssetMovesRewriteResult extends RenameRewriteResult {
  readonly rewrittenAssets: ReadonlySet<string>;
}

export type AssetMoveRewriteContext = Pick<
  AssetHrefRewrite,
  | 'move'
  | 'resolveWikiBefore'
  | 'resolveWikiAfter'
  | 'resolveWikiLinkBefore'
  | 'resolveWikiLinkAfter'
  | 'wikiFilesBefore'
  | 'wikiFilesAfter'
  | 'repair'
>;

export type AssetMoveCatalogStage = 'before-commit' | 'after-commit';

export function assetPathsBeforeMoves(
  moves: ReadonlyMap<string, string>,
  paths: readonly string[],
  stage: AssetMoveCatalogStage,
): readonly string[] {
  const previous = new Map([...moves].map(([from, to]) => [foldCatalogName(to), from]));
  const before =
    stage === 'after-commit'
      ? paths.map((path) => previous.get(foldCatalogName(path)) ?? path)
      : paths;
  return [...new Set([...before, ...moves.keys()])];
}

export function createAssetMoveRewriteContext(
  moves: ReadonlyMap<string, string>,
  beforePaths: readonly string[],
  afterPaths?: readonly string[],
): AssetMoveRewriteContext {
  const move = assetMoveLookup(moves);
  const before = new Set(beforePaths);
  const after = new Set(afterPaths ?? [...before].map((path) => move(path)?.to ?? path));
  return {
    move,
    resolveWikiBefore: createWikiEmbedResolver(before, { exactNamesOnly: true }),
    resolveWikiAfter: createWikiEmbedResolver(after, { exactNamesOnly: true }),
    resolveWikiLinkBefore: createWikiLinkAssetResolver(before),
    resolveWikiLinkAfter: createWikiLinkAssetResolver(after),
    wikiFilesBefore: before,
    wikiFilesAfter: after,
  };
}

export function rewriteAssetReferencesForMoves(
  markdown: string,
  page: AssetLinkingPage,
  context: AssetMoveRewriteContext,
): AssetMovesRewriteResult {
  const rewrite: AssetHrefRewrite = {
    resolveFrom: page.from,
    buildFrom: page.to,
    rewritten: new Set(),
    wikiResolveFrom: page.wikiFrom ?? page.from,
    ...context,
  };
  const references = markdownReferences(markdown);
  const { frontmatter, body } = stripFrontmatter(markdown);
  const properties = mayHoldPropertyLinks(frontmatter) ? readPageProperties(frontmatter) : null;
  const propertyLinkStarts = findPropertyLinkStarts(properties);
  const { asMarkdownLink } = wikiLinkSyntax(
    `${'\n'.repeat(frontmatterRowCount(frontmatter))}${body}`,
  );
  const fileHref = (href: string) => rewriteAssetHrefForRename(href, rewrite, { literal: false });
  const rewritten = rewriteLinesOutsideFences(markdown, (line, row) =>
    references?.definitionLines.has(row)
      ? rewriteDefinitionLine(line, references.destinations.get(row), fileHref, fileHref)
      : rewriteAssetReferencesInLine(line, rewrite, {
          referenceUses: references?.uses.get(row),
          asMarkdownLink: (link, href) => asMarkdownLink(link, row, href),
          startsPropertyLink: (column) => propertyLinkStarts.inRow(row, column),
        }),
  );
  const readable = keepFrontmatterReadable(markdown, rewritten, {
    written: (text, from) =>
      rewriteAssetReferencesInLine(text, rewrite, {
        startsPropertyLink: (column) => propertyLinkStarts.inRegion(from + column),
      }),
    decoded: ({ start, value }) =>
      rewriteAssetReferencesInLine(value, rewrite, {
        startsPropertyLink: (offset) => propertyLinkStarts.inValue(start, offset),
      }),
  });
  if (properties === null) return { ...readable, rewrittenAssets: rewrite.rewritten };
  const next = stripFrontmatter(readable.markdown);
  const edited = editPropertyLinks(
    next.frontmatter,
    next.frontmatter === frontmatter ? properties : readPageProperties(next.frontmatter),
    ({ segment, embed }) => (embed ? null : propertyFileEdit(segment, rewrite)),
  );
  return {
    markdown:
      edited.rewrites === 0 ? readable.markdown : prependFrontmatter(edited.markdown, next.body),
    rewrites: readable.rewrites + edited.rewrites,
    rewrittenAssets: rewrite.rewritten,
  };
}

function findPropertyLinkStarts(page: PageFrontmatter | null) {
  const inRegion = new Set<number>();
  const inValue = new Map<number, ReadonlySet<number>>();
  const region = page?.region ?? '';
  const lineStarts = lineStartsOf(region);
  for (const { node, range, links } of page ? propertyLinks(page.map) : []) {
    const position = scalarPositions(region, node, range);
    const offsets = links.flatMap(({ segment, offset, embed }) =>
      segment.type === 'autolink' || embed ? [] : [offset],
    );
    for (const offset of offsets) inRegion.add(position.startAt(offset));
    inValue.set(range[0], new Set(offsets));
  }
  return {
    inRow: (row: number, column: number) => {
      const lineStart = lineStarts[row - 1];
      return lineStart !== undefined && inRegion.has(lineStart + column);
    },
    inRegion: (at: number) => inRegion.has(at),
    inValue: (scalarStart: number, offset: number) =>
      inValue.get(scalarStart)?.has(offset) === true,
  };
}

interface QuotedScalar {
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

const YAML_UNSAFE_LITERAL_RE = /[\u007f-\u009f\u2028\u2029\ufeff]/g;

function doubleQuotedLiteral(value: string): string {
  return JSON.stringify(value).replace(
    YAML_UNSAFE_LITERAL_RE,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
  return starts;
}

function rowOf(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

function quotedScalars(map: YAMLMap): QuotedScalar[] {
  const scalars: QuotedScalar[] = [];
  visit(map, {
    Scalar(key, node) {
      if (key === 'key' || typeof node.value !== 'string' || !node.range) return;
      if (node.type !== Scalar.QUOTE_SINGLE && node.type !== Scalar.QUOTE_DOUBLE) return;
      scalars.push({ start: node.range[0], end: node.range[1], value: node.value });
    },
  });
  return scalars.sort((a, b) => a.start - b.start);
}

function keepFrontmatterReadable(
  original: string,
  rewritten: RenameRewriteResult,
  rewrite: {
    readonly written: (text: string, from: number) => RenameRewriteResult;
    readonly decoded: (scalar: QuotedScalar) => RenameRewriteResult;
  },
): RenameRewriteResult {
  const { frontmatter: head } = stripFrontmatter(original);
  if (head === '' || rewritten.markdown.startsWith(head)) return rewritten;
  const before = readPageFrontmatter(original);
  if (before === null) return rewritten;
  const after = readPageFrontmatter(rewritten.markdown);
  if (after !== null && !after.region.includes("''")) return rewritten;
  const writtenScalars = after && quotedScalars(after.map);

  const region = before.region;
  const lineStarts = lineStartsOf(region);
  const regionRows = lineStarts.length - 1;
  const originalLines = region.split('\n', regionRows);
  const markdownLines = rewritten.markdown.split('\n');
  const rewrittenLines = markdownLines.slice(1, regionRows + 1);
  const changedRows = new Set(
    originalLines.flatMap((line, row) => (rewrittenLines[row] === line ? [] : [row])),
  );
  const repairedRows = new Set<number>();
  const repairs = quotedScalars(before.map).flatMap((scalar, index) => {
    const written = writtenScalars?.[index];
    if (written && (region[scalar.start] !== "'" || written.value === scalar.value)) return [];
    const first = rowOf(lineStarts, scalar.start);
    const last = rowOf(lineStarts, scalar.end);
    let touched = false;
    for (let row = first; row <= last; row++) touched ||= changedRows.has(row);
    if (!touched) return [];
    const next = rewrite.decoded(scalar);
    if (next.markdown === scalar.value || next.markdown === written?.value) return [];
    for (let row = first; row <= last; row++) repairedRows.add(row);
    return [{ ...scalar, next }];
  });
  if (repairs.length === 0) return rewritten;

  let rewrites = rewritten.rewrites;
  for (const row of repairedRows)
    rewrites -= rewrite.written(originalLines[row] ?? '', lineStarts[row] ?? 0).rewrites;
  const rewriteGap = (gap: string, from: number) =>
    gap
      .split('\n')
      .map((piece, index) => {
        const row = rowOf(lineStarts, from) + index;
        if (!repairedRows.has(row)) return rewrittenLines[row] ?? piece;
        const next = rewrite.written(piece, index === 0 ? from : (lineStarts[row] ?? 0));
        rewrites += next.rewrites;
        return next.markdown;
      })
      .join('\n');
  let repaired = '';
  let at = 0;
  for (const scalar of repairs) {
    repaired += rewriteGap(region.slice(at, scalar.start), at);
    repaired += doubleQuotedLiteral(scalar.next.markdown);
    rewrites += scalar.next.rewrites;
    at = scalar.end;
  }
  repaired += rewriteGap(region.slice(at), at);
  const body = markdownLines.slice(regionRows + 2).join('\n');
  const markdown = `${before.opening}${repaired}${before.closing}${body}`;
  return readPageFrontmatter(markdown) === null ? rewritten : { markdown, rewrites };
}

interface CoverRewrite {
  readonly asset: string;
  readonly value: string;
}

function rewriteCoverReference(reference: string, moves: AssetMoveLookup): CoverRewrite | null {
  const path = coverBrainPath(reference);
  const move = path === null ? undefined : moves(path);
  if (move === undefined) return null;
  if (reference.startsWith('/')) return { asset: move.from, value: `/${move.to}` };
  if (reference.startsWith('./')) return { asset: move.from, value: `./${move.to}` };
  return { asset: move.from, value: move.to };
}

function rewriteCoverValue(value: string, moves: AssetMoveLookup): CoverRewrite | null {
  const reference = value.trim();
  const lead = value.slice(0, value.length - value.trimStart().length);
  const trail = value.slice(value.trimEnd().length);
  const wiki = parseWikiLink(reference);
  if (wiki === null) {
    const next = rewriteCoverReference(reference, moves);
    return next === null ? null : { asset: next.asset, value: `${lead}${next.value}${trail}` };
  }
  const targetAt = reference.indexOf(wiki.target, 2);
  const next = rewriteCoverReference(wiki.target, moves);
  if (next === null || targetAt === -1 || !wikiLinkHoldsTarget(next.value)) return null;
  const after = reference.slice(targetAt + wiki.target.length);
  return {
    asset: next.asset,
    value: `${lead}${reference.slice(0, targetAt)}${next.value}${after}${trail}`,
  };
}

function yamlScalarInStyle(type: Scalar.Type | undefined, value: string): string {
  if (type === Scalar.PLAIN) return value;
  if (type === Scalar.QUOTE_SINGLE) return singleQuotedYamlScalar(value);
  return doubleQuotedYamlScalar(value);
}

interface CoverEdit {
  readonly item: number;
  readonly start: number;
  readonly end: number;
  readonly type: Scalar.Type | undefined;
  readonly value: string;
  readonly asset: string;
}

function applyCoverEdits(
  region: string,
  edits: readonly CoverEdit[],
  render: (edit: CoverEdit) => string,
): string | null {
  let edited = '';
  let at = 0;
  for (const edit of edits) {
    edited += region.slice(at, edit.start) + render(edit);
    at = edit.end;
  }
  edited += region.slice(at);
  const items = readFrontmatterMap(edited)?.items;
  const readsBack = edits.every(({ item, value }) => {
    const node = items?.[item]?.value;
    return isScalar(node) && node.value === value;
  });
  return readsBack ? edited : null;
}

export function rewriteAssetCoverForRename(
  markdown: string,
  oldAssetPath: string,
  newAssetPath: string,
): RenameRewriteResult {
  const rewritten = rewriteAssetCoverForMoves(markdown, new Map([[oldAssetPath, newAssetPath]]));
  return { markdown: rewritten.markdown, rewrites: rewritten.rewrites };
}

export function rewriteAssetCoverForMoves(
  markdown: string,
  moves: ReadonlyMap<string, string>,
): AssetMovesRewriteResult {
  return rewriteAssetCoverWithLookup(markdown, assetMoveLookup(moves));
}

function coverValues(markdown: string): ReadonlyMap<number, string> {
  const frontmatter = readPageFrontmatter(markdown);
  if (frontmatter === null) return new Map();
  return new Map(pageCoverScalars(frontmatter.map).map(({ item, node }) => [item, node.value]));
}

function rewriteAssetCoverWithLookup(
  markdown: string,
  lookup: AssetMoveLookup,
  before?: ReadonlyMap<number, string>,
): AssetMovesRewriteResult {
  const unchanged = { markdown, rewrites: 0, rewrittenAssets: new Set<string>() };
  const frontmatter = readPageFrontmatter(markdown);
  if (frontmatter === null) return unchanged;
  const original = frontmatter.region;

  const edits: CoverEdit[] = [];
  for (const { item, node } of pageCoverScalars(frontmatter.map)) {
    if (before !== undefined && before.get(item) !== node.value) continue;
    if (node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED) continue;
    const rewritten = rewriteCoverValue(node.value, lookup);
    if (rewritten === null) continue;
    edits.push({
      item,
      start: node.range[0],
      end: node.range[1],
      type: node.type,
      value: rewritten.value,
      asset: rewritten.asset,
    });
  }
  if (edits.length === 0) return unchanged;

  const region =
    applyCoverEdits(original, edits, ({ type, value }) => yamlScalarInStyle(type, value)) ??
    applyCoverEdits(original, edits, ({ value }) => doubleQuotedYamlScalar(value));
  if (region === null) return unchanged;
  return {
    markdown: `${frontmatter.opening}${region}${frontmatter.closing}${frontmatter.body}`,
    rewrites: edits.length,
    rewrittenAssets: new Set(edits.map(({ asset }) => asset)),
  };
}

export function rewriteAssetLinksForMoves(
  markdown: string,
  page: AssetLinkingPage,
  context: AssetMoveRewriteContext,
): AssetMovesRewriteResult {
  const body = rewriteAssetReferencesForMoves(markdown, page, context);
  const { frontmatter: head } = stripFrontmatter(markdown);
  const headChanged = head !== '' && !body.markdown.startsWith(head);
  const cover = rewriteAssetCoverWithLookup(
    body.markdown,
    context.move,
    headChanged ? coverValues(markdown) : undefined,
  );
  return {
    markdown: cover.markdown,
    rewrites: body.rewrites + cover.rewrites,
    rewrittenAssets: new Set([...body.rewrittenAssets, ...cover.rewrittenAssets]),
  };
}

function linksToAnyAsset(
  href: string,
  sourceDocumentPath: string,
  assetPaths: ReadonlySet<string>,
  literal: boolean,
): boolean {
  const resolved = resolveAssetBrainPath(href, sourceDocumentPath, { literal });
  return resolved !== null && assetPaths.has(resolved);
}

const VOID_HTML_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);
const INTRINSIC_TAG_NAME_RE = /^<([a-z][a-z0-9-]*)(?=[\s/>])/;
const TAG_SPACE_RE = /\s+/y;
const TAG_ATTRIBUTE_NAME_RE = /[A-Za-z_:][\w.:-]*/y;
const TAG_VALUE_SEPARATOR_RE = /\s*=\s*/y;
const HTML_LITERAL_VALUE_RE = /"[^"]*"|'[^']*'|[^\s"'=<>`]+/y;
const JSX_LITERAL_VALUE_RE = /"[^"]*"|'[^']*'/y;
const TAG_CLOSE_RE = /\s*\/?>$/y;
const PRIMARY_ASSET_ATTRIBUTES: ReadonlySet<string> = new Set(['href', 'src']);

function stickyEnd(re: RegExp, text: string, at: number): number | null {
  re.lastIndex = at;
  return re.test(text) ? re.lastIndex : null;
}

function attributeValueEnd(
  tag: string,
  closes: Int32Array,
  at: number,
  literalValue: RegExp,
): number | null {
  if (tag[at] !== '{') return stickyEnd(literalValue, tag, at);
  const close = closes[at] ?? -1;
  return close === -1 ? null : close + 1;
}

function attributeEnd(
  tag: string,
  closes: Int32Array,
  at: number,
  literalValue: RegExp,
): number | null {
  if (tag[at] === '{') return attributeValueEnd(tag, closes, at, literalValue);
  const named = stickyEnd(TAG_ATTRIBUTE_NAME_RE, tag, at);
  if (named === null) return null;
  const separated = stickyEnd(TAG_VALUE_SEPARATOR_RE, tag, named);
  return separated === null ? named : attributeValueEnd(tag, closes, separated, literalValue);
}

function holdsOnlyAttributes(tag: string, at: number, literalValue: RegExp): boolean {
  const closes = braceCloses(tag);
  let idx: number | null = at;
  while (idx !== null && stickyEnd(TAG_CLOSE_RE, tag, idx) === null) {
    const spaced = stickyEnd(TAG_SPACE_RE, tag, idx);
    idx = spaced === null ? null : attributeEnd(tag, closes, spaced, literalValue);
  }
  return idx !== null;
}

function isOneChildlessElement(tag: string): boolean {
  const name = INTRINSIC_TAG_NAME_RE.exec(tag)?.[1];
  if (name === undefined || !holdsOnlyAttributes(tag, name.length + 1, HTML_LITERAL_VALUE_RE))
    return false;
  return VOID_HTML_ELEMENTS.has(name) || tag.endsWith('/>');
}

function isOneSelfClosingJsxElement(tag: string): boolean {
  const name = INTRINSIC_TAG_NAME_RE.exec(tag)?.[1];
  return (
    name !== undefined &&
    tag.endsWith('/>') &&
    holdsOnlyAttributes(tag, name.length + 1, JSX_LITERAL_VALUE_RE)
  );
}

function removeHtmlAssetAttrsInTag(
  tag: string,
  sourceDocumentPath: string,
  assetPaths: ReadonlySet<string>,
  isOneElement: (tag: string) => boolean,
): RenameRewriteResult {
  let rewrites = 0;
  let removedPrimary = false;
  let keptPrimary = false;
  const cleared = replaceTagReferenceAttrs(tag, ({ prefix, name, value, quote }) => {
    const primary = PRIMARY_ASSET_ATTRIBUTES.has(name.toLowerCase());
    if (!linksToAnyAsset(value, sourceDocumentPath, assetPaths, false)) {
      keptPrimary ||= primary;
      return null;
    }
    rewrites++;
    removedPrimary ||= primary;
    if (quote === "'") return `${prefix}''`;
    if (quote === '“') return `${prefix}“”`;
    return `${prefix}""`;
  });
  if (removedPrimary && !keptPrimary && isOneElement(tag)) {
    return { markdown: '', rewrites };
  }
  return { markdown: cleared, rewrites };
}

function removeAssetReferencesInLine(
  line: string,
  sourceDocumentPath: string,
  assetPaths: ReadonlySet<string>,
  embedsRemovedFile: (target: string) => boolean,
  referenceUses: ReferenceUses | undefined,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  let tagsFrom = 0;
  const tagEndAt = tagEndScanner(line);
  const jsxTagEndAt = tagEndScanner(line, JSX_TAG_READING);
  const htmlTagEndAt = tagEndScanner(line, HTML_TAG_READING);
  const linkOrImageAt = linkOrImageScanner(line, referenceUses);
  const opaqueSpanEndAt = opaqueSpanScanner(line);
  const commentEndAt = htmlCommentEndScanner(line);

  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = referenceUses?.get(idx)?.end ?? opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }

    const wikiLink = readWikiLinkAt(line, idx);
    if (wikiLink) {
      const { embed, target } = wikiLink;
      const pointsToRemoved = wikiEmbedNamesPlace(target)
        ? embedsRemovedFile(target)
        : linksToAnyAsset(target, sourceDocumentPath, assetPaths, true);
      if (embed && pointsToRemoved) replaceUntil(walk, wikiLink.end, '', 1);
      else keepUntil(walk, wikiLink.end);
      continue;
    }

    const commentEnd = commentEndAt(idx);
    if (commentEnd !== null) {
      keepUntil(walk, commentEnd);
      continue;
    }

    if (line[idx] === '<' && idx >= tagsFrom) {
      const tagStart = idx;
      const tagEnd = tagEndAt(tagStart);
      if (tagEnd !== null) {
        tagsFrom = tagEnd + 1;
        const removed = removeHtmlAssetAttrsInTag(
          line.slice(tagStart, tagEnd + 1),
          sourceDocumentPath,
          assetPaths,
          (tag) =>
            jsxTagEndAt(tagStart) === tagEnd &&
            (htmlTagEndAt(tagStart) === tagEnd
              ? isOneChildlessElement(tag)
              : isOneSelfClosingJsxElement(tag)),
        );
        if (removed.rewrites > 0) {
          replaceUntil(walk, tagEnd + 1, removed.markdown, removed.rewrites);
          continue;
        }
      }
    }

    const match = linkOrImageAt(idx);
    if (match) {
      const words = match.image
        ? { markdown: '', rewrites: 0 }
        : removeAssetReferencesInLine(
            match.label,
            sourceDocumentPath,
            assetPaths,
            embedsRemovedFile,
            undefined,
          );
      const removed = linksToAnyAsset(match.href, sourceDocumentPath, assetPaths, false);
      if (removed || (words.rewrites > 0 && words.markdown.trim() === '')) {
        const keptPicture = /!\[|<img\b/i.test(words.markdown) ? words.markdown : '';
        replaceUntil(walk, match.end, keptPicture, words.rewrites + Number(removed));
      } else {
        replaceWords(walk, match, words);
        keepUntil(walk, match.end);
      }
      continue;
    }

    keepUntil(walk, idx + 1);
  }

  return finishLineWalk(walk);
}

export function removeAssetReferences(
  markdown: string,
  sourceDocumentPath: string,
  assetPaths: readonly string[],
  embeddedFile: WikiEmbedFileResolver = createWikiEmbedResolver(assetPaths),
): RenameRewriteResult {
  const paths = new Set(assetPaths);
  const removedKeys = new Set(assetPaths.map(wikiAssetPathKey));
  const embedsRemovedFile = (target: string) => {
    const file = embeddedFile(target, sourceDocumentPath);
    return file !== null && removedKeys.has(wikiAssetPathKey(file));
  };
  const references = markdownReferences(markdown);
  const isFenced = createCodeFenceTracker();
  let rewrites = 0;

  const kept = splitLines(markdown)
    .map(({ line, ending }, row) => {
      if (isFenced(line) || references?.definitionLines.has(row)) return `${line}${ending}`;
      const removed = removeAssetReferencesInLine(
        line,
        sourceDocumentPath,
        paths,
        embedsRemovedFile,
        references?.uses.get(row),
      );
      if (removed.rewrites === 0) return `${line}${ending}`;
      rewrites += removed.rewrites;
      return removed.markdown.trim() === '' ? '' : `${removed.markdown}${ending}`;
    })
    .join('');

  return { markdown: kept, rewrites };
}

function topLevelKey(pair: YAMLMap['items'][number]): string | null {
  return isScalar(pair.key) && typeof pair.key.value === 'string' ? pair.key.value : null;
}

function pairLineSpan(region: string, pair: YAMLMap['items'][number]): [number, number] | null {
  if (!isScalar(pair.key) || !pair.key.range || !isScalar(pair.value) || !pair.value.range)
    return null;
  if (pair.key.anchor !== undefined || pair.value.anchor !== undefined) return null;
  const start = region.lastIndexOf('\n', pair.key.range[0] - 1) + 1;
  const newline = region.indexOf('\n', pair.value.range[1]);
  return [start, newline === -1 ? region.length : newline + 1];
}

export function removeAssetCover(
  markdown: string,
  assetPaths: readonly string[],
): RenameRewriteResult {
  const unchanged = { markdown, rewrites: 0 };
  const paths = new Set(assetPaths);
  const frontmatter = readPageFrontmatter(markdown);
  if (frontmatter === null || frontmatter.map.flow) return unchanged;
  const original = frontmatter.region;
  const map = frontmatter.map;

  const removedCovers = new Set<string>();
  const doomed = new Set<number>();
  for (const [item, pair] of map.items.entries()) {
    const key = topLevelKey(pair);
    if (key === null || !PAGE_COVER_KEYS.has(key)) continue;
    if (!isScalar(pair.value) || typeof pair.value.value !== 'string') continue;
    if (pair.value.type === Scalar.BLOCK_LITERAL || pair.value.type === Scalar.BLOCK_FOLDED)
      continue;
    const path = coverValuePath(pair.value.value);
    if (path === null || !paths.has(path)) continue;
    doomed.add(item);
    removedCovers.add(key);
  }
  if (doomed.size === 0) return unchanged;
  for (const [item, pair] of map.items.entries()) {
    const key = topLevelKey(pair);
    if (key?.endsWith('_y') && removedCovers.has(key.slice(0, -2))) doomed.add(item);
  }

  const spans: [number, number][] = [];
  for (const item of doomed) {
    const span = pairLineSpan(original, map.items[item]);
    if (span === null) return unchanged;
    spans.push(span);
  }
  let region = original;
  for (const [start, end] of spans.sort((a, b) => b[0] - a[0]))
    region = `${region.slice(0, start)}${region.slice(end)}`;

  return {
    markdown: `${frontmatter.opening}${region}${frontmatter.closing}${frontmatter.body}`,
    rewrites: removedCovers.size,
  };
}

export interface SourceMoveTargets {
  readonly hasTargetBefore?: (path: string) => boolean;
  readonly pages?: ReadonlyMap<string, string>;
  readonly files?: ReadonlyMap<string, string>;
  readonly folder?: FolderLinkDestination;
  readonly canonical?: CanonicalPath;
  readonly repair?: LinkRepairRule;
}

interface MoveLookup {
  readonly hasTargetBefore: (path: string) => boolean;
  readonly page: (documentPath: string) => string | undefined;
  readonly file: (path: string) => string | undefined;
  readonly folder: FolderLinkDestination;
  readonly repair: LinkRepairRule | undefined;
}

const foldedFileMoves = new WeakMap<ReadonlyMap<string, string>, ReadonlyMap<string, string>>();

function foldFileMoves(files: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const known = foldedFileMoves.get(files);
  if (known) return known;
  const folded = new Map([...files].map(([from, to]) => [foldCatalogName(from), to] as const));
  foldedFileMoves.set(files, folded);
  return folded;
}

function moveLookup(targets: SourceMoveTargets): MoveLookup {
  const canonical = targets.canonical ?? exactPath;
  const files = targets.files === undefined ? undefined : foldFileMoves(targets.files);
  return {
    hasTargetBefore: (path) => targets.hasTargetBefore?.(path) === true,
    page: (documentPath) => targets.pages?.get(canonical(documentPath)),
    file: (path) => files?.get(foldCatalogName(path)),
    folder: targets.folder ?? (() => undefined),
    repair: targets.repair,
  };
}

function movedTargetPath(path: string, lookup: MoveLookup): string | undefined {
  const movedFile = lookup.file(path);
  if (movedFile !== undefined) return movedFile;
  const movedPage = lookup.page(path);
  return movedPage === undefined ? undefined : linkTextFor(path, movedPage, lookup.repair?.pageAt);
}

function isUnmatchedPastedUrl(href: string, path: string, lookup: MoveLookup): boolean {
  if (!href.startsWith('[')) return false;
  const link = readMarkdownLinkAt(href, 0);
  const external =
    link === null
      ? href.endsWith(']') && isExternalHref(href.slice(1, -1))
      : link.end === href.length && isExternalHref(link.href);
  return external && !lookup.hasTargetBefore(path);
}

function rebaseSourceMoveHref(
  value: string,
  oldSourcePath: string,
  newSourcePath: string,
  lookup: MoveLookup,
  options: { literal: boolean; encodePath?: boolean },
): string | null {
  const oldTarget = resolveAssetBrainPath(value, oldSourcePath, { literal: options.literal });
  if (oldTarget === null) return null;
  if (isUnmatchedPastedUrl(value, oldTarget, lookup)) return null;
  const movedTarget = movedTargetPath(oldTarget, lookup);
  const movedFolder = movedTarget === undefined ? lookup.folder(value, oldTarget) : undefined;
  const nextTarget = movedTarget ?? movedFolder?.folder ?? oldTarget;
  const fromNewSource = resolveAssetBrainPath(value, newSourcePath, {
    literal: options.literal,
  });
  if (fromNewSource !== null && sameBrainPath(fromNewSource, nextTarget)) return null;
  if (lookup.repair?.mayChange(oldTarget, fromNewSource) === false) return null;
  const next =
    movedFolder !== undefined
      ? recomputeRelativeFolderHref(value, newSourcePath, movedFolder)
      : movedTarget === undefined && endsWithSlash(value)
        ? recomputeRelativeDocHref(value, newSourcePath, oldTarget, '/')
        : buildAssetHrefFromSource(value, newSourcePath, nextTarget, options);
  return next === value ? null : next;
}

function rebaseOutboundMarkdownHref(
  href: string,
  oldSourcePath: string,
  newSourcePath: string,
  lookup: MoveLookup,
): string | null {
  const resolved = resolveInternalHrefPath(href, oldSourcePath);
  if (resolved === null) return null;
  if (isUnmatchedPastedUrl(href, resolved.documentPath, lookup)) return null;
  const movedPage = lookup.page(resolved.documentPath);
  const movedFolder =
    movedPage === undefined ? lookup.folder(href, resolved.documentPath) : undefined;
  const desired = movedPage ?? movedFolder?.folder ?? resolved.documentPath;
  const fromNewSource = resolveInternalHrefPath(href, newSourcePath);
  if (fromNewSource !== null && sameBrainPath(fromNewSource.documentPath, desired)) return null;
  if (lookup.repair?.mayChange(resolved.documentPath, fromNewSource?.documentPath) === false)
    return null;
  const next =
    movedFolder !== undefined
      ? recomputeRelativeFolderHref(href, newSourcePath, movedFolder)
      : movedPage !== undefined
        ? recomputeRelativePageHref(href, newSourcePath, movedPage, lookup.repair?.pageAt)
        : recomputeRelativeDocHref(href, newSourcePath, desired, endsWithSlash(href) ? '/' : '');
  return next === href ? null : next;
}

interface PropertyLinkEdit {
  readonly start: number;
  readonly length: number;
  readonly replacement: string;
}

function propertyHrefEdit(
  segment: Extract<PropertyLink, { type: 'link' }>,
  next: string | null,
): PropertyLinkEdit | null {
  if (next === null || next === segment.url) return null;
  const raw = readMarkdownLinkAt(segment.raw, 0)?.hrefRaw ?? segment.url;
  const withoutAngles = (href: string) => (href.startsWith('<') ? href.slice(1, -1) : href);
  const path = splitInternalHrefPathAndSuffix(withoutAngles(raw)).pathPart;
  return {
    start: segment.raw.indexOf(path, segment.text.length + 3),
    length: path.length,
    replacement: withoutAngles(
      formatDestination(raw, splitInternalHrefPathAndSuffix(next).pathPart),
    ),
  };
}

function propertyFileEdit(
  segment: PropertyLink,
  rewrite: AssetHrefRewrite,
): PropertyLinkEdit | null {
  if (segment.type === 'link')
    return propertyHrefEdit(
      segment,
      rewriteAssetHrefForRename(segment.url, rewrite, { literal: false }),
    );
  const next = rewriteWikiAssetTarget(segment.target, rewrite, false);
  if (next === null || !wikiLinkStillReaches(segment, next.href)) return null;
  rewrite.rewritten.add(next.move.from);
  return {
    start: segment.raw.indexOf(segment.target, 2),
    length: segment.target.length,
    replacement: next.href,
  };
}

function propertyTargetEdit(
  segment: PropertyLink,
  source: string,
  nextSource: string,
  context: WikiRenameContext,
  lookup: MoveLookup,
): PropertyLinkEdit | null {
  if (segment.type === 'wikilink') {
    const renamed = renamedWikiTarget(segment.target, source, nextSource, context, false);
    if (!renamed) return null;
    if (!wikiLinkHoldsTarget(renamed.nextTarget)) {
      const heading = segment.anchor && toWikiLinkSlug(segment.anchor);
      const href = buildRelativeMarkdownHref(nextSource, renamed.desired, heading);
      return {
        start: 0,
        length: segment.raw.length,
        replacement: `[${getWikiLinkText(segment)}](${href})`,
      };
    }
    const short = posix.basename(renamed.nextTarget);
    const keepShort =
      !segment.target.includes('/') &&
      renamed.original.includes('/') &&
      resolveRenameWikiTarget(short, nextSource, context.after, false) === renamed.desired;
    return {
      start: segment.raw.indexOf(segment.target, 2),
      length: segment.target.length,
      replacement: keepShort ? short : renamed.nextTarget,
    };
  }
  const next =
    source === nextSource
      ? renamedPageHref(segment.url, source, lookup.page, lookup.folder, lookup.repair?.pageAt)
      : resolveInternalHrefPath(segment.url, source) === null
        ? rebaseSourceMoveHref(segment.url, source, nextSource, lookup, { literal: false })
        : rebaseOutboundMarkdownHref(segment.url, source, nextSource, lookup);
  return propertyHrefEdit(segment, next);
}

function readsBackAs(written: string, value: string): boolean {
  const { errors, contents } = parseDocument(`- ${written}`);
  const item = isSeq(contents) && contents.items.length === 1 ? contents.items[0] : null;
  return errors.length === 0 && isScalar(item) && item.value === value;
}

function yamlContent(map: YAMLMap): unknown[] {
  const content: unknown[] = [];
  visit(map, (_, node) => {
    if (isScalar(node)) content.push(node.value);
    else if (isAlias(node)) content.push(node.source);
    else if (isCollection(node)) content.push(node.items.length);
  });
  return content;
}

function mayHoldPropertyLinks(frontmatter: string): boolean {
  return /[[\\]/.test(frontmatter);
}

export function rewritePropertyLinks(
  frontmatter: string,
  source: string,
  nextSource: string,
  context: WikiRenameContext,
  folders?: FolderLinkDestinations,
  files?: Pick<SourceMoveTargets, 'files' | 'hasTargetBefore'>,
): RenameRewriteResult {
  const page = mayHoldPropertyLinks(frontmatter) ? readPageProperties(frontmatter) : null;
  const staysInPlace = source === nextSource;
  const lookup = moveLookup({
    ...files,
    canonical: staysInPlace
      ? canonicalPathOfLinkToChange(context)
      : canonicalPathBeforeRename(context),
    pages: context.renames,
    folder: staysInPlace ? folders?.named : folders?.holding,
    repair: context.repair,
  });
  return editPropertyLinks(frontmatter, page, ({ segment }) =>
    propertyTargetEdit(segment, source, nextSource, context, lookup),
  );
}

function editPropertyLinks(
  frontmatter: string,
  page: PageFrontmatter | null,
  editOf: (link: { segment: PropertyLink; embed: boolean }) => PropertyLinkEdit | null,
): RenameRewriteResult {
  const unchanged = { markdown: frontmatter, rewrites: 0 };
  if (!page) return unchanged;
  let region = '';
  let keptFrom = 0;
  let rewrites = 0;
  for (const { node, range, links } of propertyLinks(page.map)) {
    const position = scalarPositions(page.region, node, range);
    const quoted = node.type === Scalar.QUOTE_DOUBLE || node.type === Scalar.QUOTE_SINGLE;
    let written = '';
    let writtenFrom = range[0];
    let value = '';
    let from = 0;
    for (const { segment, offset, embed } of links) {
      if (segment.type === 'autolink') continue;
      const edit = editOf({ segment, embed });
      if (!edit || edit.start < 0) continue;
      const start = offset + edit.start;
      const end = start + edit.length;
      written +=
        page.region.slice(writtenFrom, position.startAt(start)) +
        (quoted ? yamlScalarInStyle(node.type, edit.replacement).slice(1, -1) : edit.replacement);
      writtenFrom = position.endAt(end);
      value += node.value.slice(from, start) + edit.replacement;
      from = end;
      rewrites++;
    }
    if (from === 0) continue;
    value += node.value.slice(from);
    written += page.region.slice(writtenFrom, range[1]);
    const inFlowStyle = quoted || node.type === Scalar.PLAIN;
    region +=
      page.region.slice(keptFrom, range[0]) +
      (inFlowStyle && !readsBackAs(written, value)
        ? yamlScalarInStyle(Scalar.QUOTE_DOUBLE, value)
        : written);
    keptFrom = range[1];
    node.value = value;
  }
  if (!rewrites) return unchanged;
  region += page.region.slice(keptFrom);
  const check = readFrontmatterMap(region);
  if (!check || !isDeepStrictEqual(yamlContent(check), yamlContent(page.map))) return unchanged;
  return { markdown: page.opening + region + page.closing, rewrites };
}

export function rewriteOutboundMarkdownLinksForSourceMove(
  markdown: string,
  oldSourcePath: string,
  newSourcePath: string,
  targets: SourceMoveTargets = {},
): RenameRewriteResult {
  const lookup = moveLookup(targets);
  return rewritePageLinkDestinations(
    markdown,
    (href) => rebaseOutboundMarkdownHref(href, oldSourcePath, newSourcePath, lookup),
    () => null,
  );
}

function rebaseTagAttrsForSourceMove(
  tag: string,
  oldSourcePath: string,
  newSourcePath: string,
  lookup: MoveLookup,
): RenameRewriteResult {
  let rewrites = 0;
  const markdown = replaceTagReferenceAttrs(tag, ({ prefix, value, quote }) => {
    const nextValue = rebaseSourceMoveHref(value, oldSourcePath, newSourcePath, lookup, {
      literal: false,
    });
    const rendered = nextValue === null ? null : renderAttr(prefix, quote, nextValue);
    if (rendered === null) return null;
    rewrites++;
    return rendered;
  });
  return { markdown, rewrites };
}

function rebaseFileReferencesInLine(
  line: string,
  referenceUses: ReferenceUses | undefined,
  linkHref: HrefRewrite,
  imageHref: HrefRewrite,
  tag: (tag: string) => RenameRewriteResult,
): RenameRewriteResult {
  return rewriteSourceMoveFileSitesInLine(line, {
    referenceUses,
    tag,
    image: ({ href }) => imageHref(href),
    link: ({ href }) => linkHref(href),
  });
}

export function rebaseFileReferencesForSourceMove(
  markdown: string,
  oldSourcePath: string,
  newSourcePath: string,
  targets: SourceMoveTargets = {},
): RenameRewriteResult {
  if (oldSourcePath === newSourcePath) return { markdown, rewrites: 0 };
  const lookup = moveLookup(targets);
  const references = markdownReferences(markdown);
  const imageHref: HrefRewrite = (href) =>
    rebaseSourceMoveHref(href, oldSourcePath, newSourcePath, lookup, { literal: false });
  const linkHref: HrefRewrite = (href) =>
    resolveInternalHrefPath(href, oldSourcePath) === null ? imageHref(href) : null;
  const tag = (tag: string) =>
    rebaseTagAttrsForSourceMove(tag, oldSourcePath, newSourcePath, lookup);
  return rewriteLinesOutsideFences(markdown, (line, row) =>
    references?.definitionLines.has(row)
      ? rewriteDefinitionLine(line, references.destinations.get(row), linkHref, imageHref)
      : rebaseFileReferencesInLine(line, references?.uses.get(row), linkHref, imageHref, tag),
  );
}
