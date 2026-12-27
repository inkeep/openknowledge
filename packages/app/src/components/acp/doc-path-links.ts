import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { escapeRegExp } from '@inkeep/openknowledge-core/util/escape-regexp';
import {
  htmlAttributeUrl,
  isExternalHref,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import {
  decodeHrefAnchor,
  decodeHrefPath,
} from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import type { PluggableList } from 'unified';
import { sanitizePath } from '@/components/acp/follow-file';
import type { ListedPageFilenames } from '@/components/PageListContext';
import type { DocumentIndex } from '@/editor/document-index';
import type { Brain } from '@/lib/brain-paths';
import { hashFromDocPath } from '@/lib/doc-hash';

export type DocPathResolver = (candidate: string, isFullPath?: boolean) => DocumentPath | null;

const PATH_CHAR = String.raw`(?:(?!\p{DI})[\p{L}\p{M}\p{N}_.\\/@-])`;
const PLAIN_DIRECTORY = new RegExp(`^(?:[A-Za-z]:)?${PATH_CHAR}*$`, 'u');
const ANCHOR_CHAR = String.raw`(?:(?!\p{DI})[\p{L}\p{M}\p{N}_-])`;
const WORD_CHAR = String.raw`[\p{L}\p{M}\p{N}_]`;
const PAGE_END = `\\.(?:md|mdx|html|htm)(?!${WORD_CHAR})(?:#${ANCHOR_CHAR}+(?!${ANCHOR_CHAR}))?`;
const FULL_ADDRESS_START = String.raw`(?<![A-Za-z])(?:file|[A-Za-z]):[\\/]`;
const ADDRESS_CHAR = String.raw`[^\s"<>]`;
const NO_NAME_FOLLOWS = String.raw`(?!${ADDRESS_CHAR}*?[\\/\p{L}\p{M}])`;
const NO_PATH_FOLLOWS = String.raw`(?!${PATH_CHAR}*?[\\/\p{L}\p{M}])`;
const DOC_PATH_REGEX = new RegExp(
  `${FULL_ADDRESS_START}(?:${ADDRESS_CHAR}*${PAGE_END}${NO_NAME_FOLLOWS}|${ADDRESS_CHAR}*)|(?<!${PATH_CHAR})${PATH_CHAR}+${PAGE_END}`,
  'gu',
);
const LEADING_DOT_SEGMENTS_RE = /^(?:\.[\\/])+/;
const LEADING_PARENT_SEGMENTS_RE = /^(?:\.{1,2}[\\/])+/;
const MARKDOWN_EXT_RE = /\.(?:md|mdx)$/i;
const HTML_PAGE_EXT_RE = /\.(?:html|htm)$/i;

type ListedPaths = DocumentIndex;

export interface BuildDocPathResolverInput {
  readonly workspace: Brain | null;
  readonly documentIndex: DocumentIndex;
}

const resolversByIndex = new WeakMap<DocumentIndex, Map<string, DocPathResolver>>();
const resolverInfo = new WeakMap<
  DocPathResolver,
  {
    key: number;
    pattern: RegExp;
    resolveListedPath: DocPathResolver;
  }
>();

function normalizePath(path: string, workspace: Brain): string {
  return workspace.pathSeparator === '\\' ? path.replaceAll('\\', '/') : path;
}

function contentRoot(workspace: Brain): string {
  return normalizePath(workspace.contentDir, workspace).replace(/\/$/, '');
}

function prosePaths(workspace: Brain): RegExp {
  if (PLAIN_DIRECTORY.test(workspace.contentDir)) return DOC_PATH_REGEX;
  const prefix = escapeRegExp(`${contentRoot(workspace)}/`);
  const root =
    workspace.pathSeparator === '\\' ? prefix.replaceAll('/', String.raw`[\\/]`) : prefix;
  return new RegExp(
    `(?<!${PATH_CHAR}|[+)])@?${root}(${PATH_CHAR}+${PAGE_END})${NO_PATH_FOLLOWS}|${DOC_PATH_REGEX.source}`,
    'gu',
  );
}

export function buildDocPathResolver(input: BuildDocPathResolverInput): DocPathResolver | null {
  const { workspace, documentIndex } = input;
  if (workspace === null || documentIndex.paths.size === 0) return null;
  const at = `${workspace.pathSeparator}${workspace.contentDir}`;
  const known = resolversByIndex.get(documentIndex) ?? new Map<string, DocPathResolver>();
  resolversByIndex.set(documentIndex, known);
  const existing = known.get(at);
  if (existing !== undefined) return existing;
  const resolver = resolverOver(workspace, documentIndex);
  known.set(at, resolver);
  resolverInfo.set(resolver, {
    key: nextResolverKey(),
    pattern: prosePaths(workspace),
    resolveListedPath: (path) =>
      listedAt(sanitizePath(normalizePath(path, workspace)), documentIndex),
  });
  return resolver;
}

// precedent #project-scope-as-one-unit app-wide: a count of resolvers made, holding no brain data
let resolverCount = 0;
function nextResolverKey(): number {
  resolverCount += 1;
  return resolverCount;
}

function resolverOver(workspace: Brain, listed: ListedPaths): DocPathResolver {
  return (candidate, isFullPath) => {
    const hashIdx = candidate.indexOf('#');
    const path = (hashIdx === -1 ? candidate : candidate.slice(0, hashIdx))
      .replace(/^@/, '')
      .replace(LEADING_DOT_SEGMENTS_RE, '');
    if (!isPageFilePath(path)) return null;
    if (path.startsWith('../') || path.startsWith('..\\')) {
      return matchPathTail(path.replace(LEADING_PARENT_SEGMENTS_RE, ''), listed);
    }

    const asAbsolute = listedAt(contentRelativePath(path, workspace), listed);
    if (asAbsolute !== null || isFullPath) return asAbsolute;

    if (path.startsWith('/')) return listedAt(rootedPath(path), listed);

    const composed = joinWorkspaceRelative(workspace, path);
    if (composed !== null) {
      const composedPath = listedAt(contentRelativePath(composed, workspace), listed);
      if (composedPath !== null) return composedPath;
    }

    return matchPathTail(path, listed);
  };
}

function isPageFilePath(path: string): boolean {
  return MARKDOWN_EXT_RE.test(path) || HTML_PAGE_EXT_RE.test(path);
}

function listedAt(path: string | null, listed: ListedPaths): DocumentPath | null {
  return path === null ? null : (listed.listedPath(path) ?? null);
}

function contentRelativePath(path: string, workspace: Brain): string | null {
  const root = contentRoot(workspace);
  const normalized = normalizePath(path, workspace);
  if (!normalized.startsWith(`${root}/`)) return null;
  return sanitizePath(normalized.slice(root.length + 1));
}

function rootedPath(path: string): string | null {
  if (HTML_PAGE_EXT_RE.test(path)) {
    const name = path.replace(/^\/+/, '');
    return name === '' ? null : name;
  }
  return resolveAssetBrainPath(path, '', { literal: true });
}

function matchPathTail(path: string, listed: ListedPaths): DocumentPath | null {
  const tail = path.replaceAll('\\', '/');
  if (!isPageFilePath(tail)) return null;
  const exact = listed.listedPath(tail);
  if (exact !== undefined) return exact;
  const suffix = `/${tail}`;
  let match: DocumentPath | null = null;
  for (const listedPath of listed.paths) {
    if (listedPath.endsWith(suffix)) {
      if (match !== null) return null;
      match = listedPath;
    }
  }
  return match;
}

function joinWorkspaceRelative(workspace: Brain, relative: string): string | null {
  if (relative.startsWith('/') || relative.startsWith('\\')) return null;
  const normalizedRel = normalizePath(relative, workspace);
  const contentSegments = contentRoot(workspace).split('/');
  const relFirstSegment = normalizedRel.split('/')[0];
  if (relFirstSegment === undefined || relFirstSegment === '') return null;
  for (let i = contentSegments.length - 1; i >= 0; i -= 1) {
    if (contentSegments[i] === relFirstSegment) {
      const prefix = contentSegments.slice(0, i).join('/');
      return prefix === '' ? `/${normalizedRel}` : `${prefix}/${normalizedRel}`;
    }
  }
  return null;
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdastNode[];
}

interface DocPathLinkSettings {
  readonly resolver: DocPathResolver | null;
  readonly resolverKey: number | null;
  readonly listing?: ListedPageFilenames;
}

function docPathLinks({ resolver, listing }: DocPathLinkSettings) {
  return (tree: MdastNode): void => {
    const cloudPageFilenames = listing?.byFilename;
    const used = cloudPageFilenames === undefined ? resolver : null;
    if (used === null && cloudPageFilenames === undefined) return;
    try {
      rewriteNode(tree, used, cloudPageFilenames);
    } catch (err) {
      console.warn('[remarkDocPathLinks] rewrite failed, partial rewrites may remain', err);
    }
  };
}

export function remarkDocPathLinks(
  resolver: DocPathResolver | null,
): [typeof docPathLinks, DocPathLinkSettings] {
  return [
    docPathLinks,
    { resolver, resolverKey: resolver === null ? null : (resolverInfo.get(resolver)?.key ?? null) },
  ];
}

export function withCloudPageFilenames(
  plugins: PluggableList | undefined,
  listing: ListedPageFilenames | undefined,
): PluggableList | undefined {
  if (plugins === undefined || listing === undefined) return plugins;
  return plugins.map((plugin) =>
    Array.isArray(plugin) && plugin[0] === docPathLinks
      ? [docPathLinks, { ...(plugin[1] as DocPathLinkSettings), listing }]
      : plugin,
  );
}

function rewriteNode(
  node: MdastNode | undefined,
  resolver: DocPathResolver | null,
  cloudPageFilenames?: ReadonlyMap<string, DocumentPath>,
): void {
  if (node === undefined || node === null) return;
  const children = node.children;
  if (children === undefined) return;
  const next: MdastNode[] = [];
  for (const child of children) {
    if (child === undefined || child === null) continue;
    if (child.type === 'link' || child.type === 'definition') {
      let target: LinkTarget | null = null;
      if (typeof child.url === 'string') {
        if (resolver !== null) target = resolveLinkUrl(child.url, resolver);
        else if (cloudPageFilenames !== undefined)
          target = resolveCloudPageHref(child.url, cloudPageFilenames);
      }
      next.push(
        target === null ? child : { ...child, url: hashFromDocPath(target.path, target.anchor) },
      );
      continue;
    }
    if (resolver !== null && child.type === 'text' && typeof child.value === 'string') {
      next.push(...splitTextByPaths(child.value, resolver));
      continue;
    }
    if (resolver !== null && child.type === 'inlineCode' && typeof child.value === 'string') {
      const code = child.value.trim();
      const target = resolveTarget(code, resolver) ?? resolveLinkUrl(code, resolver);
      if (target === null) {
        next.push(child);
      } else {
        next.push({
          type: 'link',
          url: hashFromDocPath(target.path, target.anchor),
          title: null,
          children: [child],
        });
      }
      continue;
    }
    rewriteNode(child, resolver, cloudPageFilenames);
    next.push(child);
  }
  node.children = next;
}

const FILE_SCHEME = /^file:(?:\/\/(?:localhost)?)?(?=\/|[a-z]:)/i;
const FILE_DRIVE_SLASH = /^\/(?=[a-z]:(?:$|[/\\?]))/i;
const WINDOWS_DRIVE = /^[a-z]:(?:$|[/\\?])/i;

interface LinkTarget {
  path: DocumentPath;
  anchor: string | null;
}

function splitFragment(candidate: string): { path: string; anchor: string | null } {
  const hashIdx = candidate.indexOf('#');
  if (hashIdx === -1) return { path: candidate, anchor: null };
  return { path: candidate.slice(0, hashIdx), anchor: candidate.slice(hashIdx + 1) || null };
}

function resolveTarget(candidate: string, resolver: DocPathResolver): LinkTarget | null {
  const { path, anchor } = splitFragment(candidate);
  if (path === '') return null;
  const resolved = resolver(path);
  return resolved === null ? null : { path: resolved, anchor };
}

function hasOnlyNamedSegments(path: string): boolean {
  return (
    !path.includes('\\') &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

function withoutBrainRootPrefix(path: string): string {
  if (path.startsWith('./')) return path.slice(2);
  if (path.startsWith('/') && !path.startsWith('//')) return path.slice(1);
  return path;
}

function resolveCloudPageHref(
  url: string,
  filenames: ReadonlyMap<string, DocumentPath>,
): LinkTarget | null {
  const { path: authored, anchor } = splitFragment(url);
  const path = withoutBrainRootPrefix(authored);
  if (path.includes('?') || isExternalHref(path) || !hasOnlyNamedSegments(path)) return null;
  const decoded = decodeHrefPath(path);
  if (!hasOnlyNamedSegments(decoded)) return null;
  const listed = filenames.get(decoded);
  return listed === undefined
    ? null
    : { path: listed, anchor: anchor === null ? null : decodeHrefAnchor(anchor) };
}

function resolveLinkUrl(url: string, resolver: DocPathResolver): LinkTarget | null {
  const { path: rawPath, anchor } = splitFragment(url);
  if (rawPath === '') return null;
  const isFileUrl = FILE_SCHEME.test(rawPath);
  const path = isFileUrl ? rawPath.replace(FILE_SCHEME, '').replace(FILE_DRIVE_SLASH, '') : rawPath;
  if (isForeignScheme(path)) return null;
  const decoded = decodeHrefPath(path);
  if (isForeignScheme(decoded)) return null;
  const resolved = resolver(decoded, isFileUrl);
  return resolved === null
    ? null
    : { path: resolved, anchor: anchor === null ? null : decodeHrefAnchor(anchor) };
}

function drivePathsFromRoot(node: MdastNode): void {
  if ((node.type === 'link' || node.type === 'definition') && node.url !== undefined) {
    if (WINDOWS_DRIVE.test(node.url)) node.url = `/${node.url.replaceAll('\\', '/')}`;
  }
  for (const child of node.children ?? []) drivePathsFromRoot(child);
}

export function remarkWindowsPathLinks() {
  return drivePathsFromRoot;
}

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function asUrlParserReads(href: string): string {
  return htmlAttributeUrl(href).replace(/[\t\n\r]/g, '');
}

function anchorHref(node: HastNode): string | null {
  const href = node.properties?.href;
  return node.type === 'element' && node.tagName === 'a' && typeof href === 'string' ? href : null;
}

function isRelativePageHref(href: string): boolean {
  const path = href.split(/[?#]/, 1)[0] ?? '';
  const parsedPath = asUrlParserReads(href).split(/[?#]/, 1)[0] ?? '';
  return (
    !path.startsWith('/') && !isExternalHref(path) && isPageFilePath(decodeHrefPath(parsedPath))
  );
}

function isNetworkPathHref(href: string): boolean {
  return href.startsWith('/') && /^[\\/]{2}/.test(asUrlParserReads(href));
}

function unwrapAnchors(node: HastNode, unwraps: (href: string) => boolean): void {
  if (node.children === undefined) return;
  node.children = node.children.flatMap((child) => {
    const href = anchorHref(child);
    return href !== null && unwraps(href) ? (child.children ?? []) : [child];
  });
  for (const child of node.children) unwrapAnchors(child, unwraps);
}

export function rehypeUnmatchedRelativePageLinksAsText() {
  return (tree: HastNode) => unwrapAnchors(tree, isRelativePageHref);
}

function isFileUrlHref(href: string): boolean {
  return /^file:/i.test(asUrlParserReads(href));
}

export const FULL_PATH_FRAGMENT = '#full-path';

function fileUrlsAsPaths(node: HastNode): void {
  const href = anchorHref(node);
  if (href !== null && node.properties !== undefined && isFileUrlHref(href)) {
    const url = URL.parse(href);
    if (url?.hostname === '' || url?.hostname === 'localhost')
      node.properties.href = `${url.pathname}${FULL_PATH_FRAGMENT}`;
  }
  for (const child of node.children ?? []) fileUrlsAsPaths(child);
}

export function rehypeFileUrlLinks() {
  return (tree: HastNode) => {
    if (window.okDesktop?.shell !== undefined) fileUrlsAsPaths(tree);
    unwrapAnchors(tree, isFileUrlHref);
  };
}

export function rehypeNetworkPathLinksAsText() {
  return (tree: HastNode) => unwrapAnchors(tree, isNetworkPathHref);
}

function fromBrainRoot(href: string): string {
  if (href === '' || /^[/#?]/.test(href) || isExternalHref(href)) return href;
  const resolved = URL.parse(href, 'http://brain.invalid/');
  return resolved === null ? href : `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

function resolveRelativeAnchors(node: HastNode): void {
  const href = anchorHref(node);
  if (href !== null && node.properties !== undefined) node.properties.href = fromBrainRoot(href);
  for (const child of node.children ?? []) resolveRelativeAnchors(child);
}

export function rehypeRelativeLinksFromBrainRoot() {
  return resolveRelativeAnchors;
}

export function isPagePathHref(href: string): boolean {
  if (!href.startsWith('/')) return false;
  return isPageFilePath(decodeHrefPath(href.split(/[?#]/, 1)[0] ?? ''));
}

function isForeignScheme(path: string): boolean {
  return isExternalHref(path) && !WINDOWS_DRIVE.test(path);
}

function splitTextByPaths(value: string, resolver: DocPathResolver): MdastNode[] {
  const out: MdastNode[] = [];
  let cursor = 0;
  const info = resolverInfo.get(resolver);
  for (const match of value.matchAll(info?.pattern ?? DOC_PATH_REGEX)) {
    const [candidate, relative] = match;
    const start = match.index;
    const target =
      relative !== undefined && info !== undefined
        ? resolveTarget(relative, info.resolveListedPath)
        : resolveLinkUrl(candidate, resolver);
    if (target !== null) {
      if (start > cursor) {
        out.push({ type: 'text', value: value.slice(cursor, start) });
      }
      out.push({
        type: 'link',
        url: hashFromDocPath(target.path, target.anchor),
        title: null,
        children: [{ type: 'text', value: candidate }],
      });
      cursor = start + candidate.length;
    }
  }
  if (cursor === 0) return [{ type: 'text', value }];
  if (cursor < value.length) {
    out.push({ type: 'text', value: value.slice(cursor) });
  }
  return out;
}
