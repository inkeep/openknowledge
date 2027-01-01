import { splitDocumentHeadBom } from '@inkeep/openknowledge-core';
import { isEditableTextDoc, isExcalidrawDoc, isMermaidDoc, isSystemDoc } from './cc1-broadcast.ts';
import { containsConflictMarkers, MAX_LCS_CELLS, type ReconcileInput } from './reconciliation.ts';

export {
  CONFLICT_MARKER_RE,
  containsConflictMarkers,
  MAX_LCS_CELLS,
  type ReconcileInput,
} from './reconciliation.ts';

export interface BlockConflict {
  blockIndex: number;
  base: string;
  ours: string;
  theirs: string;
}

export type ReconcileRefusalReason = 'conflict-markers' | 'no-base' | 'too-large';

export type ReconcileOutcome =
  | { kind: 'clean'; newContent: string }
  | {
      kind: 'merged';
      newContent: string;
      mergedBlocks: number;
      dedupSkipped?: true;
    }
  | { kind: 'conflicts'; newContent: string; conflicts: BlockConflict[]; dedupSkipped?: true }
  | { kind: 'refused'; reason: ReconcileRefusalReason }
  | { kind: 'noop' };

function trimTrailingNewlines(md: string): string {
  let end = md.length;
  while (end > 0 && md[end - 1] === '\n') end--;
  return md.slice(0, end);
}

