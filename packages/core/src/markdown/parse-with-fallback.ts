import type { JSONContent } from '@tiptap/core';
import {
  incrementBlockFallback,
  incrementWholeDocBudgetFallback,
  incrementWholeDocFallback,
} from '../metrics/parse-health.ts';
import {
  carriedLeadingEmpties,
  carriedTrailingEmpties,
  LEADING_LINE_BREAKS_RE,
  splitDocumentHeadBom,
  splitUncarriedDocHead,
  TRAILING_LINE_BREAKS_RE,
  type UncarriedDocHead,
} from './doc-edge-blank-runs.ts';
import { findFencedRegions, isInsideFence, type SortedRegions } from './fence-regions.ts';
import { blankLineParagraphCount } from './interior-blank-runs.ts';
import { hoistRefDefs } from './ref-def-hoist.ts';

export const MAX_SPLIT_DEPTH = 20;

type ParseFn = (markdown: string) => JSONContent;

interface ParseWithFallbackOptions {
  parse: ParseFn;
}

export const MAX_FALLBACK_PARSE_CHARS = 256 * 1024;
export const MAX_TOTAL_PARSE_CALLS = 1000;

const BUDGET_EXHAUSTED = 'parse budget exhausted';

interface ParseBudget {
  calls: number;
  reparsedChars: number;
}

export function parseWithFallback(source: string, opts: ParseWithFallbackOptions): JSONContent {
  return parseRecursive(source, opts.parse, 0);
}

function budgetExhausted(budget: ParseBudget): boolean {
  return budget.calls >= MAX_TOTAL_PARSE_CALLS || budget.reparsedChars >= MAX_FALLBACK_PARSE_CHARS;
}

function chargeBudget(budget: ParseBudget, parsedSource: string, isFirstParse: boolean): void {
  budget.calls += 1;
  if (!isFirstParse) budget.reparsedChars += parsedSource.length;
}

const MAX_ERROR_MESSAGE_LEN = 500;

function errorPayload(err: unknown): { name: string; message: string; stack?: string } {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message.slice(0, MAX_ERROR_MESSAGE_LEN),
      stack: err.stack?.split('\n').slice(0, 4).join('\n'),
    };
  }
  return {
    name: 'UnknownError',
    message: String(err ?? 'unknown').slice(0, MAX_ERROR_MESSAGE_LEN),
  };
}

type PagePiece<Result> =
  | {
      readonly type: 'read';
      readonly start: number;
      readonly result: Result;
      readonly isOneBlock: boolean;
    }
  | {
      readonly type: 'source';
      readonly start: number;
      readonly text: string;
      readonly span: Region;
      readonly reason: string;
    }
  | { readonly type: 'blank-lines'; readonly count: number };

type ReadPiece<Result> = (source: string, definitions: string) => Result;

type ReportFallback = (
  event: 'mdx-block-fallback' | 'mdx-whole-doc-fallback',
  detail: { readonly reason: string; readonly [field: string]: unknown },
) => void;

interface PageReader<Result> {
  readonly read: ReadPiece<Result>;
  readonly report: ReportFallback;
  readonly budget: ParseBudget;
}

export function splitPage<Result>(page: string, read: ReadPiece<Result>): PagePiece<Result>[] {
  const budget = { calls: 0, reparsedChars: 0 };
  return piecesOf(page, 0, 0, '', { read, report: () => {}, budget });
}

function shownAsSource(
  text: string,
  start: number,
  reason: string,
  span: Region = { start: 0, end: text.length },
): PagePiece<never> {
  return { type: 'source', start, text, span, reason };
}

function blankLines(count: number): PagePiece<never> {
  return { type: 'blank-lines', count };
}

function piecesOf<Result>(
  source: string,
  start: number,
  depth: number,
  hoistedRefDefs: string,
  reader: PageReader<Result>,
): PagePiece<Result>[] {
  if (depth > MAX_SPLIT_DEPTH) {
    const reason = 'MAX_SPLIT_DEPTH exceeded';
    reader.report('mdx-whole-doc-fallback', { reason });
    return [shownAsSource(source, start, reason)];
  }

  if (budgetExhausted(reader.budget)) {
    reportBudgetExhausted(reader);
    return [shownAsSource(source, start, BUDGET_EXHAUSTED)];
  }
  chargeBudget(reader.budget, hoistedRefDefs + source, depth === 0);

  try {
    const result = reader.read(source, hoistedRefDefs);
    return [{ type: 'read', start, result, isOneBlock: false }];
  } catch (e: unknown) {
    const text = depth === 0 ? splitDocumentHeadBom(source).source : source;
    const textStart = start + source.length - text.length;
    return piecesAroundError(text, textStart, depth, e, hoistedRefDefs, reader);
  }
}

