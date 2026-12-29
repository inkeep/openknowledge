import type { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { Node as PmNode } from '@tiptap/pm/model';
import {
  blockIndexForLine,
  blockRangeToPositions,
  canonicalBlockKind,
  comparableChildCount,
  computeSourceBlocks,
  lineStartOffsets,
  lineToOffset,
  offsetToLine,
  type SourceBlock,
} from './block-spans';

export type ResolveConfidence = 'exact' | 'same-type-ordinal' | 'ordinal' | 'clamped';

export interface BlockAnchor {
  space: 'source' | 'wysiwyg';
  blockIndex: number;
  kind: string;
  content?: string;
  selectionInBlock?: number;
  atTextblockEnd?: boolean;
  textBlock?: { path: number[]; line: number };
  selectedText?: string;
}

export interface ResolvedPosition {
  blockStart: number;
  blockEnd: number;
  point: number;
  confidence: ResolveConfidence;
}

export interface DocSnapshot {
  source: string;
  doc: PmNode;
}

export interface ModeSwitchPositionResolver {
  captureFromWysiwyg(doc: PmNode, pos: number): BlockAnchor | null;
  captureFromSource(source: string, fullOffset: number): BlockAnchor | null;
  resolveInSource(anchor: BlockAnchor, snapshot: DocSnapshot): ResolvedPosition | null;
  resolveInWysiwyg(anchor: BlockAnchor, snapshot: DocSnapshot): ResolvedPosition | null;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(value, hi));
}

function normalizeBlockContent(content: string): string {
  return content.replace(/\s+/g, ' ').trim();
}

function contentMatches(anchor: BlockAnchor, target: string): boolean {
  if (target.includes('\ufffc')) return anchor.content?.trimEnd() === target.trimEnd();
  return (
    anchor.content !== undefined &&
    normalizeBlockContent(anchor.content) === normalizeBlockContent(target)
  );
}

function pageText(node: PmNode, end = node.content.size): string {
  return node.textBetween(0, end, '', (leaf) => (leaf.isInline ? '\ufffc' : ''));
}

function textOffsetFromPmPosition(node: PmNode, contentStart: number, pos: number): number {
  return pageText(node, clamp(pos - contentStart, 0, node.content.size)).length;
}

function pmPositionFromTextOffset(
  node: PmNode,
  contentStart: number,
  offset: number,
): number | null {
  let textOffset = 0;
  let match: number | null = null;
  node.descendants((child, relativePos) => {
    if (!child.isLeaf || !child.isInline || textOffset > offset) return;
    const length = child.nodeSize;
    const next = textOffset + length;
    if (offset >= textOffset && offset <= next) {
      match = contentStart + relativePos + clamp(offset - textOffset, 0, length);
    }
    textOffset = next;
  });
  return match;
}

function textOffsetFromSourcePosition(
  block: SourceBlock,
  pos: number,
  lineStart: number,
): number | undefined {
  const hit = block.textSegments.find((part) => pos >= part.sourceStart && pos < part.sourceEnd);
  if (hit) return hit.textStart + (hit.inlineObject ? 0 : pos - hit.sourceStart);
  const next = block.textSegments.find((part) => part.sourceStart >= lineStart);
  return next ? next.textStart : block.textSegments.at(-1)?.textEnd;
}

function sourcePositionFromTextOffset(
  block: SourceBlock,
  offset: number,
  atTextblockEnd: boolean,
): number | null {
  const segment = block.textSegments.findLast((part) =>
    atTextblockEnd ? part.textStart < offset : part.textStart <= offset,
  );
  if (!segment || offset > segment.textEnd) return null;
  if (segment.inlineObject) {
    return offset === segment.textEnd ? segment.sourceEnd : segment.sourceStart;
  }
  return segment.sourceStart + offset - segment.textStart;
}

