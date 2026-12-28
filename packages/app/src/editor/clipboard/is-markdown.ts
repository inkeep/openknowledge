import { createCodeFenceTracker } from '@inkeep/openknowledge-core/utils/code-fence-tracker';
import type { ClipboardSource } from './detect-source.ts';

const FENCE_RE = /^```/m;
const HEADING_RE = /^#{1,6} /m;
const BULLET_RE = /^[-*+] /m;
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
const LIST_OR_TABLE_LINE_RE = /^[ \t]*(?:[-*] |\d+\\?[.)] |> |\|.*\|[ \t]*$)/;
const LIST_ITEM_RE = /^([-*+]|(\d{1,9})[.)])(?:( {1,4})(?=\S)|\s|$)/;
const TITLE_QUOTE_OR_RULE_RE = /^(?:#{1,6}(?:\s|$)|>|(?:[-*_]\s*){3,}$)/;
const MARKER_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const OPENS_TEXT_RE = /: [|>][-+]?$/;
const SETTING_RE = /^[ \t]*[\w.-]+:(?:\s|$)/;
const HTML_RE = /^[ \t]*<[a-z!/]/i;
const LINK_DEFINITION_RE = /^[ \t]*\[[^\]\n]+\]:[ \t]*$/;
const CODE_LINE_RE = /^[ \t]*(?:#|\/\/|(?:- )?[\w.-]+:(?:\s|$))|[;{}=<>]/;
const LETTER_OR_SPACE_RE = /[\p{L}\p{M}\s]/gu;
const DIFF_OR_COMMENT_RE = /^(?:\+ |[ \t]*(?:\/\*|\*\/))/m;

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

function widthOf(start: string): number {
  return start.replaceAll('\t', '    ').length;
}

function indentation(line: string): number {
  return widthOf(line.slice(0, line.search(/[^ \t]/)));
}

function withoutFencedCode(sample: string): string {
  const isInFence = createCodeFenceTracker();
  return sample
    .split('\n')
    .map((line) => (isInFence(line) || line.trim() === '' ? '' : line))
    .join('\n');
}

function isNestedBelow(line: string, above: string, margin: number): boolean {
  if (LIST_OR_TABLE_LINE_RE.test(line) || LINK_DEFINITION_RE.test(above)) return false;
  const marker = above.match(MARKER_RE)?.[0];
  if (marker === undefined) return indentation(line) >= Math.max(margin, indentation(above)) + 2;
  const opensLines = OPENS_TEXT_RE.test(above) || (above.endsWith(':') && SETTING_RE.test(line));
  return opensLines && indentation(line) >= widthOf(marker) + 2;
}

function wouldLoseIndentation(text: string): boolean {
  const shared = filledLines(text)
    .slice(1)
    .reduce((least, line) => Math.min(least, indentation(line)), Infinity);
  const margin = shared < 4 ? shared : 0;
  return text.split(/\n{2,}/).some((block) => {
    const lines = block.split('\n');
    if (HTML_RE.test(block) || indentation(block) >= margin + 4) return false;
    return lines.slice(1).some((line, index) => isNestedBelow(line, lines[index] ?? '', margin));
  });
}

function numberedLists(text: string): number[][] {
  const lists: number[][] = [];
  const open: { column: number; sign?: string; numbers: number[] }[] = [{ column: 0, numbers: [] }];
  let isInParagraph = false;
  for (const line of text.split('\n')) {
    const words = line.trimStart();
    const depth = indentation(line);
    const parent = open.findLast(({ column }) => column <= depth);
    if (words === '' || !parent) {
      isInParagraph = false;
      continue;
    }
    const isBlock = TITLE_QUOTE_OR_RULE_RE.test(words);
    const [, marker = '', number, space = ' '] = (!isBlock && words.match(LIST_ITEM_RE)) || [];
    const endsParagraph =
      isBlock || (marker !== '' && (parent !== open.at(-1) || !number || number === '1'));
    if (isInParagraph && !endsParagraph) continue;
    isInParagraph = !isBlock;
    open.length = open.indexOf(parent) + 1;
    const sign = marker.at(-1);
    if (sign !== parent.sign) Object.assign(parent, { sign, numbers: [] });
    if (number && parent.numbers.push(Number(number)) === 1) lists.push(parent.numbers);
    if (marker) open.push({ column: depth + marker.length + space.length, numbers: [] });
  }
  return lists;
}

function hasNumbersThatJump(text: string): boolean {
  return numberedLists(withoutFencedCode(text)).some(
    ([first = 0, ...rest]) =>
      rest.some((number, index) => number !== first + index + 1) &&
      (first > 1 || rest.some((number) => number !== first)),
  );
}

function isMarkedUpText(sample: string): boolean {
  if (DIFF_OR_COMMENT_RE.test(sample)) return false;
  const unfenced = withoutFencedCode(sample);
  if (hasNumbersThatJump(sample) || wouldLoseIndentation(unfenced)) return false;
  if (SECTION_TITLE_RE.test(sample)) return true;
  if (!SIGNS_IN_TEXT.some((sign) => sign.test(sample))) return false;
  const lines = filledLines(sample);
  return lines.filter(isWritten).length * 3 >= lines.length * 2;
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
  return (place === 'page' && isMarkedUpText(sample)) || hasEnoughSigns(sample);
}

export function hasEnoughSigns(text: string): boolean {
  const sample = sampleForHeuristic(text);
  let signals = 0;
  if (FENCE_RE.test(sample)) signals++;
  if (HEADING_RE.test(sample)) signals++;
  if (BULLET_RE.test(sample)) signals++;
  if (NUMBERED_RE.test(sample) && !hasNumbersThatJump(sample)) signals++;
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

  const lineCount = sample.split('\n').length;
  const threshold = Math.min(3, Math.floor(lineCount / 5));
  return signals >= Math.max(1, threshold);
}