const withoutIndent = (block: string) => block.trimStart();
const indentOf = (block: string) => block.slice(0, block.length - withoutIndent(block).length);
const indentWidth = (indent: string) => indent.replaceAll('\t', '    ').length;
const FENCE = /^(`{3,}|~{3,})/;
const MAX_FENCE_INDENT = 3;
const POINT = /^(?:[-+*]|\d+[.)])[ \t]+/;
const isPoint = (block: string) => POINT.test(withoutIndent(block));

function reindent(block: string, from: string, to: string): string {
  const isInside = (line: string) => line !== '' && line.startsWith(from);
  return block
    .split('\n')
    .map((line) => (isInside(line) ? to + line.slice(from.length) : line))
    .join('\n');
}

function indentBelow(block: string): string {
  const marker = POINT.exec(withoutIndent(block))?.[0] ?? '';
  return indentOf(block) + ' '.repeat(marker.length);
}

function parentPoints(blocks: string[]): (number | undefined)[] {
  const open: { index: number; width: number }[] = [];
  return blocks.map((block, index) => {
    const width = indentWidth(indentOf(block));
    while ((open.at(-1)?.width ?? 0) > width) open.pop();
    const parent = open.at(-1)?.index;
    if (isPoint(block)) open.push({ index, width: indentWidth(indentBelow(block)) });
    return parent;
  });
}

export function splitMarkdownBlocks(md: string): string[] {
  const normalized = trimTrailingNewlines(splitDocumentHeadBom(md).source);
  if (!normalized) return [];
  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: string | null = null;

  for (const line of lines) {
    const fenceMatch = line.match(FENCE);
    if (fenceMatch) {
      const char = fenceMatch[1][0];
      if (!fenceChar) fenceChar = char;
      else if (char === fenceChar) fenceChar = null;
    }
    const inFence = fenceChar !== null;
    if (!inFence && line.trim() === '') {
      if (current.length > 0) {
        const block = current.join('\n').trimEnd();
        if (block) blocks.push(block);
        current = [];
      }
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) {
    const block = current.join('\n').trimEnd();
    if (block) blocks.push(block);
  }
  return blocks;
}

export function reconcile(input: ReconcileInput): ReconcileOutcome {
  if (
    isSystemDoc(input.documentPath) ||
    isMermaidDoc(input.documentPath) ||
    isExcalidrawDoc(input.documentPath) ||
    isEditableTextDoc(input.documentPath)
  )
    return { kind: 'noop' };
  return mergeMarkdownBlocks(input);
}

export function reconcileMarkdown(input: ReconcileInput): ReconcileOutcome {
  return mergeMarkdownBlocks(input);
}

function mergeMarkdownBlocks(input: ReconcileInput): ReconcileOutcome {
  const { base, ours, theirs } = input;

  if (containsConflictMarkers(theirs)) {
    return { kind: 'refused', reason: 'conflict-markers' };
  }

  if (theirs === base) {
    return { kind: 'noop' };
  }

  if (ours === base) {
    return { kind: 'clean', newContent: theirs };
  }

  const baseBlocks = splitMarkdownBlocks(base);
  if (baseBlocks.every((block) => block.trim() === '')) {
    return { kind: 'refused', reason: 'no-base' };
  }

  const ourBlocks = splitMarkdownBlocks(ours);
  const theirBlocks = splitMarkdownBlocks(theirs);

  if (
    trimmedGridCells(baseBlocks, ourBlocks) > MAX_LCS_CELLS ||
    trimmedGridCells(baseBlocks, theirBlocks) > MAX_LCS_CELLS
  ) {
    return { kind: 'refused', reason: 'too-large' };
  }

  return mergeBlocks(baseBlocks, ourBlocks, theirBlocks);
}

function mergeBlocks(
  baseBlocks: string[],
  ourBlocks: string[],
  theirBlocks: string[],
): ReconcileOutcome {
  const ourOps = computeEditOps(baseBlocks, ourBlocks);
  const theirOps = computeEditOps(baseBlocks, theirBlocks);

  const merged: string[] = [];
  const mergedFromBase = new Map<number, string>();
  const conflicts: BlockConflict[] = [];
  let dedupSkipped = false;

  const belowParent = ({ text, parent }: EditedBlock) => {
    if (!parent) return text;
    const parentNow = mergedFromBase.get(parent.baseIndex);
    if (!parentNow || !isPoint(parentNow))
      return reindent(text, parent.childIndent, indentOf(parentNow ?? parent.text));
    const indentIn = parent.childIndent === indentBelow(parent.text) ? indentBelow : indentOf;
    return reindent(text, indentIn(parent.text), indentIn(parentNow));
  };
  const pushInserts = (ours: EditedBlock[] = [], theirs: EditedBlock[] = []) => {
    const inserts: EditedBlock[] = [];
    if (pushInsertGroupDeduped(inserts, ours, theirs)) dedupSkipped = true;
    for (const block of inserts) merged.push(belowParent(block));
  };

  for (let i = 0; i < baseBlocks.length; i++) {
    const baseBlock = baseBlocks[i];
    const ourOp = ourOps.get(i);
    const theirOp = theirOps.get(i);
    pushInserts(ourOp?.insertsBefore, theirOp?.insertsBefore);

    const place = (block: string) => {
      merged.push(block);
      mergedFromBase.set(i, block);
    };
    const ourAction = ourOp?.action ?? 'keep';
    const theirAction = theirOp?.action ?? 'keep';
    const indentBefore = indentOf(baseBlock);
    const [moved] = [ourOp?.block, theirOp?.block]
      .flatMap((block) => (block && indentOf(block.text) !== indentBefore ? [block] : []))
      .sort((a, b) => indentWidth(indentOf(a.text)) - indentWidth(indentOf(b.text)));
    const indent = moved ? indentOf(belowParent(moved)) : indentBefore;
    const canHoldFence = indentWidth(indent) - indentWidth(indentBefore) <= MAX_FENCE_INDENT;
    const indented = (block: string) => indent + withoutIndent(block);
    const placeEdited = ({ block, isSameBlock }: EditOp) => {
      if (!block) return;
      const { text } = block;
      if (!isSameBlock || (!canHoldFence && FENCE.test(withoutIndent(text))))
        place(belowParent(block));
      else if (baseBlock.includes('\n')) place(indented(text));
      else place(reindent(text, indentOf(text), indent));
    };

    if (ourAction === 'keep' && theirAction === 'keep') {
      place(indented(baseBlock));
    } else if (ourAction === 'keep') {
      if (theirOp) placeEdited(theirOp);
    } else if (theirAction === 'keep') {
      if (ourOp) placeEdited(ourOp);
    } else {
      const ourContent = ourOp?.block?.text;
      const theirContent = theirOp?.block?.text;

      if (ourContent?.trimStart() === theirContent?.trimStart()) {
        if (ourContent !== undefined) place(indented(ourContent));
      } else {
        conflicts.push({
          blockIndex: i,
          base: baseBlock,
          ours: ourContent ?? '',
          theirs: theirContent ?? '',
        });
        if (ourContent !== undefined) place(ourContent);
      }
    }
  }

  pushInserts(
    ourOps.get(baseBlocks.length)?.insertsBefore,
    theirOps.get(baseBlocks.length)?.insertsBefore,
  );

  const newContent = merged.length > 0 ? `${merged.join('\n\n')}\n` : '';

  if (conflicts.length > 0) {
    return dedupSkipped
      ? { kind: 'conflicts', newContent, conflicts, dedupSkipped: true }
      : { kind: 'conflicts', newContent, conflicts };
  }

  return {
    kind: 'merged',
    newContent,
    mergedBlocks: merged.length,
    ...(dedupSkipped ? { dedupSkipped: true as const } : {}),
  };
}

function pushInsertGroupDeduped(
  target: EditedBlock[],
  ourInserts: EditedBlock[],
  theirInserts: EditedBlock[],
): boolean {
  const ourTexts = ourInserts.map(({ text }) => text);
  const theirTexts = theirInserts.map(({ text }) => text);
  if (trimmedGridCells(ourTexts, theirTexts) > MAX_LCS_CELLS) {
    for (const block of ourInserts) target.push(block);
    for (const block of theirInserts) target.push(block);
    return true;
  }
  const spine = matchBlocks(ourTexts, theirTexts);
  let ourCursor = 0;
  let theirCursor = 0;
  for (const [ourMatch, theirMatch] of spine) {
    while (ourCursor < ourMatch) target.push(ourInserts[ourCursor++]);
    while (theirCursor < theirMatch) target.push(theirInserts[theirCursor++]);
    target.push(ourInserts[ourMatch]);
    ourCursor = ourMatch + 1;
    theirCursor = theirMatch + 1;
  }
  while (ourCursor < ourInserts.length) target.push(ourInserts[ourCursor++]);
  while (theirCursor < theirInserts.length) target.push(theirInserts[theirCursor++]);
  return false;
}

interface EditedBlock {
  text: string;
  parent?: { baseIndex: number; text: string; childIndent: string };
}

interface EditOp {
  action: 'keep' | 'modify' | 'delete';
  block?: EditedBlock;
  isSameBlock?: boolean;
  insertsBefore: EditedBlock[];
}

function computeEditOps(baseBlocks: string[], editedBlocks: string[]): Map<number, EditOp> {
  const ops = new Map<number, EditOp>();
  const lcs = matchBlocks(baseBlocks, editedBlocks);

  for (let i = 0; i <= baseBlocks.length; i++) {
    ops.set(i, { action: 'keep', insertsBefore: [] });
  }

  const editIndexOfBase = new Map<number, number>();
  const baseIndexOfEdit = new Map<number, number>();
  for (const [bi, ei] of lcs) {
    editIndexOfBase.set(bi, ei);
    baseIndexOfEdit.set(ei, bi);
  }

  const parents = parentPoints(editedBlocks);
  const editedBlock = (ei: number): EditedBlock => {
    const text = editedBlocks[ei];
    let child = ei;
    let parent = parents[ei];
    while (parent !== undefined) {
      const baseIndex = baseIndexOfEdit.get(parent);
      if (baseIndex !== undefined) {
        const childIndent = indentOf(editedBlocks[child]);
        return { text, parent: { baseIndex, text: editedBlocks[parent], childIndent } };
      }
      child = parent;
      parent = parents[parent];
    }
    return { text };
  };

  let prevBaseAnchor = -1;
  let prevEditAnchor = -1;
  let nextPair = 0;

  for (let bi = 0; bi < baseBlocks.length; bi++) {
    while (nextPair < lcs.length && lcs[nextPair][0] <= bi) nextPair++;
    const editIdx = editIndexOfBase.get(bi);
    if (editIdx !== undefined) {
      const inserts: EditedBlock[] = [];
      for (let ei = prevEditAnchor + 1; ei < editIdx; ei++) {
        if (!baseIndexOfEdit.has(ei)) {
          inserts.push(editedBlock(ei));
        }
      }
      const op = ops.get(bi);
      if (op) {
        op.insertsBefore = inserts;
        op.block = editedBlock(editIdx);
      }

      prevBaseAnchor = bi;
      prevEditAnchor = editIdx;
    } else {
      const nextBaseAnchor = nextPair < lcs.length ? lcs[nextPair][0] : baseBlocks.length;
      const nextEditAnchor = nextPair < lcs.length ? lcs[nextPair][1] : editedBlocks.length;

      let candidate = -1;
      for (let ei = prevEditAnchor + 1; ei < nextEditAnchor; ei++) {
        if (!baseIndexOfEdit.has(ei)) {
          candidate = ei;
          break;
        }
      }

      const op = ops.get(bi);
      if (candidate >= 0) {
        baseIndexOfEdit.set(candidate, bi);
        if (op) {
          op.action = 'modify';
          op.block = editedBlock(candidate);
          op.isSameBlock = nextBaseAnchor - prevBaseAnchor === nextEditAnchor - prevEditAnchor;
        }
      } else if (op) {
        op.action = 'delete';
      }
    }
  }

  const trailingInserts: EditedBlock[] = [];
  for (let ei = prevEditAnchor + 1; ei < editedBlocks.length; ei++) {
    if (!baseIndexOfEdit.has(ei)) {
      trailingInserts.push(editedBlock(ei));
    }
  }
  const trailingOp = ops.get(baseBlocks.length);
  if (trailingOp) trailingOp.insertsBefore = trailingInserts;

  return ops;
}

function commonEnds(a: string[], b: string[]): { prefix: number; suffix: number } {
  const shorter = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < shorter && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shorter - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix])
    suffix++;
  return { prefix, suffix };
}

function trimmedGridCells(a: string[], b: string[]): number {
  const { prefix, suffix } = commonEnds(a.map(withoutIndent), b.map(withoutIndent));
  return (a.length - prefix - suffix + 1) * (b.length - prefix - suffix + 1);
}

function matchBlocks(aBlocks: string[], bBlocks: string[]): [number, number][] {
  const a = aBlocks.map(withoutIndent);
  const b = bBlocks.map(withoutIndent);
  const { prefix, suffix } = commonEnds(a, b);
  const pairs: [number, number][] = [];
  for (let i = 0; i < prefix; i++) pairs.push([i, i]);
  const middle = longestCommonSubsequence(
    a.slice(prefix, a.length - suffix),
    b.slice(prefix, b.length - suffix),
  );
  for (const [ai, bi] of middle) pairs.push([ai + prefix, bi + prefix]);
  for (let i = suffix; i > 0; i--) pairs.push([a.length - i, b.length - i]);
  return pairs;
}

function longestCommonSubsequence(a: string[], b: string[]): [number, number][] {
  const m = a.length;
  const n = b.length;
  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);

  for (let i = 1; i <= m; i++) {
    const rowBase = i * stride;
    const prevRowBase = (i - 1) * stride;
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[rowBase + j] = dp[prevRowBase + (j - 1)] + 1;
      } else {
        const top = dp[prevRowBase + j];
        const left = dp[rowBase + (j - 1)];
        dp[rowBase + j] = top > left ? top : left;
      }
    }
  }

  const pairs: [number, number][] = [];
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      pairs.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (dp[(i - 1) * stride + j] >= dp[i * stride + (j - 1)]) {
      i--;
    } else {
      j--;
    }
  }

  return pairs.reverse();
}
