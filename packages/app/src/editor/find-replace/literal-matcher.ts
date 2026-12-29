import { projectToLf } from '@inkeep/openknowledge-core/bridge';
import { Mark, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import type {
  FindCommentMatch,
  FindCommentText,
  FindInlinePart,
  FindMatchRange,
  FindNodeText,
  FindOptions,
} from './find-types';

interface TextMatchRange {
  start: number;
  end: number;
  text: string;
}

const UNSEGMENTED_SCRIPT = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]`;
const WORD_LETTER = String.raw`(?!${UNSEGMENTED_SCRIPT})[\p{L}\p{N}_]`;
const LETTER_MARK = String.raw`(?![\ufe0f\u20e3])\p{M}`;
const JOINER = String.raw`[\u200c\u200d]`;
const AFTER_WORD_LETTER = `(?<=${WORD_LETTER}(?:${LETTER_MARK}|${JOINER})*)`;
const WORD_BEFORE = new RegExp(AFTER_WORD_LETTER, 'uy');
const WORD_AFTER = new RegExp(
  `(?=${JOINER}*${WORD_LETTER})|${AFTER_WORD_LETTER}(?=${JOINER}*${LETTER_MARK})`,
  'uy',
);
const CASE_CLUSTER_RE = /\P{M}\p{M}*|\p{M}+/gu;

function holdsAt(boundary: RegExp, text: string, index: number): boolean {
  boundary.lastIndex = index;
  return boundary.test(text);
}

export function followsWordLetter(text: string, index: number): boolean {
  return holdsAt(WORD_BEFORE, text, index);
}

function isWholeWordMatch(text: string, start: number, end: number): boolean {
  return !followsWordLetter(text, start) && !holdsAt(WORD_AFTER, text, end);
}

interface SearchableText {
  readonly searched: string;
  readonly sourceStart: (searchedIndex: number) => number;
  readonly sourceEnd: (searchedEnd: number) => number;
}

function unchanged(text: string): SearchableText {
  return {
    searched: text,
    sourceStart: (index) => index,
    sourceEnd: (end) => end,
  };
}

interface CaseSpan {
  readonly offset: number;
  readonly source: number;
  readonly lowered: number;
}

function caseSpans(cluster: string): readonly CaseSpan[] {
  const lowered = cluster.toLocaleLowerCase();
  const whole = [{ offset: 0, source: cluster.length, lowered: lowered.length }];
  if (lowered.length === cluster.length) return whole;
  const points = [...cluster].map((point) => ({ point, lowered: point.toLocaleLowerCase() }));
  if (points.map((point) => point.lowered).join('') !== lowered) return whole;
  let offset = 0;
  return points.map((point) => {
    const span = { offset, source: point.point.length, lowered: point.lowered.length };
    offset += point.point.length;
    return span;
  });
}

function lowercaseWithSourceSpans(text: string): SearchableText {
  const lowered = text.toLocaleLowerCase();
  if (lowered.length === text.length) return { ...unchanged(text), searched: lowered };
  const startOf: number[] = [];
  const endOf: number[] = [];
  for (const { 0: cluster, index } of text.matchAll(CASE_CLUSTER_RE)) {
    for (const span of caseSpans(cluster)) {
      const sourceStart = index + span.offset;
      const unitwise = span.lowered === span.source;
      for (let unit = 0; unit < span.lowered; unit += 1) {
        startOf.push(unitwise ? sourceStart + unit : sourceStart);
        endOf.push(unitwise ? sourceStart + unit + 1 : sourceStart + span.source);
      }
    }
  }
  return {
    searched: lowered,
    sourceStart: (index) => startOf[index],
    sourceEnd: (end) => endOf[end - 1],
  };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function composedOffsets(text: string, composed: string): number[] {
  const offsets: number[] = [];
  if (text === composed) return offsets;
  let at = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    const normalized = segment.normalize('NFC');
    offsets[at] = index;
    for (let i = 0; i < normalized.length && normalized[i] === segment[i]; i++) {
      offsets[at + i + 1] = index + i + 1;
    }
    at += normalized.length;
    for (let i = 1; i < normalized.length && normalized.at(-i) === segment.at(-i); i++) {
      offsets[at - i] = index + segment.length - i;
    }
  }
  offsets[at] = text.length;
  return offsets;
}

export function findLiteralMatchesInText(
  text: string,
  query: string,
  options: FindOptions,
): TextMatchRange[] {
  const joinedQuery = query.replaceAll('\u00ad', '');
  if (!joinedQuery) return [];
  const joined = text.replaceAll('\u00ad', '');
  const offsets: number[] = [];
  if (text !== joined) {
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '\u00ad') offsets.push(i);
    }
  }
  const cased = options.caseSensitive ? unchanged(joined) : lowercaseWithSourceSpans(joined);
  const haystack = cased.searched.normalize('NFC');
  const boundaries = composedOffsets(cased.searched, haystack);
  const needle = (options.caseSensitive ? joinedQuery : joinedQuery.toLocaleLowerCase()).normalize(
    'NFC',
  );
  const matches: TextMatchRange[] = [];

  let searched = 0;
  let consumed = 0;
  while (searched <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, searched);
    if (index === -1) break;
    searched = index + 1;

    const left = boundaries.length ? boundaries[index] : index;
    const right = boundaries.length ? boundaries[index + needle.length] : index + needle.length;
    if (left === undefined || right === undefined) continue;
    const start = cased.sourceStart(left);
    const end = cased.sourceEnd(right);
    if (start < consumed) continue;
    consumed = end;
    searched = index + needle.length;
    if (options.wholeWord && !isWholeWordMatch(joined, start, end)) continue;
    const from = offsets.length ? offsets[start] : start;
    const to = offsets.length ? offsets[end - 1] + 1 : end;
    matches.push({ start: from, end: to, text: text.slice(from, to) });
  }

  return matches;
}

const MARKS_BEYOND_LOOKS = new Set(['link', 'comment', 'commentThread']);

export function marksBeyondLooks(marks: readonly Mark[]): readonly Mark[] {
  return marks.filter(({ type }) => MARKS_BEYOND_LOOKS.has(type.name));
}

export function isOneText(doc: ProseMirrorNode, from: number, to: number): boolean {
  let marks: readonly Mark[] | undefined;
  let isOne = true;
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isInline || (!node.isText && pos < from)) return;
    const own = marksBeyondLooks(node.marks);
    marks ??= own;
    isOne &&= node.isText && Mark.sameSet(marks, own);
  });
  return isOne;
}

interface InlineSpan {
  target: 'text' | 'atom';
  marks: readonly Mark[];
  from: number;
  to: number;
  start: number;
  end: number;
}

function matchedPart(span: InlineSpan, text: string, start: number, end: number): FindInlinePart {
  const left = Math.max(span.start, start);
  const right = Math.min(span.end, end);
  const value = text.slice(left, right);
  const from = left - span.start;
  const to = right - span.start;
  return span.target === 'text'
    ? { target: 'text', from: span.from + from, to: span.from + to, text: value }
    : { target: 'atom', from: span.from, to: span.to, start: from, end: to, text: value };
}

export function findLiteralMatchesInDoc(
  doc: ProseMirrorNode,
  query: string,
  options: FindOptions,
  nodeText: FindNodeText = () => [],
): FindMatchRange[] {
  if (query.length === 0) return [];

  const matches: FindMatchRange[] = [];
  let text = '';
  let isCode = false;
  const spans: InlineSpan[] = [];

  function flush() {
    if (!text) return;
    const lines = projectToLf(text);
    const searched = isCode ? lines.text : lines.text.replaceAll('\n', ' ');
    let first = 0;
    for (const match of findLiteralMatchesInText(searched, query, options)) {
      const start = lines.toRawOffset(match.start);
      const end = lines.toRawOffset(match.end);
      while (spans[first].end <= start) first++;
      const parts: FindInlinePart[] = [];
      for (let i = first; i < spans.length && spans[i].start < end; i++) {
        parts.push(matchedPart(spans[i], text, start, end));
      }
      matches.push(
        parts.length === 1
          ? parts[0]
          : {
              target: 'mixed',
              from: parts[0].from,
              to: parts[parts.length - 1].to,
              text: match.text,
              parts,
            },
      );
    }
    text = '';
    spans.length = 0;
  }

  function append(
    { target, from, to }: Pick<InlineSpan, 'target' | 'from' | 'to'>,
    value: string,
    marks: readonly Mark[] = [],
  ) {
    const previous = spans.at(-1);
    const start = text.length;
    text += value;
    if (target === 'text' && previous?.target === 'text' && Mark.sameSet(previous.marks, marks)) {
      previous.end = text.length;
      previous.to = to;
    } else {
      spans.push({ target, marks, from, to, start, end: text.length });
    }
  }

  doc.descendants((node, pos, parent) => {
    if (spans.length && spans[spans.length - 1].to !== pos) flush();
    if (node.isText && typeof node.text === 'string') {
      isCode = parent?.type.spec.code === true;
      append(
        { target: 'text', from: pos, to: pos + node.nodeSize },
        node.text,
        marksBeyondLooks(node.marks),
      );
      return;
    }
    for (const rendered of nodeText(node)) {
      const prefix =
        rendered.target === 'atom'
          ? rendered.searchPrefixes?.find((char) => query.startsWith(char))
          : undefined;
      if (rendered.target === 'atom' && prefix === undefined) {
        append({ target: 'atom', from: pos, to: pos + node.nodeSize }, rendered.text);
        continue;
      }
      flush();
      const searched = prefix === undefined ? query : query.slice(prefix.length);
      const found = searched
        ? findLiteralMatchesInText(rendered.text, searched, options)
        : [{ start: 0, end: 0, text: '' }];
      for (const match of found) {
        matches.push({
          ...rendered,
          from: pos,
          to: pos + node.nodeSize,
          text: match.text,
          start: match.start,
          end: match.end,
        });
      }
    }
  });
  flush();
  return matches;
}

export function findLiteralMatchesInComments(
  comments: readonly FindCommentText[],
  query: string,
  options: FindOptions,
): FindCommentMatch[] {
  if (query.length === 0) return [];
  return comments.flatMap(({ threadId, messageId, text }) =>
    findLiteralMatchesInText(text, query, options).map((match, occurrence) => ({
      target: 'comment' as const,
      threadId,
      messageId,
      occurrence,
      text: match.text,
    })),
  );
}
