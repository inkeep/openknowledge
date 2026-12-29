import { isRepresentationAttribute } from '@inkeep/openknowledge-core/markdown/representation-attributes';
import type { Mark, Node as PMNode } from '@tiptap/pm/model';
import { diffArrays } from 'diff';
import { inlineText, linkAddress } from './link-address';

export interface SpanChange {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
  checkbox?: true;
}

export interface MarkChange extends SpanChange {
  markName: string;
  kind: 'add' | 'remove';
}

interface Block {
  node: PMNode;
  from: number;
  to: number;
  key: string;
  list?: string;
}

export const RENDERED_CHANGE_CEILING = 400;

const LIST_TYPES = new Set(['list', 'bulletList', 'orderedList', 'taskList']);

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

type Shape = { text: string } | { type: string; attrs: unknown; marks: unknown; content: Shape[] };

function comparisonAttrs(node: PMNode) {
  if (node.type.name === 'wikiLink') return { label: inlineText(node) };
  const attrs = Object.fromEntries(
    Object.entries(node.attrs).filter(([name]) => !isRepresentationAttribute(node.type.name, name)),
  );
  if (node.type.name === 'jsxComponent' && Array.isArray(attrs.attributes)) {
    attrs.attributes = attrs.attributes.map((attr: unknown) => {
      if (!attr || typeof attr !== 'object' || !('position' in attr)) return attr;
      const { position: _position, ...value } = attr;
      return value;
    });
  }
  return attrs;
}

function comparisonMark(mark: Mark) {
  return {
    type: mark.type.name,
    attrs: Object.fromEntries(
      Object.entries(mark.attrs).filter(([name]) => !isRepresentationAttribute(undefined, name)),
    ),
  };
}

function shape(node: PMNode): Shape {
  if (node.isText) return { text: node.text ?? '' };
  const content: Shape[] = [];
  node.forEach((child) => {
    const next = shape(child);
    const last = content.at(-1);
    if ('text' in next && last && 'text' in last) last.text += next.text;
    else content.push(next);
  });
  return {
    type: node.type.name,
    attrs: comparisonAttrs(node),
    marks: node.isInline && node.isLeaf ? [] : node.marks.map(comparisonMark),
    content,
  };
}

function collectBlocks(doc: PMNode): Block[] {
  const blocks: Block[] = [];
  doc.forEach((node, offset) => {
    if (LIST_TYPES.has(node.type.name) && node.childCount > 0) {
      const list = stable({
        parent: node.type.name,
        attrs: comparisonAttrs(node),
        marks: node.marks.map(comparisonMark),
      });
      node.forEach((item, itemOffset) => {
        const from = offset + 1 + itemOffset;
        blocks.push({
          node: item,
          from,
          to: from + item.nodeSize,
          list,
          key: list + stable(shape(item)),
        });
      });
    } else {
      blocks.push({ node, from: offset, to: offset + node.nodeSize, key: stable(shape(node)) });
    }
  });
  return blocks;
}

function markRuns(block: Block) {
  const runs: { from: number; to: number; marks: { name: string; key: string }[] }[] = [];
  block.node.descendants((node, offset) => {
    if (!node.isInline || !node.isLeaf) return;
    runs.push({
      from: offset + 1,
      to: offset + 1 + node.nodeSize,
      marks: [
        ...node.marks.map((mark) => ({
          name: mark.type.name,
          key: stable(comparisonMark(mark)),
        })),
        ...(node.type.name === 'wikiLink'
          ? [{ name: 'wikiLink', key: stable(linkAddress(node)) }]
          : []),
      ],
    });
    return false;
  });
  return runs;
}