function piecesAroundError<Result>(
  source: string,
  start: number,
  depth: number,
  err: unknown,
  hoistedRefDefs: string,
  reader: PageReader<Result>,
): PagePiece<Result>[] {
  const inputOffset = extractErrorOffset(err);
  const payload = errorPayload(err);
  if (inputOffset === undefined) {
    if (depth === 0) {
      const perBlock = piecesPerBlock(source, start, err, reader);
      if (perBlock) return perBlock;
    }
    reader.report('mdx-whole-doc-fallback', { reason: payload.message, error: payload });
    return [shownAsSource(source, start, payload.message)];
  }

  const offset = inputOffset - hoistedRefDefs.length;
  reader.report('mdx-block-fallback', { offset, reason: payload.message, error: payload });

  try {
    const region = findFallbackRegion(source, offset);
    const brokenSrc = source.slice(region.start, region.end);
    const beforeRaw = source.slice(0, region.start);
    const afterRaw = source.slice(region.end);
    const beforeSrc = beforeRaw.replace(TRAILING_LINE_BREAKS_RE, '');
    const afterSrc = afterRaw.replace(LEADING_LINE_BREAKS_RE, '');

    const before = beforeSrc.trim()
      ? [
          ...piecesOf(beforeSrc, start, depth + 1, hoistedRefDefs, reader),
          blankLines(blankLineParagraphCount(beforeRaw.slice(beforeSrc.length))),
        ]
      : [blankLines(carriedLeadingEmpties(beforeRaw))];
    const after = afterSrc.trim()
      ? [
          blankLines(blankLineParagraphCount(afterRaw.slice(0, afterRaw.length - afterSrc.length))),
          ...piecesOf(
            afterSrc,
            start + source.length - afterSrc.length,
            depth + 1,
            hoistedRefDefs + hoistRefDefs(beforeSrc),
            reader,
          ),
        ]
      : [blankLines(carriedTrailingEmpties(afterRaw))];

    const broken = shownAsSource(brokenSrc, start + region.start, payload.message, region);

    return [...before, broken, ...after];
  } catch (recoveryErr) {
    const recoveryPayload = errorPayload(recoveryErr);
    const reason = `Recovery failed: ${recoveryPayload.message}`;
    reader.report('mdx-whole-doc-fallback', {
      reason,
      recoveryPath: 'block-split-then-rejoin',
      error: recoveryPayload,
      originalError: payload,
    });
    return [shownAsSource(source, start, reason)];
  }
}

const logFallback: ReportFallback = (event, detail) => {
  if (event === 'mdx-block-fallback') incrementBlockFallback();
  else if (detail.reason === BUDGET_EXHAUSTED) incrementWholeDocBudgetFallback();
  else incrementWholeDocFallback();
  console.warn(JSON.stringify({ event, ...detail }));
};

export function parseRecursive(
  source: string,
  parse: ParseFn,
  depth: number,
  budget: ParseBudget = { calls: 0, reparsedChars: 0 },
): JSONContent {
  const pieces = piecesOf(source, 0, depth, '', {
    read: (piece, definitions) => parseCarryingDefinitions(parse, piece, definitions),
    report: logFallback,
    budget,
  });
  const [first] = pieces;
  if (pieces.length === 1 && first?.type === 'read') return first.result;
  const content = pieces.flatMap(pieceContent);
  return withUncarriedDocHead(
    { type: 'doc', content: content.length > 0 ? content : [{ type: 'paragraph', content: [] }] },
    splitUncarriedDocHead(source),
  );
}

