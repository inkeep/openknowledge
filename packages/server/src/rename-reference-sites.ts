import { posix } from 'node:path';
import {
  createCodeFenceTracker,
  fmRegionSizeError,
  parseWikiLink,
  SUPPORTED_DOC_EXTENSIONS,
} from '@inkeep/openknowledge-core';
import { inlineCodeEndScanner } from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import {
  type TagAttrReplacer,
  visitTagReferenceAttrs,
} from '@inkeep/openknowledge-core/markdown/raw-html';
import {
  formatAngleDestination,
  formatRawDestination,
  type JsxSrcRefTagSpec,
  type PropertyInlineSegment,
  stripFrontmatter,
  tokenizePropertyInlineLinks,
} from '@inkeep/openknowledge-core/rename-links';
import { isAlias, isMap, isScalar, isSeq, parseDocument, Scalar, type YAMLMap } from 'yaml';
import {
  createJsxSrcAttrRe,
  isExternalJsxSrcValue,
  jsxSrcRefTagScanner,
} from './jsx-src-ref-tags.ts';
import {
  type MarkdownLinkMatch,
  markdownLinkScanner,
  type ReferenceUses,
  readWikiLinkAt,
  type WikiLinkMatch,
} from './link-syntax.ts';
import { markdownReferences } from './local-target-occurrences.ts';

export interface RenameRewriteResult {
  markdown: string;
  rewrites: number;
}

export function splitLines(markdown: string): Array<{ line: string; ending: string }> {
  const parts = markdown.split(/(\r\n|\r|\n)/);
  const lines: Array<{ line: string; ending: string }> = [];

  for (let i = 0; i < parts.length; i += 2) {
    lines.push({
      line: parts[i] ?? '',
      ending: parts[i + 1] ?? '',
    });
  }

  return lines;
}

interface MarkdownLine {
  readonly line: string;
  readonly ending: string;
  readonly row: number;
  readonly fenced: boolean;
}

function markdownLines(markdown: string): MarkdownLine[] {
  const isFenced = createCodeFenceTracker();
  return splitLines(markdown).map(({ line, ending }, row) => ({
    line,
    ending,
    row,
    fenced: isFenced(line),
  }));
}

export function rewriteLinesOutsideFences(
  markdown: string,
  rewriteLine: (line: string, row: number) => RenameRewriteResult,
): RenameRewriteResult {
  let rewrites = 0;
  const rewrittenMarkdown = markdownLines(markdown)
    .map(({ line, ending, row, fenced }) => {
      if (fenced) return `${line}${ending}`;
      const rewrittenLine = rewriteLine(line, row);
      rewrites += rewrittenLine.rewrites;
      return `${rewrittenLine.markdown}${ending}`;
    })
    .join('');
  return { markdown: rewrittenMarkdown, rewrites };
}

