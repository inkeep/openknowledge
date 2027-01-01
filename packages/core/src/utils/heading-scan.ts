import type { Node as PmNode } from '@tiptap/pm/model';
import type { Code, Heading, Root } from 'mdast';
import { toString as mdastText } from 'mdast-util-to-string';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import type { Point } from 'unist';
import { visit } from 'unist-util-visit';
import { commentLeafText, imageWords } from '../comments/leaf-text.ts';
import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { getWikiLinkText, type WikiLinkAttrs } from '../extensions/wiki-link.ts';
import { dedentBlockJsxClose } from '../markdown/dedent-block-jsx-close.ts';
import { splitDocumentHeadBom } from '../markdown/doc-edge-blank-runs.ts';
import { remarkNoteLine } from '../markdown/note-line-micromark.ts';
import { splitPage } from '../markdown/parse-with-fallback.ts';
import { protectParserSource, restoreParserSource } from '../markdown/parser-reservations.ts';
import { hoistRefDefs } from '../markdown/ref-def-hoist.ts';
import { normalizeReferenceLabel } from '../markdown/reference-label.ts';
import { remarkMdxAgnostic } from '../markdown/remark-mdx-agnostic.ts';
import { isProseAfterAmount } from '../markdown/single-dollar-math-promoter.ts';
import { INLINE_TAG_VALUE_PATTERN_SOURCE } from '../markdown/tag-promotion.ts';
import { remarkUserMention } from '../markdown/user-mention-micromark.ts';
import { remarkWikiLink } from '../markdown/wiki-link-micromark.ts';
import { CONTROL_PLANE_PRINCIPAL_ID_SOURCE } from '../principal-id.ts';
import { blankSlideSettings } from '../slide-assets.ts';
import { createCodeFenceTracker } from './code-fence-tracker.ts';
import { createGithubSlugger, getHeadingSlug, type HeadingEntry, toWikiLinkSlug } from './slug.ts';

const ATX_HEADING_HEAD_RE = /^(#{1,6})[ \t]+/;
const ATX_CLOSING_MARKS_RE = /(?<!\S)#+$/;
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;
const LINES_DEPEND_ON_BLOCKS_RE = new RegExp(
  [
    /`{3}|~{3}|\${2}/,
    /<\/?[A-Za-z]|\{/,
    /^[ \t>*+\-\d.)]+#{1,6}[ \t]/,
    /^(?<=\S[ \t\r]*\n)[ \t>]*(?:=+|-+)[ \t\r]*$/,
    /^#{1,6}[ \t].*(?:\]\[|\[\^)/,
  ]
    .map(({ source }) => source)
    .join('|'),
  'm',
);
const HEADING_MARKUP_RE = new RegExp(
  [
    /(\\[!-/:-@[-`{-~]|&#(?:32|x20);)/,
    /(?<!`)(?<fence>`{1,3})(?!`)(.*?[^`])\k<fence>(?!`)/,
    /(?<!!)\[\[(?:[^[\]|]*\|)?([^[\]]+)\]\]/,
    /\[(\^[^[\]]*)\]/,
    /(!?)\[((?:[^[\]]|\[[^[\]]*\])*)\](?:\((<[^<>]*>|(?:[^\s()<]|\([^\s()]*\))*)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)|\[([^[\]]*)\])/,
    /(?<mark>\*{1,3}|~~?|==)(?!\s)((?:(?!\k<mark>)[^`[\\])+)(?<!\s)\k<mark>/,
    /<(?<tag>u|ins|mark)>((?:(?!<\/?\k<tag>>).)*)<\/\k<tag>>/,
    /<(?:br[ \t]*\/?|img\s[^<>]*\/)>/,
    new RegExp(`<@${CONTROL_PLANE_PRINCIPAL_ID_SOURCE}>`),
    new RegExp(`(?<!\\S)#${INLINE_TAG_VALUE_PATTERN_SOURCE}`, 'u'),
    /\$(?=\S)[^$]*[^\s$]\$(?!\d)/,
  ]
    .map(({ source }) => source)
    .join('|'),
  'gu',
);
const AMOUNT_BEFORE_DOLLAR_RE = /(?<!(?<!\\)\$)\$(?=(\d[^$]*[^\s$])\$(?!\d))/g;
const mentionProcessor = unified().use(remarkParse).use(remarkUserMention);
const editorSyntax = unified()
  .use(remarkParse)
  .use(remarkMdxAgnostic)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: false })
  .use(remarkWikiLink)
  .use(remarkUserMention)
  .use(remarkNoteLine)
  .freeze();