function ownPlace(
  block: SourceBlock,
  target: NonNullable<BlockAnchor['textBlock']>,
  source: string,
  lineStarts: number[],
): { point: number; isEmpty: boolean } {
  let node = block.node;
  let isOmitted = false;
  const shift = block.start - (node.position?.start.line ?? 1);
  for (const index of target.path) {
    if (!('children' in node) || node.type === 'tableCell') break;
    const lacksWords = node.type === 'listItem' && node.children[0]?.type !== 'paragraph';
    isOmitted = lacksWords && index === 0;
    const child = node.children[lacksWords ? index - 1 : index];
    if (!child?.position) break;
    node = child;
  }
  const startOf = (line: number) => lineToOffset(lineStarts, line, source.length);
  if (!node.position) return { point: startOf(block.start), isEmpty: false };
  const { start, end } = node.position;
  const inside = 'children' in node ? node.children[0]?.position?.start : undefined;
  const from = block.bodyOffset + (start.offset ?? 0);
  const contentFrom = inside && block.bodyOffset + (inside.offset ?? 0);
  const isBlankCode = node.type === 'code' && node.value === '';
  const isEmpty = isOmitted || isBlankCode || ('children' in node && node.children.length === 0);
  if (node.type === 'tableCell') return { point: contentFrom ?? from + 1, isEmpty };
  if (contentFrom && isOmitted && inside.line === start.line) {
    return { point: contentFrom, isEmpty };
  }
  if (node.type === 'heading' && isEmpty) {
    const signs = /^#{1,6}[ \t]?/.exec(source.slice(from, from + 7));
    return { point: from + (signs?.[0].length ?? 0), isEmpty };
  }
  const fence = node.type === 'code' && node.data?.sourceStyle === 'fenced' ? 1 : 0;
  const first = node.type === 'paragraph' ? (inside?.line ?? start.line) : start.line;
  const own = first + fence + target.line;
  const line = shift + (isBlankCode && own >= end.line ? start.line : Math.min(own, end.line));
  const text = source.slice(startOf(line), startOf(line + 1)).replace(/\r?\n$/, '');
  return { point: startOf(line) + (isEmpty ? text.length : 0), isEmpty };
}

function gradeFor(
  anchor: BlockAnchor,
  target: { inRange: boolean; tripwireOk: boolean; kind: string; text: string },
): ResolveConfidence {
  if (!target.inRange) return 'clamped';
  if (!target.tripwireOk) return 'ordinal';
  if (contentMatches(anchor, target.text)) return 'exact';
  if (anchor.kind === target.kind) return 'same-type-ordinal';
  return 'ordinal';
}

interface ComparableBlock {
  kind: string;
  text: string;
}

function mergedListRun(
  wysiwyg: readonly ComparableBlock[],
  start: number,
  sourceList: ComparableBlock,
  nextSource: ComparableBlock | undefined,
): number {
  const merged = normalizeBlockContent(sourceList.text);
  let joined = '';
  for (let w = start; ; w++) {
    const block = wysiwyg[w];
    if (block?.kind !== 'list') return 1;
    joined += block.text;
    const normalized = normalizeBlockContent(joined);
    if (normalized === merged) return w + 1 - start + textlessListsFrom(wysiwyg, w + 1, nextSource);
    if (!merged.startsWith(normalized)) return 1;
  }
}

function textlessListsFrom(
  wysiwyg: readonly ComparableBlock[],
  start: number,
  nextSource: ComparableBlock | undefined,
): number {
  if (nextSource?.kind === 'list') return 0;
  let w = start;
  for (
    let block = wysiwyg[w];
    block?.kind === 'list' && normalizeBlockContent(block.text) === '';
    block = wysiwyg[w]
  ) {
    w++;
  }
  return w - start;
}

function alignWysiwygToSource(
  wysiwyg: readonly ComparableBlock[],
  source: readonly ComparableBlock[],
): number[] | null {
  const sourceIndexOf: number[] = [];
  let w = 0;
  for (const [s, sourceBlock] of source.entries()) {
    const block = wysiwyg[w];
    if (block === undefined || block.kind !== sourceBlock.kind) return null;
    const run = block.kind === 'list' ? mergedListRun(wysiwyg, w, sourceBlock, source[s + 1]) : 1;
    for (let k = 0; k < run; k++) sourceIndexOf[w++] = s;
  }
  return w === wysiwyg.length ? sourceIndexOf : null;
}

function wysiwygBlocks(doc: PmNode, count: number): ComparableBlock[] {
  return Array.from({ length: count }, (_, i) => {
    const child = doc.child(i);
    return { kind: canonicalBlockKind(child.type.name), text: pageText(child) };
  });
}

interface SourceIndex {
  blocks: SourceBlock[];
  lineStarts: number[];
}