function pieceContent(piece: PagePiece<JSONContent>): JSONContent[] {
  switch (piece.type) {
    case 'read': {
      const content = piece.result.content ?? [];
      return piece.isOneBlock ? withoutEmptyParagraphs(content) : content;
    }
    case 'source':
      return [rawFallbackNode(piece.text, piece.span.start, piece.span.end, piece.reason)];
    case 'blank-lines':
      return Array.from({ length: piece.count }, () => ({ type: 'paragraph' }));
  }
}

function withoutEmptyParagraphs(content: JSONContent[]): JSONContent[] {
  return content.filter((node) => node.type !== 'paragraph' || (node.content?.length ?? 0) > 0);
}

function rawBlockOpensWith(doc: JSONContent, text: string): boolean {
  const first = doc.content?.[0];
  return first?.type === 'rawMdxFallback' && first.content?.[0]?.text?.startsWith(text) === true;
}

function withUncarriedDocHead(doc: JSONContent, head: UncarriedDocHead): JSONContent {
  const leading =
    head.leading === '\n' && !rawBlockOpensWith(doc, head.leading) ? head.leading : '';
  if (head.bom === '' && leading === '') return doc;
  return {
    ...doc,
    attrs: {
      ...doc.attrs,
      sourceDocBoundary: {
        ...(head.bom !== '' ? { bom: true } : {}),
        ...(leading !== '' ? { leading } : {}),
      },
    },
  };
}

function parseCarryingDefinitions(
  parse: ParseFn,
  source: string,
  hoistedRefDefs: string,
): JSONContent {
  const doc = parse(hoistedRefDefs + source);
  if (!hoistedRefDefs) return doc;
  const carried = withoutEmptyParagraphs(parse(hoistedRefDefs).content ?? []);
  const content = doc.content ?? [];
  if (JSON.stringify(content.slice(0, carried.length)) === JSON.stringify(carried)) {
    return { ...doc, content: content.slice(carried.length) };
  }
  return parse(source);
}

interface VFilePlace {
  offset?: number;
  start?: { offset?: number };
}

function extractErrorOffset(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { place?: VFilePlace; position?: VFilePlace };

  if (e.place && typeof e.place.offset === 'number') return e.place.offset;
  if (e.place?.start && typeof e.place.start.offset === 'number') return e.place.start.offset;
  if (e.position && typeof e.position.offset === 'number') return e.position.offset;
  if (e.position?.start && typeof e.position.start.offset === 'number')
    return e.position.start.offset;

  return undefined;
}

interface Region {
  start: number;
  end: number;
}

