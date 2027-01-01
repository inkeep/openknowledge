import { type MdastNode, parseMarkdownToMdast } from '@inkeep/openknowledge-core/markdown';
import type { ClipboardSource } from './detect-source.ts';

type MdastRoot = ReturnType<typeof parseMarkdownToMdast>;

const FENCE_RE = /^```/m;
const HEADING_RE = /^#{1,6} /m;
const MONTH_OR_WEEKDAY =
  'jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun';
const CRON_LINE = String.raw`(?:[*\d][\d*,/-]*[ \t]+){3}(?:(?:[\d*,/-]|${MONTH_OR_WEEKDAY})+[ \t]+){2}\S`;
const CRON_LINE_RE = new RegExp(`^${CRON_LINE}`, 'i');
const BULLET_RE = new RegExp(`^(?!${CRON_LINE})[-*+] `, 'im');
const TODO_RE = /^[ \t]*- \[[ x]\] /m;
const TODO_LINE_RE = /^[ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ x]\][ \t]/i;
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

const SECOND_TITLE_RE = /^#{2,6} /m;
const TIMED_NOTE_RE = /^\d\d?:\d\d[\d:\s–-]*[\p{Lu}\p{Lo}]/u;
const TITLE_RE = /^#{1,6} .*\n[ \t]*$/m;
const LINE_OF_CODE_RE = /^[ \t]*(`+)(?:(?!\1).)+\1[ \t]*$/;
const PROSE_RE = /^[^\p{L}\p{N}]*[\p{Lu}\p{Lo}]|[\p{L}\p{N}]\.$|[!?…]$/u;
const WORDS_RE = /(?<!\p{L})(?:\p{L}+[\s,;:]+){2}\p{L}|\p{L}[\s,;:]+\p{L}+[.!?…]$/u;
const LINK_STRONG_OR_TAG_RE =
  /(?<![\w\])])\[[^\]\n]+\]\(|\[\[[^\s\]][^\]\n]*\]\]|(?<!\w)\*\*(?!\s)[^*\n]+(?<!\s)\*\*|^[ \t]*(?:<\/?[A-Za-z]\w*(?:\s+\w+=.*|\s*\/?)>|\[[^\]\n]+\]:[ \t]*\S+$)/;