export function leadingMarkdownPrefixLength(line: string): number {
  const match = /^\s{0,3}(?:#{1,6}\s+|>\s+|(?:[-+*]|\d+[.)])\s+)/.exec(line);
  return match ? match[0].length : 0;
}

export function opaqueSpanScanner(line: string): (idx: number) => number | null {
  const inlineCodeEndAt = inlineCodeEndScanner(line);
  return (idx) => (line[idx] === '\\' && idx + 1 < line.length ? idx + 2 : inlineCodeEndAt(idx));
}

function commentEndsFrom(line: string): Int32Array {
  const ends = new Int32Array(line.length + 1).fill(line.length);
  for (let idx = line.length - 1; idx >= 0; idx--)
    ends[idx] = line.startsWith('-->', idx) ? idx + 3 : (ends[idx + 1] ?? line.length);
  return ends;
}

export function htmlCommentEndScanner(line: string): (idx: number) => number | null {
  let ends: Int32Array | undefined;
  return (idx) => {
    if (!line.startsWith('<!--', idx)) return null;
    ends ??= commentEndsFrom(line);
    return ends[idx + 4] ?? line.length;
  };
}

export function linkOrImageScanner(
  line: string,
  referenceUses: ReferenceUses | undefined,
): (idx: number) => MarkdownLinkMatch | null {
  const markdownLinkAt = markdownLinkScanner(line, { nestedBracketLabels: true, referenceUses });
  return (idx) => (line[idx] === '[' || line.startsWith('![', idx) ? markdownLinkAt(idx) : null);
}

interface TagReading {
  readonly quoteClosers: Readonly<Record<string, string>>;
  readonly braces: boolean;
}
const STRAIGHT_TAG_QUOTE_CLOSERS: Readonly<Record<string, string>> = { '"': '"', "'": "'" };
const LENIENT_TAG_READING: TagReading = {
  quoteClosers: { ...STRAIGHT_TAG_QUOTE_CLOSERS, '“': '”' },
  braces: true,
};
export const JSX_TAG_READING: TagReading = {
  quoteClosers: STRAIGHT_TAG_QUOTE_CLOSERS,
  braces: true,
};
export const HTML_TAG_READING: TagReading = {
  quoteClosers: STRAIGHT_TAG_QUOTE_CLOSERS,
  braces: false,
};

export function braceCloses(text: string): Int32Array {
  const closes = new Int32Array(text.length).fill(-1);
  const opens: number[] = [];
  for (let idx = 0; idx < text.length; idx++) {
    if (text[idx] === '{') opens.push(idx);
    else if (text[idx] === '}') {
      const open = opens.pop();
      if (open !== undefined) closes[open] = idx;
    }
  }
  return closes;
}

function tagEndsFrom(line: string, { quoteClosers, braces }: TagReading): Int32Array {
  const closes = braces ? braceCloses(line) : null;
  const ends = new Int32Array(line.length + 1).fill(-1);
  const nextQuote: Record<string, number> = {};
  for (const closer of Object.values(quoteClosers)) nextQuote[closer] = -1;
  for (let idx = line.length - 1; idx >= 0; idx--) {
    const char = line[idx] ?? '';
    const closer = quoteClosers[char];
    const jump =
      closer !== undefined
        ? (nextQuote[closer] ?? -1)
        : char === '{' && closes !== null
          ? (closes[idx] ?? -1)
          : idx;
    if (char === '>') ends[idx] = idx;
    else if (char !== '<' && jump !== -1) ends[idx] = ends[jump + 1] ?? -1;
    if (char in nextQuote) nextQuote[char] = idx;
  }
  return ends;
}

export function tagEndScanner(
  line: string,
  reading: TagReading = LENIENT_TAG_READING,
): (start: number) => number | null {
  let ends: Int32Array | undefined;
  return (start) => {
    ends ??= tagEndsFrom(line, reading);
    const end = ends[start + 1] ?? -1;
    return end === -1 ? null : end;
  };
}

const FILE_EMBED_TAG_RE = /^<WikiEmbedFile(?=[\s/>])/;
const ANY_FILE_EMBED_TAG_RE = /<WikiEmbedFile(?=[\s/>])/;
const FILE_EMBED_TARGET_ATTR_RE = /(\starget\s*=\s*)(?:"([^"\n]*)"|'([^'\n]*)')/g;

export function isFileEmbedTag(tag: string): boolean {
  return FILE_EMBED_TAG_RE.test(tag);
}

export function replaceFileEmbedTargetAttrs(tag: string, replace: TagAttrReplacer): string {
  return tag.replace(FILE_EMBED_TARGET_ATTR_RE, (whole, prefix, double, single) => {
    const value: string = double ?? single;
    const quote = double !== undefined ? '"' : "'";
    return replace({ whole, prefix, name: 'target', value, quote }) ?? whole;
  });
}

type SiteRewrite<T> = (match: T) => string | null;

export interface LineWalk {
  readonly line: string;
  idx: number;
  keptFrom: number;
  rewritten: string;
  rewrites: number;
}

export function startLineWalk(line: string, from: number): LineWalk {
  return { line, idx: from, keptFrom: 0, rewritten: '', rewrites: 0 };
}