function compareMarks(a: Block, b: Block): MarkChange[] {
  if (a.node.eq(b.node)) return [];
  const before = markRuns(a);
  const after = markRuns(b);
  const bounds = [...new Set([...before, ...after].flatMap((run) => [run.from, run.to]))].sort(
    (a, b) => a - b,
  );
  const changes: MarkChange[] = [];
  let ai = 0;
  let bi = 0;
  for (let i = 0; i < bounds.length - 1; i++) {
    const from = bounds[i];
    const to = bounds[i + 1];
    while (ai < before.length && before[ai].to <= from) ai++;
    while (bi < after.length && after[bi].to <= from) bi++;
    const am = before[ai]?.from <= from ? before[ai].marks : [];
    const bm = after[bi]?.from <= from ? after[bi].marks : [];
    for (const [kind, left, right] of [
      ['remove', am, bm],
      ['add', bm, am],
    ] as const) {
      for (const mark of left) {
        if (!right.some((other) => other.key === mark.key)) {
          changes.push({
            fromA: a.from + from,
            toA: a.from + to,
            fromB: b.from + from,
            toB: b.from + to,
            kind,
            markName: mark.name,
          });
        }
      }
    }
  }
  return changes;
}

const words = new Intl.Segmenter(undefined, { granularity: 'word' });

interface Piece {
  node: PMNode;
  size: number;
  text: string;
  word: boolean;
  look?: string;
}

function pieces(node: PMNode) {
  const result: Piece[] = [];
  node.forEach((child) => {
    const look = stable(child.marks.map(comparisonMark));
    if (child.text === undefined) {
      const text = inlineText(child);
      result.push({
        node: child,
        size: child.nodeSize,
        text,
        word: text !== '',
        look: text ? look + stable(linkAddress(child)) : undefined,
      });
      return;
    }
    const add = (text: string, word: boolean) =>
      result.push({ node: child, size: text.length, text, word, look });
    const marker = node.type.name === 'paragraph' && /^\[[ xX]\](?=[ \t]|$)/.test(child.text);
    if (marker) add(child.text.slice(0, 3), false);
    for (const part of words.segment(marker ? child.text.slice(3) : child.text)) {
      add(part.segment, part.isWordLike === true);
    }
  });
  return result;
}

function compareWords(a: PMNode, b: PMNode, fromA: number, fromB: number, namedRow: boolean) {
  const edits = diffArrays(pieces(a), pieces(b), {
    maxEditLength: 150,
    comparator: (left, right) =>
      left.text === right.text &&
      left.look === right.look &&
      (left.look !== undefined || left.node.eq(right.node)),
  });
  if (!edits) return null;
  const startA = fromA;
  const startB = fromB;
  const spans: (SpanChange & { words: number; gap: number })[] = [];
  let common = 0;
  let changed = 0;
  let gap = 0;
  let onlySpaceBefore = false;
  for (const edit of edits) {
    let width = 0;
    const words = edit.value.filter((part) => part.word).length;
    const opaque = edit.value.some((part) => part.look === undefined);
    for (const part of edit.value) width += part.size;
    const toA = edit.added ? fromA : fromA + width;
    const toB = edit.removed ? fromB : fromB + width;
    if (edit.added || edit.removed) {
      if (opaque) return null;
      changed += words;
      const last = spans.at(-1);
      if (last && (onlySpaceBefore || (last.toA === fromA && last.toB === fromB))) {
        last.toA = toA;
        last.toB = toB;
        last.words += words;
      } else spans.push({ fromA, toA, fromB, toB, words, gap });
    } else {
      common += words;
      gap = opaque ? Infinity : words;
    }
    onlySpaceBefore =
      !edit.added &&
      !edit.removed &&
      edit.value.every((part) => part.look !== undefined && !part.text.trim());
    fromA = toA;
    fromB = toB;
  }
  const changes: SpanChange[] = [];
  let size = 0;
  for (const { words, gap, ...span } of spans) {
    const last = changes.at(-1);
    const replaced = [last, span].some((c) => c && c.toA > c.fromA && c.toB > c.fromB);
    if (last && replaced && 2 * gap < Math.min(size, words)) {
      last.toA = span.toA;
      last.toB = span.toB;
      common -= gap;
      changed += 2 * gap;
      size += words;
    } else {
      changes.push(span);
      size = words;
    }
  }
  if (changes.length > 6 || (!namedRow && changed > 2 * common)) return null;
  for (const change of changes) {
    const text =
      a.textBetween(change.fromA - startA, change.toA - startA) +
      b.textBetween(change.fromB - startB, change.toB - startB);
    if (text.includes('\n') && !text.trim()) return null;
  }
  return changes;
}

function rowName(row: PMNode) {
  let name = '';
  row.firstChild?.descendants((node) => {
    name += inlineText(node);
  });
  return name.trim();
}

