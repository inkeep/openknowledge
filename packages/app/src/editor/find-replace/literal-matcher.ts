import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type {
  FindCommentMatch,
  FindCommentText,
  FindMatchRange,
  FindNodeText,
  FindOptions,
} from './find-types';

interface TextMatchRange {
  start: number;
  end: number;
  text: string;
}

const ASCII_WORD_RE = /[A-Za-z0-9_]/;
const CASE_CLUSTER_RE = /\P{M}\p{M}*|\p{M}+/gu;

function isAsciiWordChar(char: string | undefined): boolean {
  return char !== undefined && ASCII_WORD_RE.test(char);
}

function isWholeWordMatch(text: string, start: number, end: number): boolean {
  return !isAsciiWordChar(text[start - 1]) && !isAsciiWordChar(text[end]);
}

interface SearchableText {
  readonly searched: string;
  readonly sourceStart: (searchedIndex: number) => number;
  readonly sourceEnd: (searchedEnd: number) => number;
  readonly searchedIndex: (sourceIndex: number) => number;
}

function unchanged(text: string): SearchableText {
  return {
    searched: text,
    sourceStart: (index) => index,
    sourceEnd: (end) => end,
    searchedIndex: (index) => index,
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
  const searchedAt: number[] = [];
  for (const { 0: cluster, index } of text.matchAll(CASE_CLUSTER_RE)) {
    for (const span of caseSpans(cluster)) {
      const sourceStart = index + span.offset;
      const unitwise = span.lowered === span.source;
      for (let unit = 0; unit < span.source; unit += 1) {
        searchedAt[sourceStart + unit] = startOf.length + (unitwise ? unit : 0);
      }
      for (let unit = 0; unit < span.lowered; unit += 1) {
        startOf.push(unitwise ? sourceStart + unit : sourceStart);
        endOf.push(unitwise ? sourceStart + unit + 1 : sourceStart + span.source);
      }
    }
  }
  searchedAt[text.length] = startOf.length;
  return {
    searched: lowered,
    sourceStart: (index) => startOf[index],
    sourceEnd: (end) => endOf[end - 1],
    searchedIndex: (index) => searchedAt[index],
  };
}

export function findLiteralMatchesInText(
  text: string,
  query: string,
  options: FindOptions,
): TextMatchRange[] {
  if (query.length === 0) return [];

  const haystack = options.caseSensitive ? unchanged(text) : lowercaseWithSourceSpans(text);
  const needle = options.caseSensitive ? query : query.toLocaleLowerCase();
  const matches: TextMatchRange[] = [];

  let searchFrom = 0;
  while (searchFrom <= haystack.searched.length - needle.length) {
    const index = haystack.searched.indexOf(needle, searchFrom);
    if (index === -1) break;

    const start = haystack.sourceStart(index);
    const end = haystack.sourceEnd(index + needle.length);
    if (!options.wholeWord || isWholeWordMatch(text, start, end)) {
      matches.push({ start, end, text: text.slice(start, end) });
    }
    searchFrom = haystack.searchedIndex(end);
  }

  return matches;
}

export function findLiteralMatchesInDoc(
  doc: ProseMirrorNode,
  query: string,
  options: FindOptions,
  nodeText: FindNodeText = () => [],
): FindMatchRange[] {
  if (query.length === 0) return [];

  const matches: FindMatchRange[] = [];
  doc.descendants((node, pos) => {
    if (node.isText && typeof node.text === 'string') {
      for (const match of findLiteralMatchesInText(node.text, query, options)) {
        matches.push({
          from: pos + match.start,
          to: pos + match.end,
          text: match.text,
          target: 'text',
        });
      }
      return;
    }
    for (const rendered of nodeText(node)) {
      const prefix =
        rendered.target === 'atom'
          ? rendered.searchPrefixes?.find((char) => query.startsWith(char))
          : undefined;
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