const HARD_BREAK_RE = /(?:(?<! ) {2,}|\\)\r?\n[ \t>]*/g;
const LINE_BREAK_RE = /\r?\n[ \t>]*/g;
const BREAK_TAG_RE = /(?<!\\)<br[ \t]*\/?>/g;

export function resolveHeadingMentions(
  text: string,
  resolveName: (userId: string) => string,
): string {
  if (!text.includes('<@')) return text;
  const mentions: { start: number; end: number; userId: string }[] = [];
  visit(mentionProcessor.parse(text), 'userMention', (node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined)
      mentions.push({ start, end, userId: node.userId });
  });
  let result = text;
  for (const mention of mentions.reverse()) {
    result = `${result.slice(0, mention.start)}${resolveName(mention.userId)}${result.slice(mention.end)}`;
  }
  return result;
}

type IsDefined = (label: string) => boolean;

export interface PageHeading extends HeadingEntry {
  readonly line: number;
  readonly lastLine: number;
}

export interface PageBlocks {
  readonly codeLines: ReadonlySet<number>;
  readonly headingLevels: ReadonlyMap<number, number>;
  readonly headings: readonly PageHeading[];
}

const definesNothing: IsDefined = () => false;

function withProseDollarsApart(markdown: string): string {
  return markdown.replace(AMOUNT_BEFORE_DOLLAR_RE, (dollar, body: string) =>
    isProseAfterAmount(body) || /`.*`/.test(body) ? ` ${dollar} ` : dollar,
  );
}

export function pageAnchorText(
  headingMarkdown: string,
  isDefined: IsDefined = definesNothing,
  namesObjects = false,
): string {
  const shown = (markdown: string): string =>
    withProseDollarsApart(markdown).replace(
      HEADING_MARKUP_RE,
      (match, ...captures: (string | undefined)[]) => {
        const [
          separator,
          ,
          code,
          wikiLink,
          note,
          imageMark,
          label,
          target,
          reference,
          ,
          emphasized,
          ,
          underlined,
        ] = captures;
        if (separator) return ' ';
        if (note && !isDefined(note)) return match;
        if (reference !== undefined && !isDefined(reference || label || ''))
          return `[${shown(label ?? '')}][${reference}]`;
        if (imageMark) return namesObjects ? imageWords(label ?? '', target ?? '') : '';
        const formatted = label || emphasized || underlined;
        if (formatted) return shown(formatted);
        return code ?? (namesObjects ? (wikiLink ?? match) : '');
      },
    );
  return shown(headingMarkdown);
}

function embedText({ type, attrs }: PmNode): string {
  return type.name === 'wikiLinkEmbed' ? getWikiLinkText(attrs as WikiLinkAttrs) : '';
}

function objectText(leaf: PmNode): string {
  switch (leaf.type.name) {
    case 'wikiLink':
      return getWikiLinkText(leaf.attrs as WikiLinkAttrs);
    case 'userMention':
      return leaf.attrs.userId;
    default:
      return commentLeafText(leaf);
  }
}

const PUBLISHED_AS_WORDS: ReadonlySet<string> = new Set(['tag', 'wikiLink']);

export function publishedHeadingText(heading: PmNode): string {
  return heading.textBetween(0, heading.content.size, null, (leaf) =>
    PUBLISHED_AS_WORDS.has(leaf.type.name) ? objectText(leaf) : embedText(leaf),
  );
}