export function keepUntil(walk: LineWalk, end: number): void {
  walk.idx = end;
}

export function replaceUntil(
  walk: LineWalk,
  end: number,
  replacement: string,
  rewrites: number,
): void {
  walk.rewritten += walk.line.slice(walk.keptFrom, walk.idx) + replacement;
  walk.rewrites += rewrites;
  walk.idx = end;
  walk.keptFrom = end;
}

function applyConstruct(walk: LineWalk, end: number, replacement: string | null): void {
  if (replacement === null) keepUntil(walk, end);
  else replaceUntil(walk, end, replacement, 1);
}

export function formatDestination(hrefRaw: string, nextHref: string): string {
  return hrefRaw.startsWith('<') && hrefRaw.endsWith('>')
    ? formatAngleDestination(nextHref)
    : formatRawDestination(nextHref);
}

export function replaceWords(
  walk: LineWalk,
  link: MarkdownLinkMatch,
  words: RenameRewriteResult,
): void {
  if (words.rewrites === 0) return;
  keepUntil(walk, link.start + 1);
  replaceUntil(walk, walk.idx + link.label.length, words.markdown, words.rewrites);
}

function rewriteLinkOrImage(
  walk: LineWalk,
  match: MarkdownLinkMatch,
  sites: LinkDestinationSites,
  rewriteWords: (words: string) => RenameRewriteResult,
): void {
  if (!match.image) replaceWords(walk, match, rewriteWords(match.label));
  const nextHref = match.image ? sites.image(match) : sites.link(match);
  if (nextHref !== null) {
    const end = match.end - match.titleSuffix.length - 1;
    keepUntil(walk, end - match.hrefRaw.length);
    replaceUntil(walk, end, formatDestination(match.hrefRaw, nextHref), 1);
  }
  keepUntil(walk, match.end);
}

export function finishLineWalk(walk: LineWalk): RenameRewriteResult {
  return {
    markdown: walk.rewritten + walk.line.slice(walk.keptFrom, walk.idx),
    rewrites: walk.rewrites,
  };
}

export function rewriteWikiLinkSitesInLine(
  line: string,
  rewrite: SiteRewrite<WikiLinkMatch>,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  const opaqueSpanEndAt = opaqueSpanScanner(line);
  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }
    const opening = line[idx] === '!' ? idx + 1 : idx;
    const wikiLink = line.startsWith('[[', opening) ? readWikiLinkAt(line, idx) : null;
    if (wikiLink) {
      applyConstruct(walk, wikiLink.end, rewrite(wikiLink));
      continue;
    }
    keepUntil(walk, idx + 1);
  }
  return finishLineWalk(walk);
}

type NextHref = (match: MarkdownLinkMatch) => string | null;

interface LinkDestinationSites {
  readonly referenceUses?: ReferenceUses;
  readonly image: NextHref;
  readonly link: NextHref;
}

export function rewriteMarkdownLinkSitesInLine(
  line: string,
  sites: LinkDestinationSites,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  const linkOrImageAt = linkOrImageScanner(line, sites.referenceUses);
  const opaqueSpanEndAt = opaqueSpanScanner(line);
  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = sites.referenceUses?.get(idx)?.end ?? opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }
    const wikiLink = line[idx] === '[' ? readWikiLinkAt(line, idx) : null;
    if (wikiLink) {
      keepUntil(walk, wikiLink.end);
      continue;
    }
    const match = linkOrImageAt(idx);
    if (match) {
      rewriteLinkOrImage(walk, match, sites, (words) =>
        rewriteMarkdownLinkSitesInLine(words, { ...sites, referenceUses: undefined }),
      );
      continue;
    }
    keepUntil(walk, idx + 1);
  }
  return finishLineWalk(walk);
}

interface SourceMoveFileSites extends LinkDestinationSites {
  readonly tag: (tag: string) => RenameRewriteResult;
}