export function createApproxResolver(md: MarkdownManager): ModeSwitchPositionResolver {
  let indexedSource: string | null = null;
  let index: SourceIndex | null = null;

  function indexOf(source: string): SourceIndex {
    if (index !== null && indexedSource === source) return index;
    index = {
      blocks: computeSourceBlocks(source, md).blocks,
      lineStarts: lineStartOffsets(source),
    };
    indexedSource = source;
    return index;
  }

  return {
    captureFromWysiwyg(doc, pos) {
      if (doc.childCount === 0) return null;
      const p = clamp(pos, 0, doc.content.size);
      let acc = 0;
      let blockIndex = doc.childCount - 1;
      let blockContentStart = 0;
      for (let i = 0; i < doc.childCount; i++) {
        const size = doc.child(i).nodeSize;
        if (p < acc + size) {
          blockIndex = i;
          blockContentStart = acc + 1;
          break;
        }
        acc += size;
        blockContentStart = acc + 1;
      }
      const node = doc.child(blockIndex);
      const anchor: BlockAnchor = {
        space: 'wysiwyg',
        blockIndex,
        kind: canonicalBlockKind(node.type.name),
        content: pageText(node),
      };
      anchor.selectionInBlock = textOffsetFromPmPosition(node, blockContentStart, p);
      const at = doc.resolve(p);
      const { parent, parentOffset } = at;
      const path: number[] = [];
      for (let depth = 1; depth <= at.depth; depth++) {
        const part = at.node(depth);
        if (part.isTextblock) {
          const before = part.textBetween(0, p - at.start(depth), '', (leaf) =>
            leaf.type.name === 'hardBreak' && leaf.attrs.hardBreakStyle !== 'html' ? '\n' : '',
          );
          anchor.textBlock = { path, line: before.split('\n').length - 1 };
          break;
        }
        path.push(at.index(depth));
      }
      anchor.atTextblockEnd =
        parent.isTextblock && parent.content.size > 0 && parentOffset === parent.content.size;
      return anchor;
    },

    captureFromSource(source, fullOffset) {
      const { blocks, lineStarts: offsets } = indexOf(source);
      if (blocks.length === 0) return null;
      const offset = clamp(fullOffset, 0, source.length);
      const line = offsetToLine(offsets, offset);
      const blockIndex = blockIndexForLine(blocks, line);
      if (blockIndex === null) return null;
      const block = blocks[blockIndex];
      if (!block) return null;
      const anchor: BlockAnchor = {
        space: 'source',
        blockIndex,
        kind: block.kind,
        content: block.text,
      };
      if (line < block.start) anchor.selectionInBlock = 0;
      else if (line > block.end) anchor.selectionInBlock = block.text.length;
      else {
        anchor.selectionInBlock = textOffsetFromSourcePosition(
          block,
          offset,
          lineToOffset(offsets, line, source.length),
        );
      }
      return anchor;
    },

    resolveInSource(anchor, { source, doc }) {
      const { blocks, lineStarts: offsets } = indexOf(source);
      if (blocks.length === 0) return null;
      const count = comparableChildCount(doc);
      const tripwireOk = count === blocks.length;
      const matched =
        tripwireOk || anchor.space === 'source'
          ? undefined
          : alignWysiwygToSource(wysiwygBlocks(doc, count), blocks)?.[anchor.blockIndex];
      const inRange =
        matched !== undefined || (anchor.blockIndex >= 0 && anchor.blockIndex < blocks.length);
      const idx = matched ?? clamp(anchor.blockIndex, 0, blocks.length - 1);
      const block = blocks[idx];
      const blockStart = lineToOffset(offsets, block.start, source.length);
      const blockEnd = Math.min(lineToOffset(offsets, block.end + 1, source.length), source.length);
      const confidence = gradeFor(anchor, {
        inRange,
        tripwireOk,
        kind: block.kind,
        text: block.text,
      });
      const own =
        anchor.textBlock && (confidence === 'exact' || confidence === 'same-type-ordinal')
          ? ownPlace(block, anchor.textBlock, source, offsets)
          : undefined;
      const sameCharacter =
        confidence === 'exact' && anchor.selectionInBlock !== undefined && !own?.isEmpty
          ? sourcePositionFromTextOffset(
              block,
              anchor.selectionInBlock,
              anchor.atTextblockEnd === true,
            )
          : null;
      if (sameCharacter !== null) return { blockStart, blockEnd, point: sameCharacter, confidence };
      return {
        blockStart,
        blockEnd,
        point: own?.point ?? blockStart,
        confidence: own ? 'same-type-ordinal' : confidence,
      };
    },

    resolveInWysiwyg(anchor, { source, doc }) {
      const count = comparableChildCount(doc);
      if (count === 0) return null;
      const { blocks } = indexOf(source);
      const tripwireOk = count === blocks.length;
      const aligned =
        tripwireOk || anchor.space === 'wysiwyg'
          ? null
          : alignWysiwygToSource(wysiwygBlocks(doc, count), blocks);
      const firstAligned = aligned?.indexOf(anchor.blockIndex) ?? -1;
      const matched = firstAligned >= 0 ? firstAligned : undefined;
      const inRange =
        matched !== undefined || (anchor.blockIndex >= 0 && anchor.blockIndex < count);
      const idx = matched ?? clamp(anchor.blockIndex, 0, count - 1);
      const range = blockRangeToPositions(doc, idx, idx + 1);
      if (range === null) return null;
      const node = doc.child(idx);
      const confidence = gradeFor(anchor, {
        inRange,
        tripwireOk,
        kind: canonicalBlockKind(node.type.name),
        text: pageText(node),
      });
      let point = range.from;
      if (confidence === 'exact' && anchor.selectionInBlock !== undefined) {
        let contentStart = 1;
        for (let i = 0; i < idx; i++) contentStart += doc.child(i).nodeSize;
        point = pmPositionFromTextOffset(node, contentStart, anchor.selectionInBlock) ?? range.from;
      }
      return { blockStart: range.from, blockEnd: range.to, point, confidence };
    },
  };
}
