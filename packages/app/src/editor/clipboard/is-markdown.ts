import { type MdastNode, parseMarkdownToMdast } from '@inkeep/openknowledge-core/markdown';
import type { ClipboardSource } from './detect-source.ts';

type MdastRoot = ReturnType<typeof parseMarkdownToMdast>;

const FENCE_RE = /^```/m;
const HEADING_RE = /^#{1,6} /m;
const BULLET_RE = /^(?!(?:\*[ \t]+){3,}[^*\s])[-*+] /m;
const TODO_RE = /^[ \t]*- \[[ x]\] /m;
const NUMBERED_RE = /^\d+[.)] /m;
const INLINE_LINK_RE = /\[[^\]\n]+\]\([^)\n]+\)/;
const TABLE_ROW_RE = /^\|.*\|$/m;
const TABLE_SEPARATOR_RE = /^\|?[ \t]*(:?-+:?)([ \t]*\|[ \t]*:?-+:?)+[ \t]*\|?$/m;
const MATH_BLOCK_RE = /\$\$[\s\S]+?\$\$/;
const BLOCKQUOTE_RE = /^> /m;
const INLINE_CODE_RE = /`[^`\n]+`/;
const STRONG_STAR_RE = /\*\*[^*\n]+\*\*/;
const STRONG_UNDER_RE = /__[^_\n]+__/;
const STRIKE_RE = /~~[^~\n]+~~/;
const JSX_CAPITAL_OPEN_RE = /<[A-Z]\w*[\s/>]/;
const JSX_LOWERCASE_ATTR_RE = /<[a-z]+\s+\w+="[^"]*"/;
const HTML_INLINE_RE = /<[a-z]+>[^<\n]*<\/[a-z]+>/;