export function rewriteSourceMoveFileSitesInLine(
  line: string,
  sites: SourceMoveFileSites,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  let tagsFrom = 0;
  const tagEndAt = tagEndScanner(line);
  const jsxSrcRefTagAt = jsxSrcRefTagScanner(line);
  const linkOrImageAt = linkOrImageScanner(line, sites.referenceUses);
  const opaqueSpanEndAt = opaqueSpanScanner(line);
  const commentEndAt = htmlCommentEndScanner(line);

  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = sites.referenceUses?.get(idx)?.end ?? opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }

    const wikiLink = readWikiLinkAt(line, idx);
    if (wikiLink) {
      keepUntil(walk, wikiLink.end);
      continue;
    }

    const commentEnd = commentEndAt(idx);
    if (commentEnd !== null) {
      keepUntil(walk, commentEnd);
      continue;
    }

    if (line[idx] === '<' && idx >= tagsFrom) {
      const srcRefTag = jsxSrcRefTagAt(idx);
      if (srcRefTag) {
        keepUntil(walk, idx + srcRefTag.matchLength);
        tagsFrom = walk.idx;
        continue;
      }
      const tagEnd = tagEndAt(idx);
      if (tagEnd !== null) {
        tagsFrom = tagEnd + 1;
        const tagRewrite = sites.tag(line.slice(idx, tagEnd + 1));
        replaceUntil(walk, tagEnd + 1, tagRewrite.markdown, tagRewrite.rewrites);
        continue;
      }
    }

    const match = linkOrImageAt(idx);
    if (match) {
      rewriteLinkOrImage(walk, match, sites, (words) =>
        rewriteSourceMoveFileSitesInLine(words, { ...sites, referenceUses: undefined }),
      );
      continue;
    }

    keepUntil(walk, idx + 1);
  }

  return finishLineWalk(walk);
}

interface AssetReferenceSites extends LinkDestinationSites {
  readonly wiki: SiteRewrite<WikiLinkMatch>;
  readonly tag: (tag: string) => RenameRewriteResult;
}

type AssetSite =
  | { readonly kind: 'kept'; readonly end: number }
  | { readonly kind: 'wiki'; readonly match: WikiLinkMatch }
  | { readonly kind: 'tag'; readonly end: number }
  | { readonly kind: 'image' | 'link'; readonly match: MarkdownLinkMatch };

function assetSiteAt(
  line: string,
  idx: number,
  tagsFrom: number,
  tagEndAt: (start: number) => number | null,
  linkOrImageAt: (idx: number) => MarkdownLinkMatch | null,
  opaqueSpanEndAt: (idx: number) => number | null,
  commentEndAt: (idx: number) => number | null,
  referenceUses?: ReferenceUses,
): AssetSite | null {
  const opaqueEnd = referenceUses?.get(idx)?.end ?? opaqueSpanEndAt(idx);
  if (opaqueEnd !== null) return { kind: 'kept', end: opaqueEnd };
  const wikiLink = readWikiLinkAt(line, idx);
  if (wikiLink) return { kind: 'wiki', match: wikiLink };
  const commentEnd = commentEndAt(idx);
  if (commentEnd !== null) return { kind: 'kept', end: commentEnd };
  if (line[idx] === '<' && idx >= tagsFrom) {
    const tagEnd = tagEndAt(idx);
    if (tagEnd !== null) return { kind: 'tag', end: tagEnd };
  }
  const match = linkOrImageAt(idx);
  return match && { kind: match.image ? 'image' : 'link', match };
}