function alignRows(left: PMNode, right: PMNode) {
  const [before, after] = [left, right].map((table) => {
    const counts = new Map<string, number>();
    for (const name of table.children.map(rowName)) counts.set(name, (counts.get(name) ?? 0) + 1);
    return counts;
  });
  const singleField = [left, right].every(
    (table) => table.childCount === 2 && table.child(0).firstChild?.type.name === 'tableHeader',
  );
  function key(row: PMNode) {
    if (singleField && row.childCount === 1) return row.child(0).type.name;
    const name = rowName(row);
    if (name && before.get(name) === 1 && after.get(name) === 1) return `name:${name}`;
    return stable(shape(row));
  }
  return diffArrays(left.children.map(key), right.children.map(key), {
    maxEditLength: RENDERED_CHANGE_CEILING,
  });
}

function inlineChanges(a: Block, b: Block) {
  if (a.list !== b.list) return null;
  const changes: SpanChange[] = [];
  function visit(
    left: PMNode,
    right: PMNode,
    posA: number,
    posB: number,
    namedRow = false,
  ): boolean {
    if (left.eq(right)) return true;
    if (left.type !== right.type) return false;
    if (!left.sameMarkup(right)) {
      const attrs = comparisonAttrs(left);
      const other = comparisonAttrs(right);
      if (
        left.type.name === 'listItem' &&
        typeof attrs.checked === 'boolean' &&
        typeof other.checked === 'boolean' &&
        attrs.checked !== other.checked
      ) {
        changes.push({ fromA: posA, toA: posA + 1, fromB: posB, toB: posB + 1, checkbox: true });
        attrs.checked = other.checked;
      }
      if (
        stable(attrs) !== stable(other) ||
        stable(left.marks.map(comparisonMark)) !== stable(right.marks.map(comparisonMark))
      )
        return false;
    }
    if (
      left.type.name === 'paragraph' ||
      left.type.name === 'heading' ||
      (left.type.name === 'codeBlock' && left.attrs.meta === null)
    ) {
      const spans = compareWords(left, right, posA + 1, posB + 1, namedRow);
      if (!spans) return false;
      changes.push(...spans);
      return true;
    }
    let offsetA = posA + 1;
    let offsetB = posB + 1;
    if (left.type.name === 'table') {
      if (left.firstChild?.childCount !== right.firstChild?.childCount) return false;
      const alignment = alignRows(left, right);
      if (!alignment) return false;
      let i = 0;
      let j = 0;
      for (const op of alignment) {
        for (let n = 0; n < op.count; n++) {
          const l = op.added ? null : left.child(i++);
          const r = op.removed ? null : right.child(j++);
          const endA = offsetA + (l?.nodeSize ?? 0);
          const endB = offsetB + (r?.nodeSize ?? 0);
          const named = l !== null && l.childCount > 1 && /\p{L}/u.test(rowName(l));
          const start = changes.length;
          if (!l || !r || !visit(l, r, offsetA, offsetB, named)) {
            if (
              l &&
              r &&
              stable(l.children.map(comparisonAttrs)) !== stable(r.children.map(comparisonAttrs))
            )
              return false;
            changes.length = start;
            if (l) changes.push({ fromA: offsetA, toA: endA, fromB: offsetB, toB: offsetB });
            if (r) changes.push({ fromA: offsetA, toA: offsetA, fromB: offsetB, toB: endB });
          }
          offsetA = endA;
          offsetB = endB;
        }
      }
      return true;
    }
    if (
      left.childCount !== right.childCount ||
      ![
        'listItem',
        'list',
        'tableRow',
        'tableCell',
        'tableHeader',
        'blockquote',
        'commentBlock',
      ].includes(left.type.name)
    )
      return false;
    for (let i = 0; i < left.childCount; i++) {
      const l = left.child(i);
      const r = right.child(i);
      if (!visit(l, r, offsetA, offsetB, namedRow)) return false;
      offsetA += l.nodeSize;
      offsetB += r.nodeSize;
    }
    return true;
  }
  return visit(a.node, b.node, a.from, b.from) ? changes : null;
}