const SETEXT_RE = /^.+\n[=-]+$/m;
const SINGLE_STAR_EM_RE = /(^|\s)\*[^*\s\n][^*\n]*[^*\s\n]\*(\s|$)/m;
const SINGLE_UNDER_EM_RE = /(^|\s)_[^_\s\n][^_\n]*[^_\s\n]_(\s|$)/m;
const TILDE_FENCE_RE = /^~~~/m;
const BACKSLASH_ESCAPE_RE = /\\[\\`*_{}[\]<>()#+\-.!|]/;
const LINK_TURN_RE = /\]\(/;
const HIDDEN_NOTE_START_RE = /%%|<!--/;
const HIGHLIGHT_RE = /==.+==/;

const INLINE_SIGNS = [
  LINK_TURN_RE,
  INLINE_CODE_RE,
  STRONG_STAR_RE,
  STRONG_UNDER_RE,
  STRIKE_RE,
  SINGLE_STAR_EM_RE,
  SINGLE_UNDER_EM_RE,
  HIDDEN_NOTE_START_RE,
  HIGHLIGHT_RE,
  HTML_INLINE_RE,
];

const TITLE_RE = /^#{1,6} .*\n[ \t]*$/m;
const SIGNS_IN_TEXT = [
  TITLE_RE,
  BULLET_RE,
  NUMBERED_RE,
  INLINE_LINK_RE,
  TABLE_SEPARATOR_RE,
  BLOCKQUOTE_RE,
  INLINE_CODE_RE,
  STRONG_STAR_RE,
  STRIKE_RE,
  SINGLE_STAR_EM_RE,
  SINGLE_UNDER_EM_RE,
];
const SECTION_TITLE_RE = /^#{2,6} .*\n[ \t]*$/m;
const PROSE_RE = /^[^\p{L}\p{N}]*[\p{Lu}\p{Lo}]|[\p{L}\p{N}]\.$|[!?…]$/u;
const TITLE_ALONE_RE = /(?<=^|\n[ \t]*\n)# .*(?=\n[ \t]*\n)/g;
const LIST_OR_TABLE_LINE_RE =
  /^[ \t]*(?:(?!(?:\*[ \t]+){3,}[^*\s])[-*] |\d+\\?[.)] |> |\|.*\|[ \t]*$)/;
const ASSIGNMENT_RE = /^[ \t]*(?:export )?[\w.-]+[ \t]*=/;
const OPENS_TEXT_RE = /:[ \t]+[|>][-+]?[ \t]*$/;
const SETTING_RE = /^[ \t]*(?:[\w.-]+|"[^"]*"|'[^']*'):(?:\s|$)/;
const OPENS_PYTHON_RE = /^\s*(?:class|def)\s.*:$/;
const HTML_RE = /^[ \t]*<[a-z!/]/i;
const CODE_LINE_RE = /^[ \t]*(?:#|\/\/|(?:- )?[\w.-]+:(?:\s|$))|[;{}=<>]/;
const SET_IN_CODE_RE = /^[ \t]+(?:\/\/|[\w.]+\()|[;{]$|[{}=<>]/;
const LETTER_OR_SPACE_RE = /[\p{L}\p{M}\s]/gu;
const DIFF_OR_COMMENT_RE = /^(?:\+ | \*(?: @\w|$)|[ \t]*(?:\/\*|\*\/))/m;
const LANGUAGES_WITH_DOTTED_DAYS = 'de de-AT da nb fi is et lv cs sk sl hr sr sr-Latn'.split(' ');

const READ_LENGTH = 32 * 1024;
const HEURISTIC_SAMPLE_THRESHOLD = 256 * 1024;
const HEURISTIC_SAMPLE_HALF = 32 * 1024;

function sampleForHeuristic(source: string): string {
  const text = source.replace(/\r\n?/g, '\n');
  if (text.length <= HEURISTIC_SAMPLE_THRESHOLD) return text;
  return `${text.slice(0, HEURISTIC_SAMPLE_HALF)}\n${text.slice(-HEURISTIC_SAMPLE_HALF)}`;
}

function isSentence(line: string): boolean {
  if (CODE_LINE_RE.test(line)) return false;
  const letters = line.match(LETTER_OR_SPACE_RE)?.length ?? 0;
  return letters >= Math.max(12, line.length * 0.8);
}

function filledLines(sample: string): string[] {
  return sample.split('\n').filter((line) => line.trim() !== '');
}

function isWritten(line: string): boolean {
  return LIST_OR_TABLE_LINE_RE.test(line) || isSentence(line);
}

function beginning(sample: string): string {
  if (sample.length <= READ_LENGTH) return sample;
  const end = sample.lastIndexOf('\n', READ_LENGTH);
  return sample.slice(0, end > 0 ? end : READ_LENGTH);
}

function indentation(line: string): number {
  return line.search(/\S/);
}

function keepsLinesOfItem([first = '', ...rest]: string[], column: number): boolean {
  const [second] = rest;
  if (second === undefined) return true;
  if (SETTING_RE.test(first.slice(column)) && SETTING_RE.test(second)) return false;
  const deepest = Math.max(column, indentation(second));
  if (deepest > column && OPENS_TEXT_RE.test(first)) return false;
  return rest.every((line) => indentation(line) <= deepest);
}

function keepsLayout(root: MdastRoot, lines: string[]): boolean {
  const [first = ''] = lines;
  const opening = isSentence(first) && /[.!?:]$/.test(first);
  const margin = lines
    .slice(opening ? 1 : 0)
    .reduce(
      (least, line) =>
        !line.trim() || LIST_OR_TABLE_LINE_RE.test(line)
          ? least
          : Math.min(least, indentation(line)),
      Infinity,
    );
  function fits(node: MdastNode, inList: boolean): boolean {
    if (node.type === 'list' || node.type === 'listItem')
      return node.children.every((child) => fits(child, true));
    if (node.type === 'code' && node.data?.sourceStyle === 'indented')
      return node !== root.children[0] && !/^[\w.-]+: /.test(node.value);
    if (node.type !== 'paragraph') return true;
    const { position } = node;
    if (!position) return false;
    const last = lines[position.end.line - 1];
    const column = inList ? position.start.column - 1 : indentation(last);
    if (OPENS_TEXT_RE.test(last) && SETTING_RE.test(last.slice(column))) {
      let next = position.end.line;
      while (next < lines.length && !lines[next].trim()) next++;
      if (next < lines.length && indentation(lines[next]) > column) return false;
    }
    const block = lines.slice(position.start.line - 1, position.end.line);
    if (inList) return keepsLinesOfItem(block, position.start.column - 1);
    const [start = ''] = block;
    if (HTML_RE.test(start)) return true;
    if (OPENS_PYTHON_RE.test(start)) return false;
    const isEven = block.every((line) => indentation(line) === indentation(start));
    const losesMargin =
      /^[ \t]/.test(start) && (SET_IN_CODE_RE.test(start) || !PROSE_RE.test(start));
    if (isEven && !SETTING_RE.test(start) && !losesMargin) return true;
    return block.every((line) => indentation(line) <= margin);
  }
  return root.children.every((node) => fits(node, false));
}

function namesOfMonths(): readonly string[] {
  const names = ['mrz', 'maerz'];
  const formats: Intl.DateTimeFormatOptions[] = [
    { day: 'numeric', month: 'long' },
    { day: 'numeric', month: 'short' },
    { month: 'short' },
  ];
  for (const language of LANGUAGES_WITH_DOTTED_DAYS) {
    for (const options of formats) {
      const days = new Intl.DateTimeFormat(language, { ...options, timeZone: 'UTC' });
      for (let month = 0; month < 12; month++) {
        const parts = days.formatToParts(Date.UTC(2027, month, 1));
        const name = parts.find(({ type }) => type === 'month');
        if (name) names.push(name.value.toLowerCase());
      }
    }
  }
  return names;
}

function monthFinder(text: string): (item: MdastNode) => boolean {
  let months: readonly string[] | undefined;
  return (item) => {
    const offset = item.position?.start.offset;
    if (
      offset !== undefined &&
      /^0?1\.[ \t]+(?:0?[1-9]|1[0-2])\.[ \t]+\d{4}\b/.test(text.slice(offset))
    )
      return true;
    let first: MdastNode | undefined = item;
    while (first && 'children' in first) first = first.children[0];
    if (first?.type !== 'text') return false;
    const word = /^\p{L}{3,}/u.exec(first.value)?.[0].toLowerCase();
    if (word === undefined) return false;
    months ??= namesOfMonths();
    return months.some((month) => month.startsWith(word));
  };
}

function keepsNumbers(
  node: MdastNode,
  allowRepeated: boolean,
  beginsWithMonth: (item: MdastNode) => boolean,
): boolean {
  if (node.type === 'list' && node.ordered) {
    const start = node.start ?? 1;
    const repeats =
      allowRepeated &&
      (start === 0 || start === 1) &&
      node.children.every((item) => item.data?.sourceOrdinal === start) &&
      !node.children.every((item) => beginsWithMonth(item));
    if (!repeats && node.children.some((item, i) => item.data?.sourceOrdinal !== start + i))
      return false;
  }
  return (
    !('children' in node) ||
    node.children.every((child) => keepsNumbers(child, allowRepeated, beginsWithMonth))
  );
}

function isMostlySettings(lines: string[]): boolean {
  const untitled = lines.filter((line) => !line.startsWith('#'));
  return untitled.filter((line) => ASSIGNMENT_RE.test(line)).length * 2 > untitled.length;
}

function isMarkedUpText(sample: string): boolean {
  const filled = filledLines(sample);
  const isFenced = FENCE_RE.test(sample) || TILDE_FENCE_RE.test(sample);
  if (SECTION_TITLE_RE.test(sample) && (isFenced || !isMostlySettings(filled))) return true;
  if (!SIGNS_IN_TEXT.some((sign) => sign.test(sample))) return false;
  const written = filled.filter(isWritten);
  const prose = written.filter((line) => LIST_OR_TABLE_LINE_RE.test(line) || PROSE_RE.test(line));
  const titles = Math.min(sample.match(TITLE_ALONE_RE)?.length ?? 0, prose.length);
  return (written.length + titles) * 3 >= filled.length * 2;
}

export function isMarkdownInCodeBlock(text: string): boolean {
  const sample = sampleForHeuristic(text);
  const lines = filledLines(sample);
  if (lines.some((line) => LIST_OR_TABLE_LINE_RE.test(line)) && lines.every(isWritten)) return true;
  const signs = [
    TITLE_RE.test(sample),
    FENCE_RE.test(sample),
    BULLET_RE.test(sample) || NUMBERED_RE.test(sample),
    INLINE_LINK_RE.test(sample),
    TABLE_ROW_RE.test(sample) && TABLE_SEPARATOR_RE.test(sample),
    STRONG_STAR_RE.test(sample),
  ];
  return signs.filter(Boolean).length >= 2;
}

export function isMarkdown(
  text: string,
  source?: ClipboardSource,
  place: 'page' | 'tableCell' = 'page',
): boolean {
  if (!text) return false;
  const sample = sampleForHeuristic(text);
  if (source === 'notion' && TODO_RE.test(sample)) return true;
  return matchesMarkdown(sample, place === 'page');
}

export function hasInlineSigns(line: string): boolean {
  const sample = sampleForHeuristic(line);
  return INLINE_SIGNS.some((sign) => sign.test(sample));
}

export function hasEnoughSigns(text: string): boolean {
  return matchesMarkdown(sampleForHeuristic(text), false);
}

function matchesMarkdown(sample: string, allowProse: boolean): boolean {
  let signals = 0;
  if (FENCE_RE.test(sample)) signals++;
  if (HEADING_RE.test(sample)) signals++;
  if (BULLET_RE.test(sample)) signals++;
  if (INLINE_LINK_RE.test(sample)) signals++;
  if (TABLE_ROW_RE.test(sample) && TABLE_SEPARATOR_RE.test(sample)) signals++;
  if (MATH_BLOCK_RE.test(sample)) signals++;
  if (BLOCKQUOTE_RE.test(sample)) signals++;
  if (INLINE_CODE_RE.test(sample)) signals++;
  if (STRONG_STAR_RE.test(sample) || STRONG_UNDER_RE.test(sample) || STRIKE_RE.test(sample))
    signals++;
  if (JSX_CAPITAL_OPEN_RE.test(sample)) signals++;
  if (JSX_LOWERCASE_ATTR_RE.test(sample)) signals++;
  if (HTML_INLINE_RE.test(sample)) signals++;
  if (SETEXT_RE.test(sample)) signals++;
  if (SINGLE_STAR_EM_RE.test(sample)) signals++;
  if (SINGLE_UNDER_EM_RE.test(sample)) signals++;
  if (TILDE_FENCE_RE.test(sample)) signals++;
  if (BACKSLASH_ESCAPE_RE.test(sample)) signals++;

  const lines = sample.split('\n');
  const threshold = Math.max(1, Math.min(3, Math.floor(lines.length / 5)));
  if (signals >= threshold) return true;
  const enoughWithNumber = signals + 1 === threshold && NUMBERED_RE.test(sample);
  if (!enoughWithNumber && (!allowProse || DIFF_OR_COMMENT_RE.test(sample))) return false;
  const needsList = !enoughWithNumber && !isMarkedUpText(sample);
  if (needsList) {
    const [first = ''] = lines;
    if (!isSentence(first) || !lines.some((line) => LIST_OR_TABLE_LINE_RE.test(line))) return false;
  }
  const read = beginning(sample);
  let root: MdastRoot;
  try {
    root = parseMarkdownToMdast(read);
  } catch {
    return enoughWithNumber;
  }
  if (needsList && (root.children[0]?.type !== 'paragraph' || root.children[1]?.type !== 'list'))
    return false;
  return (
    keepsNumbers(root, enoughWithNumber || signals > 0, monthFinder(read)) &&
    (enoughWithNumber || keepsLayout(root, read.split('\n')))
  );
}