export function rewriteAssetReferenceSitesInLine(
  line: string,
  sites: AssetReferenceSites,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  let tagsFrom = 0;
  const tagEndAt = tagEndScanner(line);
  const linkOrImageAt = linkOrImageScanner(line, sites.referenceUses);
  const opaqueSpanEndAt = opaqueSpanScanner(line);
  const commentEndAt = htmlCommentEndScanner(line);

  while (walk.idx < line.length) {
    const { idx } = walk;
    const site = assetSiteAt(
      line,
      idx,
      tagsFrom,
      tagEndAt,
      linkOrImageAt,
      opaqueSpanEndAt,
      commentEndAt,
      sites.referenceUses,
    );
    if (site === null || site.kind === 'kept') {
      keepUntil(walk, site?.end ?? idx + 1);
      continue;
    }
    if (site.kind === 'tag') {
      tagsFrom = site.end + 1;
      const tagRewrite = sites.tag(line.slice(idx, site.end + 1));
      if (tagRewrite.rewrites > 0) {
        replaceUntil(walk, site.end + 1, tagRewrite.markdown, tagRewrite.rewrites);
      } else {
        keepUntil(walk, idx + 1);
      }
      continue;
    }
    if (site.kind === 'wiki') {
      applyConstruct(walk, site.match.end, sites.wiki(site.match));
      continue;
    }
    rewriteLinkOrImage(walk, site.match, sites, (words) =>
      rewriteAssetReferenceSitesInLine(words, { ...sites, referenceUses: undefined }),
    );
  }

  return finishLineWalk(walk);
}

interface AssetReferenceVisitor {
  readonly referenceUses?: ReferenceUses;
  readonly wiki: (link: WikiLinkMatch) => void;
  readonly tags: (tags: string) => void;
  readonly image: (link: MarkdownLinkMatch) => void;
  readonly link: (link: MarkdownLinkMatch) => void;
}

interface Span {
  readonly start: number;
  end: number;
}

function joinedSpans(spans: readonly Span[]): Span[] {
  const joined: Span[] = [];
  for (const { start, end } of spans.toSorted((a, b) => a.start - b.start)) {
    const last = joined.at(-1);
    if (last !== undefined && start < last.end) last.end = Math.max(last.end, end);
    else joined.push({ start, end });
  }
  return joined;
}

function visitAssetReferenceSitesInLine(line: string, visit: AssetReferenceVisitor): void {
  const tagEndAt = tagEndScanner(line);
  const linkOrImageAt = linkOrImageScanner(line, visit.referenceUses);
  const opaqueSpanEndAt = opaqueSpanScanner(line);
  const commentEndAt = htmlCommentEndScanner(line);
  const reached = new Uint8Array(line.length);
  const tags: Span[] = [];
  const pending = [leadingMarkdownPrefixLength(line)];

  for (let idx = pending.pop(); idx !== undefined; idx = pending.pop()) {
    while (idx < line.length && reached[idx] === 0) {
      reached[idx] = 1;
      const site = assetSiteAt(
        line,
        idx,
        0,
        tagEndAt,
        linkOrImageAt,
        opaqueSpanEndAt,
        commentEndAt,
        visit.referenceUses,
      );
      if (site === null || site.kind === 'kept') {
        idx = site?.end ?? idx + 1;
      } else if (site.kind === 'tag') {
        tags.push({ start: idx, end: site.end + 1 });
        pending.push(site.end + 1);
        idx++;
      } else {
        if (site.kind === 'wiki') visit.wiki(site.match);
        else visit[site.kind](site.match);
        if (site.kind === 'link') {
          visitAssetReferenceSitesInLine(site.match.label, { ...visit, referenceUses: undefined });
        }
        idx = site.match.end;
      }
    }
  }
  for (const { start, end } of joinedSpans(tags)) visit.tags(line.slice(start, end));
}

export function rewriteJsxSrcRefSitesInLine(
  line: string,
  rewriteValue: (spec: JsxSrcRefTagSpec, value: string) => string | null,
): RenameRewriteResult {
  const walk = startLineWalk(line, 0);
  const jsxSrcRefTagAt = jsxSrcRefTagScanner(line);
  const opaqueSpanEndAt = opaqueSpanScanner(line);

  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }

    if (line[idx] === '<') {
      const tag = jsxSrcRefTagAt(idx);
      if (tag) {
        let rewrites = 0;
        const attrRe = createJsxSrcAttrRe(tag.spec.attrName);
        const newAttrs = tag.attrs.replace(attrRe, (whole, prefix, quote, value) => {
          const nextValue = rewriteValue(tag.spec, value);
          if (nextValue === null) return whole;
          rewrites++;
          return `${prefix}${quote}${nextValue}${quote}`;
        });
        replaceUntil(walk, idx + tag.matchLength, `<${tag.spec.tagName}${newAttrs}/>`, rewrites);
        continue;
      }
    }

    keepUntil(walk, idx + 1);
  }

  return finishLineWalk(walk);
}