export function appHeadingName(heading: PmNode, slugCounts: Map<string, number>): string {
  const textWith = (leafText: (leaf: PmNode) => string) =>
    heading.textBetween(0, heading.content.size, null, leafText);
  return (
    getHeadingSlug(textWith(embedText), slugCounts) ||
    getHeadingSlug(textWith(objectText), slugCounts)
  );
}

export function headingEntry(
  level: number,
  text: string,
  slugCounts: Map<string, number>,
  isDefined?: IsDefined,
): HeadingEntry | null {
  const slug =
    getHeadingSlug(pageAnchorText(text, isDefined), slugCounts) ||
    getHeadingSlug(pageAnchorText(text, isDefined, true), slugCounts);
  return slug ? { level, text, slug } : null;
}

export function scanHeadingLine(
  line: string,
  slugCounts: Map<string, number>,
): HeadingEntry | null {
  const stripped = line.endsWith('\r') ? line.slice(0, -1) : line;
  const head = stripped.match(ATX_HEADING_HEAD_RE);
  if (!head) return null;
  const level = head[1].length;
  const textStart = Math.min(head[0].length, stripped.length - 1);
  const rawText = stripped.slice(textStart);
  if (textStart === level || LINE_TERMINATOR_RE.test(rawText)) return null;
  const text = rawText.trim().replace(ATX_CLOSING_MARKS_RE, '').trimEnd();
  return headingEntry(level, text, slugCounts);
}

interface BlocksRead {
  readonly root: Root;
  readonly tokens: string;
  readonly carriedLines: number;
}

function readBlocks(source: string, definitions: string): BlocksRead {
  const tokens = protectParserSource(dedentBlockJsxClose(definitions + source));
  const root = editorSyntax.parse(tokens);
  const carriedLines = definitions.split('\n').length - 1;
  const isMerged = root.children.some(
    ({ position }) =>
      position && position.start.line <= carriedLines && position.end.line > carriedLines,
  );
  return isMerged ? readBlocks(source, '') : { root, tokens, carriedLines };
}

function definedLabels(root: Root): IsDefined {
  const labels = new Set<string>();
  const add = (label: string) => labels.add(normalizeReferenceLabel(restoreParserSource(label)));
  visit(root, (node) => {
    if (node.type === 'definition') add(node.identifier);
    if (node.type === 'footnoteDefinition') add(`^${node.identifier}`);
  });
  return (label) => labels.has(normalizeReferenceLabel(label));
}