const LIST_OR_TABLE_LINE_RE = new RegExp(
  String.raw`^[ \t]*(?:(?!${CRON_LINE})[-*+] |\d+\\?[.)] |> |\|.*\|[ \t]*$)`,
  'i',
);
const DIFF_RE = /^(?:\+ .*\n- |- .*\n\+ |@@ -\d)/m;
const ADDED_LINE_RE = /^\+ /m;
const FREE_LINK_OR_STRONG_RE = /(?<![\w)\]])(?:\[[^\]\n]+\]\(|\*\*(?!\s)[^*\n]+(?<!\s)\*\*)/;
const LIST_SIGN_RE = /^[ \t]*(?:\* |\d+[.)] |[-+] \[[ x]\] )|^[ \t]+[-+] |^#{1,6} /im;
const QUOTED_LINE_RE = /^>(?: |$)/;
const CODE_LINE_RE = /^[ \t]*(?:#|\/\/|(?:- )?[\w.-]+:(?:\s|$))|[;{}=<>]/;
const LETTER_OR_SPACE_RE = /[\p{L}\p{M}\s]/gu;
const MONTH_LANGUAGES = 'en de de-AT da nb fi is et lv cs sk sl hr sr sr-Latn'.split(' ');

const MARKDOWN_SIGNS = [
  FENCE_RE,
  TILDE_FENCE_RE,
  HEADING_RE,
  BULLET_RE,
  INLINE_LINK_RE,
  MATH_BLOCK_RE,
  BLOCKQUOTE_RE,
  INLINE_CODE_RE,
  JSX_CAPITAL_OPEN_RE,
  JSX_LOWERCASE_ATTR_RE,
  HTML_INLINE_RE,
  SETEXT_RE,
  SINGLE_STAR_EM_RE,
  SINGLE_UNDER_EM_RE,
];
const STYLED_TEXT = [STRONG_STAR_RE, STRONG_UNDER_RE, STRIKE_RE];
const LOG_RE = /^\[\d\d?:\d\d\]|\b\d\d?:\d\d:\d\d\b|\b\d{4}[-.]\d\d[-.]\d\d[- T]\d/;
const SECONDS_RE = /(?<!\d)\d\d?:\d\d:\d\d(?!\d)/;
const LINK_TO_PAGE_RE =
  /\]\((?:<?(?:https?:\/\/|mailto:)|<[^<>\n]*\.mdx?[#>]|(?:[^()\n]|\([^()\n]*\))*\.mdx?(?:[#)]|[ \t]+["']))/i;
const NAMED_LINKS_RE = /\[[^\][\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/g;
const PROGRAM_RE =
  /^(?:\/\*|\*\/|\/\/|--- |\*(?: @\w|$)|(?:class|def)\s+.*:$|\$ |(?:\w+[ \t]+)?[\w.-]+[ \t]*=(?!=)|[\w.-]+[ \t]+--?[a-zA-Z])/;
const SETTING_RE = /^(?:[\w.-]+|"[^"]+"|'[^']+'):(?:\s|$)/;
const OPENS_TEXT_RE = /:[ \t]+[|>][-+]?[ \t]*$/;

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

function withoutMargin(sample: string): string {
  const lines = filledLines(sample);
  const margin = /^[ \t]*/.exec(lines[0] ?? '')?.[0];
  if (!margin || !lines.every((line) => line.startsWith(margin))) return sample;
  return sample.replace(new RegExp(`^${margin}`, 'gm'), '');
}

function isChange(sample: string): boolean {
  return DIFF_RE.test(withoutMargin(sample));
}

function addsLines(sample: string): boolean {
  const text = withoutMargin(sample);
  return (
    ADDED_LINE_RE.test(text) &&
    !LIST_SIGN_RE.test(text) &&
    !text.split('\n').some((line) => /^[^\s+-]/.test(line) && isSentence(line))
  );
}

function isWritten(line: string): boolean {
  return LIST_OR_TABLE_LINE_RE.test(line) || isSentence(line);
}

function beginning(sample: string): string {
  if (sample.length <= READ_LENGTH) return sample;
  const end = sample.lastIndexOf('\n', READ_LENGTH);
  return sample.slice(0, end > 0 ? end : READ_LENGTH);
}

function namesOfMonths(): readonly string[] {
  const names = ['mrz', 'maerz'];
  const formats: Intl.DateTimeFormatOptions[] = [
    { day: 'numeric', month: 'long' },
    { day: 'numeric', month: 'short' },
    { month: 'short' },
  ];
  for (const language of MONTH_LANGUAGES) {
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
    if (
      start > 1 &&
      node.children.length > 1 &&
      (start > 1000 || node.children.every((item) => beginsWithMonth(item)))
    )
      return false;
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

export function isMarkdownInCodeBlock(text: string): boolean {
  const sample = sampleForHeuristic(text);
  const lines = filledLines(sample);
  const adds = addsLines(sample);
  if (!adds && lines.some((line) => LIST_OR_TABLE_LINE_RE.test(line)) && lines.every(isWritten))
    return true;
  const isList = BULLET_RE.test(sample) || NUMBERED_RE.test(sample);
  const body = lines.filter((line) => !HEADING_RE.test(line));
  const readsAsText =
    !isChange(sample) &&
    body.every(
      (line) => LIST_OR_TABLE_LINE_RE.test(line) || (isSentence(line) && PROSE_RE.test(line)),
    );
  const hasProseWith = (sign: RegExp) =>
    body.some((line) => sign.test(line) && PROSE_RE.test(line));
  const hasWrittenList =
    NUMBERED_RE.test(sample) ||
    TODO_RE.test(sample) ||
    body.some((line) => BULLET_RE.test(line) && PROSE_RE.test(line) && !CODE_LINE_RE.test(line));
  if (body.length < lines.length && readsAsText && (hasWrittenList || hasProseWith(INLINE_CODE_RE)))
    return true;
  if (BLOCKQUOTE_RE.test(sample) && hasProseWith(STRONG_STAR_RE)) return true;
  const styled = !adds || FREE_LINK_OR_STRONG_RE.test(sample);
  const signs = [
    TITLE_RE.test(sample),
    FENCE_RE.test(sample),
    isList,
    styled && INLINE_LINK_RE.test(sample),
    TABLE_ROW_RE.test(sample) && TABLE_SEPARATOR_RE.test(sample),
    styled && STRONG_STAR_RE.test(sample),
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
  const isFormatted = source !== undefined && source !== 'plaintext';
  return matchesMarkdown(sample, place === 'page', isFormatted);
}

export function hasInlineSigns(line: string): boolean {
  const sample = sampleForHeuristic(line);
  return INLINE_SIGNS.some((sign) => sign.test(sample));
}

export function hasEnoughSigns(text: string): boolean {
  return matchesMarkdown(sampleForHeuristic(text), false, true);
}

function keepsLayout(
  node: MdastNode,
  lines: string[],
  underSecondTitle: boolean,
  inList = false,
): boolean {
  if (node.type === 'code' && node.data?.sourceStyle === 'indented')
    return !SETTING_RE.test(node.value);
  if ((node.type === 'heading' || node.type === 'paragraph') && node.position) {
    const { start, end } = node.position;
    const opening = lines[start.line - 1];
    const first = opening.slice(start.column - 1);
    if (/^[ \t]*[<>]/.test(opening)) return true;
    if (node.type === 'heading')
      return (
        inList || start.column === 1 || (first.startsWith('#') && !lines[start.line - 2]?.trim())
      );
    const rest = lines.slice(start.line, end.line);
    if (
      [first, ...rest].some(
        (line) => SETTING_RE.test(line.trimStart()) && OPENS_TEXT_RE.test(line),
      ) ||
      (SETTING_RE.test(first) &&
        rest.some(
          (line) =>
            SETTING_RE.test(line.trimStart()) &&
            (line.trimEnd().endsWith(':') ||
              (inList && !(underSecondTitle && /^\p{Lu}/u.test(first)))),
        ))
    )
      return false;
    if (!inList && start.column > 1 && (!PROSE_RE.test(first) || /[()=<>]/.test(first)))
      return false;
    const [second = first] = rest;
    const column = inList ? second.search(/\S/) : start.column - 1;
    return (
      rest.every((line) => line.search(/\S/) <= column) ||
      (isSentence(first) && /[.!?:]$/.test(first) && rest.every(isSentence))
    );
  }
  return (
    !('children' in node) ||
    node.children.every((child) =>
      keepsLayout(
        child,
        lines,
        underSecondTitle,
        inList || node.type === 'list' || node.type === 'footnoteDefinition',
      ),
    )
  );
}

function isAppointment(line: string): boolean {
  return LINK_TO_PAGE_RE.test(line) && !SECONDS_RE.test(line.replace(NAMED_LINKS_RE, ''));
}

function isDataLine(line: string, isFormatted: boolean): boolean {
  if (TODO_LINE_RE.test(line)) return false;
  const start = line.trimStart();
  const isLog = LOG_RE.test(line) && (isFormatted || !isAppointment(line));
  return isLog || CRON_LINE_RE.test(start) || PROGRAM_RE.test(start);
}

function isQuotation(lines: string[]): boolean {
  const start = lines.findIndex((line) => !isSentence(line));
  const quoted = lines.slice(start);
  if (start < 0 || !quoted.every((line) => QUOTED_LINE_RE.test(line))) return false;
  const words = quoted.map((line) => line.replace(/^[> \t]+/, '')).filter(Boolean);
  return start > 0 || words.filter(isSentence).length * 2 >= words.length;
}

function commandsBelowTheirTitle(sample: string): ReadonlySet<string> {
  const commands = new Set<string>();
  const lines = sample.split('\n');
  let isSetApart = false;
  for (const [i, line] of lines.entries()) {
    if (HEADING_RE.test(line)) isSetApart = lines[i + 1]?.trim() === '';
    else if (isSetApart && LINE_OF_CODE_RE.test(line)) commands.add(line);
  }
  return commands;
}

function bodySupportsMarkdown(
  sample: string,
  signs: number,
  enough: boolean,
  isFormatted: boolean,
): boolean {
  const lines = filledLines(sample);
  const body = lines.filter((line) => !HEADING_RE.test(line));
  const hasHeading = body.length < lines.length;
  const clearStructure = hasHeading
    ? lines.some((line) => SECOND_TITLE_RE.test(line)) ||
      (signs > 1 && body.some((line) => PROSE_RE.test(line) && isSentence(line)))
    : enough;
  const hasSentence = !clearStructure && body.some(isSentence);
  const commands = commandsBelowTheirTitle(sample);
  const hasSchedule =
    body.flatMap((line) => TIMED_NOTE_RE.exec(line)?.[0].match(/\d:\d\d/g) ?? []).length > 1;
  const supporting = body.filter((line) => {
    if (commands.has(line)) return true;
    if (isDataLine(line, isFormatted)) return false;
    if (clearStructure || /\p{Lo}{4}/u.test(line)) return true;
    if (hasHeading)
      return (
        LIST_OR_TABLE_LINE_RE.test(line) ||
        LINK_STRONG_OR_TAG_RE.test(line) ||
        (hasSchedule && TIMED_NOTE_RE.test(line)) ||
        (PROSE_RE.test(line) && WORDS_RE.test(line))
      );
    return hasSentence && !BLOCKQUOTE_RE.test(line) && isWritten(line);
  });
  return body.length === 0 ? clearStructure : supporting.length * 2 >= body.length;
}

function matchesMarkdown(sample: string, onPage: boolean, isFormatted: boolean): boolean {
  const table = TABLE_ROW_RE.test(sample) && TABLE_SEPARATOR_RE.test(sample);
  const signs =
    MARKDOWN_SIGNS.filter((sign) => sign.test(sample)).length +
    Number(table) +
    Number(STYLED_TEXT.some((sign) => sign.test(sample)));
  const numbered = NUMBERED_RE.test(sample);
  const all = sample.split('\n');
  const lines = all.filter((line) => line.trim() !== '');
  const threshold = Math.max(1, Math.min(3, Math.floor((onPage ? lines : all).length / 5)));
  const total = signs + Number(numbered);
  const enough = total >= threshold;
  if (!onPage && (!enough || signs >= threshold)) return enough;
  if (total === 0 && !lines.some((line) => LIST_OR_TABLE_LINE_RE.test(line))) return false;

  const strong =
    !onPage || FENCE_RE.test(sample) || TILDE_FENCE_RE.test(sample) || table || signs >= 3;
  if (lines.length === 1) return enough && (strong || !isDataLine(lines[0], isFormatted));
  if (signs >= 3 || (strong && !/\d[.)][ \t]/.test(sample))) return true;
  const weakHeading = !strong && !enough && HEADING_RE.test(sample);
  if (weakHeading && !bodySupportsMarkdown(sample, signs, enough, isFormatted)) return false;

  const read = beginning(sample);
  let root: MdastRoot;
  try {
    root = parseMarkdownToMdast(read);
  } catch {
    return enough;
  }
  if (!keepsNumbers(root, signs > 0 || enough, monthFinder(read))) return false;
  if (strong) return true;
  if (
    !keepsLayout(root, read.split('\n'), SECOND_TITLE_RE.test(read)) ||
    root.children[0]?.type === 'code'
  )
    return false;
  if (isChange(sample)) return false;
  if (total === 0) return isSentence(lines[0]) && root.children[1]?.type === 'list';
  if (weakHeading) return true;
  const list = root.children.every((node) => node.type === 'list');
  return bodySupportsMarkdown(sample, signs, enough || list || isQuotation(lines), isFormatted);
}