// WARN: keep in sync with pickCoverKey in packages/app/src/components/page-header-utils.ts
export const PAGE_COVER_KEYS: ReadonlySet<string> = new Set(['banner', 'cover']);
const FRONTMATTER_CLOSING_RE = /---[ \t]*(?:\r?\n)?$/;

export function readFrontmatterMap(region: string): YAMLMap | null {
  const document = parseDocument(region, { uniqueKeys: false, prettyErrors: false });
  if (document.errors.length > 0 || !isMap(document.contents)) return null;
  return document.contents;
}

export interface PageFrontmatter {
  readonly opening: string;
  readonly region: string;
  readonly closing: string;
  readonly body: string;
  readonly map: YAMLMap;
}

export function pageFrontmatterRegion(markdown: string) {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const closing = FRONTMATTER_CLOSING_RE.exec(frontmatter);
  if (!closing) return null;
  const opening = frontmatter.slice(0, frontmatter.indexOf('\n') + 1);
  const region = frontmatter.slice(opening.length, closing.index);
  return { opening, region, closing: frontmatter.slice(closing.index), body };
}

export function readPageFrontmatter(markdown: string): PageFrontmatter | null {
  const page = pageFrontmatterRegion(markdown);
  if (!page) return null;
  const map = readFrontmatterMap(page.region);
  return map && { ...page, map };
}

function holdsPropertyLinks({ region }: Pick<PageFrontmatter, 'region'>): boolean {
  return fmRegionSizeError(region) === null;
}

export function readPageProperties(markdown: string): PageFrontmatter | null {
  const page = pageFrontmatterRegion(markdown);
  return page && holdsPropertyLinks(page) ? readPageFrontmatter(markdown) : null;
}

interface PageCoverScalar {
  readonly item: number;
  readonly node: Scalar<string> & { range: NonNullable<Scalar['range']> };
}

export function pageCoverScalars(map: YAMLMap): PageCoverScalar[] {
  const covers: PageCoverScalar[] = [];
  for (const [item, pair] of map.items.entries()) {
    const { key, value: node } = pair;
    if (!isScalar(key) || typeof key.value !== 'string' || !PAGE_COVER_KEYS.has(key.value))
      continue;
    if (!isScalar(node) || typeof node.value !== 'string' || !node.range) continue;
    covers.push({ item, node: node as PageCoverScalar['node'] });
  }
  return covers;
}

const ESCAPED_LINE_BREAK_RE = /\\\r?\n[ \t]*/y;
const BLANKS_RE = /[ \t\r\n]+/y;
const BLANK_RE = /[ \t\r\n]/;

function matchAt(pattern: RegExp, text: string, at: number): string | undefined {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
}

