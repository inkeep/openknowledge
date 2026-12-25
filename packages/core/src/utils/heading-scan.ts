import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { VFileMessage } from 'vfile-message';
import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { protectParserSource } from '../markdown/parser-reservations.ts';
import { remarkMdxAgnostic } from '../markdown/remark-mdx-agnostic.ts';
import { isProseAfterAmount } from '../markdown/single-dollar-math-promoter.ts';
import { INLINE_TAG_VALUE_PATTERN_SOURCE } from '../markdown/tag-promotion.ts';
import { remarkUserMention } from '../markdown/user-mention-micromark.ts';
import { CONTROL_PLANE_PRINCIPAL_ID_SOURCE } from '../principal-id.ts';
import { getHeadingSlug, type HeadingEntry } from './slug.ts';

const ATX_HEADING_HEAD_RE = /^(#{1,6})\s+/;
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;
const HEADING_MARKUP_RE = new RegExp(
  [
    /(\\[!-/:-@[-`{-~]|&#(?:32|x20);)/,
    /(?<!`)(?<fence>`{1,3})(?!`)(.*?[^`])\k<fence>(?!`)/,
    /(?<!!)\[\[[^[\]]+\]\]/,
    /\[\^[^[\]]*\]/,
    /(!?)\[((?:[^[\]]|\[[^[\]]*\])*)\](?:\((?:<[^<>]*>|(?:[^\s()<]|\([^\s()]*\))*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|\[[^[\]]*\])/,
    /(?<mark>\*{1,3}|~~?|==)(?!\s)((?:(?!\k<mark>)[^`[\\])+)(?<!\s)\k<mark>/,
    /<(?:br[ \t]*\/?|\/?(?:u|ins)|img\s[^<>]*\/)>/,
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
  .freeze();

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

export function pageAnchorText(headingMarkdown: string): string {
  const withProseDollarsApart = headingMarkdown.replace(
    AMOUNT_BEFORE_DOLLAR_RE,
    (dollar, body: string) =>
      isProseAfterAmount(body) || /`.*`/.test(body) ? ` ${dollar} ` : dollar,
  );
  return withProseDollarsApart.replace(
    HEADING_MARKUP_RE,
    (
      _match,
      separator?: string,
      _fence?: string,
      code?: string,
      imageMark?: string,
      label?: string,
      _emphasisMark?: string,
      emphasized?: string,
    ) => {
      if (separator) return ' ';
      if (imageMark) return '';
      return code ?? pageAnchorText(label ?? emphasized ?? '');
    },
  );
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
  const text = rawText.trim();
  const slug = getHeadingSlug(pageAnchorText(text), slugCounts) || getHeadingSlug(text, slugCounts);
  if (!slug) return null;
  return { level, text, slug };
}

function parseBlocks(markdown: string) {
  try {
    return editorSyntax.parse(protectParserSource(markdown));
  } catch (error) {
    if (error instanceof VFileMessage) return mentionProcessor.parse(markdown);
    throw error;
  }
}

export function codeLines(markdown: string): ReadonlySet<number> {
  const inCode = new Set<number>();
  if (!/`{3}|~{3}/.test(markdown)) return inCode;
  visit(parseBlocks(markdown.replace(/\r(?!\n)/g, ' ')), 'code', ({ position }) => {
    if (!position) return;
    for (let line = position.start.line; line <= position.end.line; line++) inCode.add(line - 1);
  });
  return inCode;
}

export function extractHeadings(content: string): HeadingEntry[] {
  const { body } = stripFrontmatter(content);
  const headings: HeadingEntry[] = [];
  const slugCounts = new Map<string, number>();
  const inCode = codeLines(body);
  for (const [index, line] of body.split('\n').entries()) {
    if (inCode.has(index)) continue;
    const heading = scanHeadingLine(line, slugCounts);
    if (heading) headings.push(heading);
  }
  return headings;
}