function titleOf(heading: string): string {
  const underline = heading.lastIndexOf('\n');
  const title =
    underline === -1
      ? heading.replace(/^#+/, '').trimEnd().replace(ATX_CLOSING_MARKS_RE, '')
      : heading.slice(0, underline);
  const onOneLine = title.trim().replace(HARD_BREAK_RE, '<br>').replace(LINE_BREAK_RE, ' ');
  return restoreParserSource(onOneLine);
}

function startBelowDefinitions(node: Code | Heading, start: Point, tokens: string): Point {
  if (node.type === 'code' || tokens[start.offset ?? 0] !== '[') return start;
  return node.children[0]?.position?.start ?? start;
}

function lineCounter(page: string): (offset: number) => number {
  let line = 0;
  let counted = 0;
  return (offset) => {
    for (; counted < offset; counted++) if (page[counted] === '\n') line++;
    return line;
  };
}

export function pageBlocks(markdown: string): PageBlocks {
  const codeLines = new Set<number>();
  const headingLevels = new Map<number, number>();
  const headings: PageHeading[] = [];
  const slugCounts = new Map<string, number>();
  const { source } = splitDocumentHeadBom(markdown);
  if (!LINES_DEPEND_ON_BLOCKS_RE.test(source)) {
    for (const [line, text] of source.split('\n').entries()) {
      const marks = ATX_HEADING_HEAD_RE.exec(text)?.[1];
      if (!marks) continue;
      headingLevels.set(line, marks.length);
      const heading = scanHeadingLine(text, slugCounts);
      if (heading) headings.push({ ...heading, line, lastLine: line });
    }
    return { codeLines, headingLevels, headings };
  }

  const page = source.replace(/\r(?!\n)/g, ' ');
  const lineAt = lineCounter(page);
  for (const piece of splitPage(page, readBlocks)) {
    if (piece.type === 'blank-lines') continue;
    if (piece.type === 'source') {
      const isInCode = createCodeFenceTracker();
      const firstLine = lineAt(piece.start);
      for (const [at, text] of piece.text.split('\n').entries())
        if (isInCode(text)) codeLines.add(firstLine + at);
      continue;
    }
    const { root, tokens, carriedLines } = piece.result;
    const firstLine = lineAt(piece.start) - carriedLines - 1;
    const isDefined = definedLabels(root);
    visit(root, (node) => {
      if ((node.type !== 'code' && node.type !== 'heading') || !node.position) return;
      const { end } = node.position;
      const start = startBelowDefinitions(node, node.position.start, tokens);
      if (start.line <= carriedLines) return;
      const line = firstLine + start.line;
      const lastLine = firstLine + end.line;
      for (let inside = line; inside <= lastLine; inside++) {
        if (node.type === 'code') codeLines.add(inside);
        else headingLevels.set(inside, node.depth);
      }
      if (node.type === 'code') return;
      const text = titleOf(tokens.slice(start.offset, end.offset));
      const heading = headingEntry(node.depth, text, slugCounts, isDefined);
      if (heading) headings.push({ ...heading, line, lastLine });
    });
  }
  return { codeLines, headingLevels, headings };
}

const DECK_PROPERTY = /^(["']?)slides\1[ \t]*:[ \t]+(?:true|True|TRUE)(?:[ \t]+#.*)?[ \t]*$/m;

export function withoutSlideSettings(markdown: string): string {
  const { frontmatter, body } = stripFrontmatter(markdown);
  return DECK_PROPERTY.test(frontmatter) ? frontmatter + blankSlideSettings(body) : markdown;
}

export interface HeadingsRead {
  readonly headings: HeadingEntry[];
  readonly lines: number[];
}

export function readHeadings(content: string): HeadingsRead {
  const { frontmatter, body } = stripFrontmatter(withoutSlideSettings(content));
  const bodyLine = lineCounter(frontmatter)(frontmatter.length);
  const { headings } = pageBlocks(body);
  return {
    headings: headings.map(({ level, text, slug }) => ({ level, text, slug })),
    lines: headings.map(({ line }) => bodyLine + line),
  };
}

export function extractHeadings(content: string): HeadingEntry[] {
  return readHeadings(content).headings;
}

function renderedTexts(headings: readonly HeadingEntry[], markdown: string): string[] {
  const texts = headings.map(({ text }) => text);
  const titles = texts.map((text) => `# ${text}`).join('\n');
  const definitions = hoistRefDefs(markdown);
  const lineAt = lineCounter(titles);
  for (const piece of splitPage(titles, (source) => readBlocks(source, definitions))) {
    if (piece.type !== 'read') continue;
    const { root, carriedLines } = piece.result;
    const firstLine = lineAt(piece.start) - carriedLines - 1;
    visit(root, 'heading', (node) => {
      if (!node.position || node.position.start.line <= carriedLines) return;
      visit(node, 'text', (run) => {
        run.value = restoreParserSource(run.value).replace(BREAK_TAG_RE, '');
      });
      const text = mdastText(node, { includeImageAlt: false });
      texts[firstLine + node.position.start.line] = restoreParserSource(text);
    });
  }
  return texts;
}

export function headingFinder<T extends HeadingEntry>(headings: readonly T[], markdown: string) {
  let githubNames: string[] | undefined;
  return (anchor: string): T | undefined => {
    const local = toWikiLinkSlug(anchor);
    const match = headings.find(({ slug }) => slug === anchor || slug === local);
    if (match) return match;
    const githubSlug = createGithubSlugger();
    githubNames ??= renderedTexts(headings, markdown).map((text) => githubSlug(text));
    return headings[githubNames.indexOf(anchor)];
  };
}