export function scalarPositions(
  region: string,
  node: Scalar<string>,
  range: NonNullable<Scalar['range']>,
) {
  const single = node.type === Scalar.QUOTE_SINGLE;
  const double = node.type === Scalar.QUOTE_DOUBLE;
  const block = node.type === Scalar.BLOCK_FOLDED || node.type === Scalar.BLOCK_LITERAL;
  let written = block ? region.indexOf('\n', range[0]) : range[0] + Number(single || double);
  if (block && !BLANK_RE.test(node.value[0] ?? '')) {
    while (written < range[1] && BLANK_RE.test(region[written])) written++;
  }
  let decoded = 0;
  const endAt = (offset: number) => {
    while (decoded < offset && written < range[1]) {
      const ch = region[written];
      const escapedBreak = double ? matchAt(ESCAPED_LINE_BREAK_RE, region, written) : undefined;
      const blanks = block ? undefined : matchAt(BLANKS_RE, region, written);
      if (escapedBreak) {
        written += escapedBreak.length;
      } else if (blanks) {
        const breaks = blanks.split('\n').length - 1;
        const kept = Math.min(blanks.length, offset - decoded);
        written += breaks ? blanks.length : kept;
        decoded += breaks ? Math.max(1, breaks - 1) : kept;
      } else if (double && ch === '\\') {
        const code = region[written + 1];
        written += code === 'U' ? 10 : code === 'u' ? 6 : code === 'x' ? 4 : 2;
        decoded +=
          code === 'U' && Number.parseInt(region.slice(written - 8, written), 16) > 0xffff ? 2 : 1;
      } else if (ch === '\r' || ch === '\n') {
        while (written < range[1] && BLANK_RE.test(region[written])) written++;
        while (decoded < offset && BLANK_RE.test(node.value[decoded])) decoded++;
      } else {
        written += single && ch === "'" ? 2 : 1;
        decoded++;
      }
    }
    return written;
  };
  const startAt = (offset: number) => {
    endAt(offset);
    while (double) {
      const escapedBreak = matchAt(ESCAPED_LINE_BREAK_RE, region, written);
      if (!escapedBreak) break;
      written += escapedBreak.length;
    }
    return written;
  };
  return { startAt, endAt };
}

export type PropertyLink = Extract<PropertyInlineSegment, { type: 'wikilink' | 'link' }>;
interface PropertyScalar {
  name: string;
  node: Scalar<string>;
  range: NonNullable<Scalar['range']>;
  links: {
    segment: Exclude<PropertyInlineSegment, { type: 'text' }>;
    offset: number;
    embed: boolean;
  }[];
}

