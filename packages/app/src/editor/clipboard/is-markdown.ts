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
  STRONG_UNDER_RE,
  STRIKE_RE,
  SINGLE_STAR_EM_RE,
  SINGLE_UNDER_EM_RE,
];
const SECTION_TITLE_RE = /^#{2,6} .*\n[ \t]*$/m;
const LIST_OR_TABLE_LINE_RE = /^[ \t]*(?:[-*] |\d+\\?[.)] |> |\|.*\|[ \t]*$)/;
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

function isMarkedUpText(sample: string): boolean {
  if (DIFF_OR_COMMENT_RE.test(sample)) return false;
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

export function isMarkdown(text: string, source?: ClipboardSource): boolean {
  if (!text) return false;
  const sample = sampleForHeuristic(text);
  if (source === 'notion' && TODO_RE.test(sample)) return true;
  return isMarkedUpText(sample) || hasEnoughSigns(sample);
}

export function hasEnoughSigns(text: string): boolean {
  const sample = sampleForHeuristic(text);
  let signals = 0;
  if (FENCE_RE.test(sample)) signals++;
  if (HEADING_RE.test(sample)) signals++;
  if (BULLET_RE.test(sample)) signals++;
  if (NUMBERED_RE.test(sample)) signals++;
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