function blankLineSpans(src: string): Region[] {
  const BLANK_RE = /\n\s*\n/g;
  return Array.from(src.matchAll(BLANK_RE), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function firstSpanFrom(spans: Region[], offset: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid].start >= offset) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function nearestBlankLineBefore(spans: Region[], offset: number): number | null {
  const next = firstSpanFrom(spans, offset);
  return next > 0 ? spans[next - 1].end : null;
}

function nearestBlankLineAfter(spans: Region[], offset: number): number | null {
  const next = firstSpanFrom(spans, offset);
  return next < spans.length ? spans[next].start : null;
}

export interface TagEvent {
  kind: 'open' | 'close' | 'self-close';
  name: string;
  start: number;
  end: number;
}

interface FallbackRegion {
  start: number;
  end: number;
  source: 'pair' | 'unmatched';
}

const MAX_TAG_SCAN_SPAN = 32 * 1024;
const TAG_START_RE = /<(\/?)([A-Z][A-Za-z0-9.]*)/g;

interface PendingTags {
  first: number;
  last: number;
}

function tagEnds(src: string): Uint32Array {
  const starts = new RegExp(TAG_START_RE);
  let count = 0;
  while (starts.test(src)) count++;

  const ends = new Uint32Array(count);
  if (count === 0) return ends;
  const nextTag = new Uint32Array(count);
  const primary = { level: 0, pending: new Map<number, PendingTags>() };
  const secondary = { level: 0, pending: new Map<number, PendingTags>() };
  let unquoted = primary;

  function joinPendingTags(
    pending: Map<number, PendingTags>,
    level: number,
    first: number,
    last: number,
  ): void {
    const group = pending.get(level);
    if (group) {
      nextTag[group.last] = first;
      group.last = last;
    } else {
      pending.set(level, { first, last });
    }
  }

  let index = 0;
  let tagStart = starts.exec(src)?.index;
  for (let pos = 0; pos < src.length; pos++) {
    const ch = src[pos];
    const { level, pending } = unquoted;
    if (pos === tagStart) {
      joinPendingTags(pending, level, index, index);
      index++;
      tagStart = starts.exec(src)?.index;
    } else if (ch === '"') {
      let slashes = 0;
      while (src[pos - slashes - 1] === '\\') slashes++;
      if (slashes % 2 === 0) {
        unquoted = unquoted === primary ? secondary : primary;
        continue;
      }
      for (const [startLevel, tags] of secondary.pending) {
        const depth = secondary.level - startLevel;
        joinPendingTags(primary.pending, primary.level - depth, tags.first, tags.last);
      }
      secondary.pending.clear();
      unquoted = secondary;
    } else if (ch === '{') {
      unquoted.level++;
    } else if (ch === '}') {
      unquoted.level--;
      const atZero = pending.get(level);
      if (atZero) {
        pending.delete(level);
        joinPendingTags(pending, unquoted.level, atZero.first, atZero.last);
      }
    } else if (ch === '>') {
      const group = pending.get(level);
      if (!group) continue;
      for (let i = group.first; ; i = nextTag[i]) {
        ends[i] = pos + 1;
        if (i === group.last) break;
      }
      pending.delete(level);
    }
  }
  return ends;
}

export function scanTagEvents(src: string, fences: SortedRegions): TagEvent[] {
  const events: TagEvent[] = [];
  const ends = tagEnds(src);
  let index = 0;
  let fence = 0;
  for (const match of src.matchAll(TAG_START_RE)) {
    const start = match.index;
    const end = ends[index++];
    if (!end || end > start + match[0].length + MAX_TAG_SCAN_SPAN) continue;
    while (fence < fences.length && fences[fence][1] <= start) fence++;
    if (fence < fences.length && fences[fence][0] <= start) continue;

    const kind = match[1] === '/' ? 'close' : src[end - 2] === '/' ? 'self-close' : 'open';
    events.push({ kind, name: match[2], start, end });
  }
  return events;
}

export function enumerateFallbackRegions(src: string): FallbackRegion[] {
  return fallbackRegionsOver(src, blankLineSpans(src));
}

function fallbackRegionsOver(src: string, blankLines: Region[]): FallbackRegion[] {
  const fences = findFencedRegions(src);
  const events = scanTagEvents(src, fences);
  const stack: { open: TagEvent; indices: number[]; blankCap: number }[] = [];
  let blank = 0;
  const openIndices = new Map<string, number[]>();
  const regions: FallbackRegion[] = [];

  for (const ev of events) {
    if (ev.kind === 'self-close') continue;

    if (ev.kind === 'open') {
      let indices = openIndices.get(ev.name);
      if (!indices) {
        indices = [];
        openIndices.set(ev.name, indices);
      }
      indices.push(stack.length);
      while (blank < blankLines.length && blankLines[blank].start < ev.start) blank++;
      const blankCap = blank < blankLines.length ? blankLines[blank].start : src.length;
      stack.push({ open: ev, indices, blankCap });
      continue;
    }

    const matchIdx = openIndices.get(ev.name)?.at(-1);
    if (matchIdx === undefined) continue;

    for (let i = stack.length - 1; i >= matchIdx; i--) {
      const { open, indices, blankCap } = stack[i];
      indices.pop();
      if (indices.length === 0) openIndices.delete(open.name);
      if (i === matchIdx) {
        regions.push({ start: open.start, end: ev.end, source: 'pair' });
        break;
      }
      regions.push({
        start: open.start,
        end: Math.min(ev.start, blankCap),
        source: 'unmatched',
      });
    }

    stack.length = matchIdx;
  }

  for (const { open, blankCap } of stack) {
    regions.push({
      start: open.start,
      end: blankCap,
      source: 'unmatched',
    });
  }

  return regions;
}

function findFallbackRegion(src: string, errorOffset: number): Region {
  const blankLines = blankLineSpans(src);
  const regions = fallbackRegionsOver(src, blankLines);

  let best: FallbackRegion | null = null;
  for (const r of regions) {
    if (r.start <= errorOffset && errorOffset <= r.end) {
      if (!best || r.end - r.start < best.end - best.start) best = r;
    }
  }
  if (best) return { start: best.start, end: best.end };

  const blockStart = nearestBlankLineBefore(blankLines, errorOffset) ?? 0;
  const blockEnd = nearestBlankLineAfter(blankLines, errorOffset) ?? src.length;
  return { start: blockStart, end: blockEnd };
}

interface SourceBlock {
  src: string;
  start: number;
  end: number;
}

function splitSourceIntoBlocks(source: string): SourceBlock[] {
  const fences = findFencedRegions(source);
  const BLANK_RUN_RE = /\n(?:[ \t]*\n)+/g;
  const blocks: SourceBlock[] = [];
  let start = 0;
  for (const match of source.matchAll(BLANK_RUN_RE)) {
    const runEnd = match.index + match[0].length;
    if (runEnd === source.length || isInsideFence(match.index, fences)) continue;
    blocks.push({ src: source.slice(start, match.index), start, end: match.index });
    start = runEnd;
  }
  blocks.push({ src: source.slice(start), start, end: source.length });
  return blocks.filter((block) => block.src.trim());
}

function piecesPerBlock<Result>(
  source: string,
  start: number,
  originalErr: unknown,
  reader: PageReader<Result>,
): PagePiece<Result>[] | null {
  const blocks = splitSourceIntoBlocks(source);
  if (blocks.length < 2) return null;

  const gap = LEADING_LINE_BREAKS_RE.exec(source)?.[0] ?? '';
  const leading = carriedLeadingEmpties(gap);
  const first = blocks[0];
  if (leading > 0 && first.start < gap.length) {
    first.src = source.slice(gap.length, first.end);
    first.start = gap.length;
  }
  const pieces: PagePiece<Result>[] = [blankLines(leading)];
  const originalMsg = (originalErr as Error)?.message?.slice(0, 160) ?? 'unknown';
  let anySucceeded = false;
  let hoistedRefDefs = '';

  for (const [index, block] of blocks.entries()) {
    const previous = blocks[index - 1];
    if (previous) {
      pieces.push(blankLines(blankLineParagraphCount(source.slice(previous.end, block.start))));
    }
    const blockStart = start + block.start;
    if (budgetExhausted(reader.budget)) {
      if (!anySucceeded) {
        reportBudgetExhausted(reader, { originalError: originalMsg });
        return [shownAsSource(source, start, BUDGET_EXHAUSTED)];
      }
      reportBudgetExhausted(reader, { offset: block.start, originalError: originalMsg });
      const rest = { start: block.start, end: source.length };
      pieces.push(shownAsSource(source.slice(rest.start), blockStart, BUDGET_EXHAUSTED, rest));
      break;
    }
    chargeBudget(reader.budget, hoistedRefDefs + block.src, false);
    try {
      const result = reader.read(block.src, hoistedRefDefs);
      hoistedRefDefs += hoistRefDefs(block.src);
      pieces.push({ type: 'read', start: blockStart, result, isOneBlock: true });
      anySucceeded = true;
    } catch (blockErr) {
      const blockMsg = (blockErr as Error)?.message?.slice(0, 200) ?? 'unknown block error';
      reader.report('mdx-block-fallback', {
        offset: block.start,
        reason: `Per-block recovery after position-less error: ${originalMsg}`,
        blockError: blockMsg,
        blockErrorName: (blockErr as Error)?.name,
      });
      pieces.push(shownAsSource(block.src, blockStart, blockMsg, block));
    }
  }

  return anySucceeded ? pieces : null;
}

function reportBudgetExhausted(
  { report, budget }: PageReader<unknown>,
  detail: { offset?: number; originalError?: string } = {},
): void {
  report('mdx-whole-doc-fallback', {
    reason: BUDGET_EXHAUSTED,
    calls: budget.calls,
    reparsedChars: budget.reparsedChars,
    ...detail,
  });
}

export function rawSourceDoc(source: string, reason: string): JSONContent {
  return { type: 'doc', content: [rawFallbackNode(source, 0, source.length, reason)] };
}

function rawFallbackNode(text: string, start: number, end: number, reason: string): JSONContent {
  return {
    type: 'rawMdxFallback',
    attrs: { reason, originalSpan: { start, end } },
    content: text ? [{ type: 'text', text }] : [],
  };
}