export function* propertyLinks(map: YAMLMap): Generator<PropertyScalar> {
  const visible = new Map(
    map.items.map(({ key, value }) => [isScalar(key) ? String(key.value) : null, value]),
  );
  for (const { key, value } of map.items) {
    if (!isScalar(key)) continue;
    const name = String(key.value);
    if (visible.get(name) !== value || name === 'icon' || PAGE_COVER_KEYS.has(name)) continue;
    if (isMap(value)) {
      yield* propertyLinks(value);
      continue;
    }
    const entries = isSeq(value)
      ? value.items.filter((item) => !isScalar(item) || item.value !== null)
      : [value];
    if (isSeq(value)) {
      if (entries.every(isMap)) {
        for (const entry of entries) yield* propertyLinks(entry);
        continue;
      }
      if (!entries.every((item) => isScalar(item) || isAlias(item))) continue;
    }
    for (const node of entries) {
      if (
        !isScalar<string>(node) ||
        typeof node.value !== 'string' ||
        !node.range ||
        (!node.value.includes('[') && !/https?:\/\//i.test(node.value))
      )
        continue;
      const links: PropertyScalar['links'] = [];
      let offset = 0;
      for (const segment of tokenizePropertyInlineLinks(node.value)) {
        if (segment.type !== 'text')
          links.push({ segment, offset, embed: node.value[offset - 1] === '!' });
        offset += segment.type === 'text' ? segment.value.length : segment.raw.length;
      }
      if (links.length) yield { name, node, range: node.range, links };
    }
  }
}

export function coverBrainPath(reference: string): string | null {
  if (/^[^/]*:/.test(reference) || /[?#]/.test(reference) || reference.includes('/../'))
    return null;
  return posix.normalize(reference.startsWith('/') ? reference.slice(1) : reference);
}

export function coverValuePath(value: string): string | null {
  const reference = value.trim();
  const wiki = parseWikiLink(reference);
  return coverBrainPath(wiki === null ? reference : wiki.target);
}

type RenameReferenceForm =
  | 'wiki-target'
  | 'markdown-href'
  | 'tag-attribute'
  | 'jsx-src'
  | 'page-cover';

export interface RenameReference {
  readonly form: RenameReferenceForm;
  readonly value: string;
  readonly target: string;
}

function forEachLineOutsideFences(
  markdown: string,
  visit: (line: string, row: number) => void,
): void {
  for (const { line, row, fenced } of markdownLines(markdown)) {
    if (!fenced && (line.includes('[') || line.includes('<'))) visit(line, row);
  }
}

export function frontmatterRowCount(frontmatter: string): number {
  if (frontmatter === '') return 0;
  const lines = splitLines(frontmatter);
  return lines.at(-1)?.line === '' ? lines.length - 1 : lines.length;
}

function namesDocumentFile(target: string): boolean {
  const extension = posix.extname(target.replace(/[?#].*$/s, '')).toLowerCase();
  return (SUPPORTED_DOC_EXTENSIONS as readonly string[]).includes(extension);
}

function visitReferenceAttrs(tags: string, visit: (value: string) => void): void {
  const holdsFileEmbed = ANY_FILE_EMBED_TAG_RE.test(tags);
  visitTagReferenceAttrs(tags, ({ name, value }) => {
    if (name.toLowerCase() !== 'target' || holdsFileEmbed) visit(value);
  });
}

export function extractRenameReferences(markdown: string): RenameReference[] {
  const out: RenameReference[] = [];
  const add = (form: RenameReferenceForm, value: string) =>
    out.push({ form, value, target: value });
  const page = readPageFrontmatter(markdown);
  for (const { node } of page === null ? [] : pageCoverScalars(page.map)) {
    const path = coverValuePath(node.value);
    if (path !== null) out.push({ form: 'page-cover', value: node.value, target: path });
  }

  if (page && holdsPropertyLinks(page)) {
    for (const { links } of propertyLinks(page.map))
      for (const { segment } of links) {
        if (segment.type === 'wikilink') add('wiki-target', segment.target);
        else if (segment.type === 'link') add('markdown-href', segment.url);
      }
  }

  const addTagAttr = (value: string) => add('tag-attribute', value);
  const addWiki = (link: WikiLinkMatch) => {
    add('wiki-target', link.target);
    return null;
  };
  const addHref = (link: MarkdownLinkMatch) => {
    add('markdown-href', link.href);
    return null;
  };
  const skip = () => null;
  const { frontmatter, body } = stripFrontmatter(markdown);
  const references = markdownReferences(markdown);
  const frontmatterRows = frontmatterRowCount(frontmatter);
  for (const { definition } of references?.destinations.values() ?? [])
    add('markdown-href', definition.href);
  forEachLineOutsideFences(body, (line, row) => {
    if (references?.definitionLines.has(row + frontmatterRows)) return;
    const referenceUses = references?.uses.get(row + frontmatterRows);
    rewriteWikiLinkSitesInLine(line, addWiki);
    rewriteMarkdownLinkSitesInLine(line, { referenceUses, image: skip, link: addHref });
    rewriteJsxSrcRefSitesInLine(line, (spec, value) => {
      if (!isExternalJsxSrcValue(spec, value)) add('jsx-src', value);
      return null;
    });
    rewriteSourceMoveFileSitesInLine(line, {
      referenceUses,
      tag: (tag) => {
        visitReferenceAttrs(tag, addTagAttr);
        return { markdown: tag, rewrites: 0 };
      },
      image: addHref,
      link: addHref,
    });
  });

  forEachLineOutsideFences(markdown, (line, row) => {
    if (references?.definitionLines.has(row)) return;
    const referenceUses = references?.uses.get(row);
    const assetFileOnly = (form: RenameReferenceForm, value: string) => {
      if (row >= frontmatterRows || !namesDocumentFile(value)) add(form, value);
    };
    visitAssetReferenceSitesInLine(line, {
      referenceUses,
      wiki: (link) => assetFileOnly('wiki-target', link.target),
      tags: (tags) => visitReferenceAttrs(tags, addTagAttr),
      image: (link) => assetFileOnly('markdown-href', link.href),
      link: (link) => assetFileOnly('markdown-href', link.href),
    });
  });
  return out;
}