function wordCounts({ node }: Block) {
  const counts = new Map<string, number>();
  let total = 0;
  const text = node.textBetween(0, node.content.size, '\n', (leaf) => inlineText(leaf) || ' ');
  for (const part of words.segment(text)) {
    if (!part.isWordLike) continue;
    counts.set(part.segment, (counts.get(part.segment) ?? 0) + 1);
    total++;
  }
  return { counts, total };
}

function pairBlocks(before: readonly Block[], after: readonly Block[]) {
  const wordsBefore = before.map(wordCounts);
  const wordsAfter = after.map(wordCounts);
  function likeness(i: number, j: number) {
    if (before[i].list !== after[j].list || before[i].node.type !== after[j].node.type) return 0;
    const a = wordsBefore[i];
    const b = wordsAfter[j];
    let shared = 0;
    for (const [word, count] of a.counts) shared += Math.min(count, b.counts.get(word) ?? 0);
    return shared && (2 * shared) / (a.total + b.total);
  }
  const best = Array.from({ length: before.length + 1 }, () =>
    new Array<number>(after.length + 1).fill(0),
  );
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      best[i][j] = Math.max(best[i + 1][j + 1] + likeness(i, j), best[i + 1][j], best[i][j + 1]);
    }
  }
  const pairs: { a?: Block; b?: Block }[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (
      i < before.length &&
      j < after.length &&
      best[i][j] === best[i + 1][j + 1] + likeness(i, j)
    ) {
      pairs.push({ a: before[i++], b: after[j++] });
    } else if (i < before.length && best[i][j] === best[i + 1][j]) pairs.push({ a: before[i++] });
    else pairs.push({ b: after[j++] });
  }
  return pairs;
}

export function compareBlocks(beforeDoc: PMNode, afterDoc: PMNode) {
  const before = collectBlocks(beforeDoc);
  const after = collectBlocks(afterDoc);
  const tokens = new Map<string, number>();
  function token(block: Block): number {
    const existing = tokens.get(block.key);
    if (existing !== undefined) return existing;
    const id = tokens.size;
    tokens.set(block.key, id);
    return id;
  }
  const alignment = diffArrays(before.map(token), after.map(token), {
    maxEditLength: RENDERED_CHANGE_CEILING,
  });
  if (!alignment) return { ok: false, reason: 'ceiling' } as const;
  const markChanges: MarkChange[] = [];
  const gaps: SpanChange[] = [];
  let ai = 0;
  let bi = 0;
  let budget = RENDERED_CHANGE_CEILING;
  for (const operation of alignment) {
    if (operation.removed || operation.added) {
      const last = gaps.at(-1);
      const gap =
        last?.toA === ai && last.toB === bi ? last : { fromA: ai, fromB: bi, toA: ai, toB: bi };
      if (gap !== last) gaps.push(gap);
      if (operation.removed) ai += operation.count;
      else bi += operation.count;
      gap.toA = ai;
      gap.toB = bi;
      budget -= operation.count;
    } else {
      for (let i = 0; i < operation.count; i++) {
        markChanges.push(...compareMarks(before[ai++], after[bi++]));
        if (markChanges.length > budget) return { ok: false, reason: 'ceiling' } as const;
      }
    }
  }
  budget -= markChanges.length;
  if (budget < 0) return { ok: false, reason: 'ceiling' } as const;

  const changes: SpanChange[] = [];
  for (const { fromA, toA, fromB, toB } of gaps) {
    let anchor = after[fromB - 1]?.to ?? 0;
    for (const { a, b } of pairBlocks(before.slice(fromA, toA), after.slice(fromB, toB))) {
      const inline = a && b ? inlineChanges(a, b) : null;
      if (b && inline && inline.length <= budget + 2) {
        changes.push(...inline);
        budget += 2 - inline.length;
        anchor = b.to;
        continue;
      }
      if (a) {
        const $anchor = afterDoc.resolve(anchor);
        const endsList = $anchor.parent.type.name === 'list' && !$anchor.nodeAfter;
        const at = !a.list && endsList ? $anchor.after() : anchor;
        changes.push({ fromA: a.from, toA: a.to, fromB: at, toB: at });
      }
      if (b) changes.push({ fromA: 0, toA: 0, fromB: b.from, toB: b.to });
    }
  }
  return { ok: true, changes, markChanges } as const;
}
