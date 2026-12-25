import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { splitDocumentHeadBom } from './doc-edge-blank-runs.ts';
import { EDGE, ROOT_EDGE, readMarkdownProse, type TextRange } from './non-rendering-contexts.ts';

const MARK = '(?<!%)%%(?!%)';
const LINE_START = /(?<=^[ \t>]*(?:\[[ xX]\][ \t]+)?%%)/.source;
const MARK_LINE = `${MARK}${LINE_START}(?=[ \\t]*$)`;
const PARAGRAPH_START = `(?<![^${ROOT_EDGE}])`;
const PARAGRAPH_END = `(?![ \\t]*[^ \\t${ROOT_EDGE}])`;
const MARK_PARAGRAPH = `${PARAGRAPH_START}%%${PARAGRAPH_END}`;
const IN_TEXT = `[^${ROOT_EDGE}${EDGE}]`;
const READINGS = [
  [
    `${PARAGRAPH_START}${MARK_LINE}${IN_TEXT}*${MARK_LINE}${PARAGRAPH_END}`,
    `${MARK_PARAGRAPH}(?!\\s*${MARK_PARAGRAPH})[^]*?${MARK_PARAGRAPH}`,
    '<!--.*?--!?>|(?<!%)%%.+?(?<!%)%%(?!%)',
  ],
  ['<!--[^]*?--!?>'],
  [`${MARK_LINE}[^]*?${MARK_LINE}`, `${MARK}(?:${IN_TEXT}*?|${LINE_START}[^]*?)${MARK}`],
].map((forms) => new RegExp(forms.join('|'), 'gm'));
const EDGES_IN_PAGE = new RegExp(`[${ROOT_EDGE}${EDGE}]`, 'g');
const LINE_PREFIX = /^([ \t>]*)([-*+]|\d+[.)]|#{1,6})?[ \t]*$/;
const OPENS_EMPHASIS = /(?<!\S)[*_~=]+$/;
const CLOSES_EMPHASIS = /[*_~=]+(?![\p{L}\p{N}])/uy;
const REST_IS_BLANK = /[ \t]*(?:\r?\n|$)/y;
const SPACES = /[ \t]*/y;

function endOfMatch(pattern: RegExp, text: string, at: number): number | undefined {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : undefined;
}

function lastLine(text: string): string {
  return text.slice(text.lastIndexOf('\n') + 1);
}

function commentsIn(text: string, offset = 0): TextRange[] {
  const comments: TextRange[] = [];
  let rest = text;
  for (const pattern of READINGS)
    rest = rest.replace(pattern, (comment, at: number) => {
      comments.push({ start: offset + at, end: offset + at + comment.length });
      return comment.replace(/[%<]/g, ' ');
    });
  return comments;
}

export function withoutMarkdownComments(markdown: string): string {
  if (!markdown.includes('%%') && !markdown.includes('<!--')) return markdown;
  const { source } = splitDocumentHeadBom(stripFrontmatter(markdown).body);
  const page = source.replace(EDGES_IN_PAGE, '\uFFFC');
  const { text, labels } = readMarkdownProse(page);
  const comments = commentsIn(text);
  for (const { start, end } of labels) {
    const label = page.slice(start, end);
    comments.push(...commentsIn(label, start), ...commentsIn(label.replaceAll('%%', '  '), start));
  }

  let shown = markdown.slice(0, markdown.length - source.length);
  let from = 0;
  const inOrder = comments.sort((a, b) => a.start - b.start);
  for (let nth = 0; nth < inOrder.length; nth += 1) {
    let { start, end } = inOrder[nth];
    while (
      nth + 1 < inOrder.length &&
      inOrder[nth + 1].start <= (endOfMatch(SPACES, source, end) ?? end)
    ) {
      nth += 1;
      end = Math.max(end, inOrder[nth].end);
    }
    const line = lastLine(source.slice(from, start));
    const startsLine = start === line.length || source[start - line.length - 1] === '\n';
    const prefix = startsLine ? LINE_PREFIX.exec(line) : null;
    const lineEnd = endOfMatch(REST_IS_BLANK, source, end);
    const itemGoesOn = prefix?.[2] !== undefined && source.startsWith(`${prefix[1]} `, lineEnd);
    if (prefix !== null && lineEnd !== undefined && !itemGoesOn) {
      start -= line.length;
      end = lineEnd;
    } else {
      const closes = lineEnd ?? endOfMatch(CLOSES_EMPHASIS, source, end);
      if (closes !== undefined) start -= line.length - line.trimEnd().length;
      if (prefix !== null || OPENS_EMPHASIS.test(line))
        end = endOfMatch(SPACES, source, end) ?? end;
    }
    shown += source.slice(from, start);
    from = end;
  }
  return shown + source.slice(from);
}
