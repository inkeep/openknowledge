import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import { trimTrailingSpacesAndTabs } from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import { Fragment, type Node as PMNode, type Schema } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { type ChangeObject, diffArrays } from 'diff';
import * as Y from 'yjs';
import { withPreservedCommentThreadMarks } from './comments/mark-bridge.ts';
import { mdManager } from './md-manager.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';
import {
  isOneLine,
  linesOf,
  placesAmong,
  staysInOrder,
  withoutWhatIsPutBack,
} from './typed-spelling.ts';

const CARRIABLE_BLOCKS: ReadonlySet<string> = new Set(['paragraph', 'heading']);
const DELIMITED_MARKS = new Set(['strong', 'emphasis', 'strike']);
const SPELLING_MARK = 'sourceLiteral';
const EMPTY_LINES = /(?<=^|[\n\v])(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g;
const MAX_EMPTIED_LINES = 64;
const MAX_MIDDLE_EDITS = 64;
const MAX_CHANGED_ROWS = 512;

type WhitespaceDropReason = 'budget-exceeded' | 'raw-rejected';

function recordWhitespaceDropReason(reason: WhitespaceDropReason): void {
  setActiveSpanAttributes({ 'derive.whitespace.drop_reason': reason });
}

interface TextDeltaOp {
  readonly insert?: unknown;
  readonly attributes?: Record<string, unknown>;
}

function holdsCarriableRun(text: Y.XmlText): boolean {
  const runs: TextDeltaOp[] = text.toDelta();
  if (
    runs.some(
      ({ insert, attributes }, index) =>
        attributes &&
        typeof insert === 'string' &&
        (/^\s|\s$/.test(insert) ||
          (((index > 0 && /^[\p{P}\p{S}]/u.test(insert)) ||
            (index + 1 < runs.length && /[\p{P}\p{S}]$/u.test(insert))) &&
            Object.keys(attributes).some((name) => DELIMITED_MARKS.has(name)))),
    )
  )
    return true;
  const last = runs.at(-1);
  return (
    last !== undefined &&
    last.attributes === undefined &&
    typeof last.insert === 'string' &&
    trimTrailingSpacesAndTabs(last.insert) !== last.insert
  );
}

const signOf = (node: string, sourceRaw: unknown): string =>
  node === 'hardBreak' && !sourceRaw ? '\v' : '\ufffc';

function holdsEmptyLines(paragraph: Y.XmlElement): boolean {
  const letters = paragraph
    .toArray()
    .map((part) =>
      part instanceof Y.XmlElement
        ? signOf(part.nodeName, part.getAttribute('sourceRaw'))
        : Y.Text.prototype.toString.call(part),
    )
    .join('');
  return letters.search(EMPTY_LINES) >= 0;
}

function fragmentHoldsCarriableRun(node: Y.XmlFragment | Y.XmlElement): boolean {
  for (const child of node.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (CARRIABLE_BLOCKS.has(child.nodeName)) {
      if (child.toArray().some((part) => part instanceof Y.XmlText && holdsCarriableRun(part)))
        return true;
      if (child.nodeName === 'paragraph' && holdsEmptyLines(child)) return true;
    } else if (fragmentHoldsCarriableRun(child)) {
      return true;
    }
  }
  return false;
}

function isEmptyParagraph(block: Y.XmlElement): boolean {
  return (
    block.nodeName === 'paragraph' &&
    block.toArray().every((child) => child instanceof Y.XmlText && child.length === 0)
  );
}

export function hasListBreak(node: Y.XmlFragment | Y.XmlElement): boolean {
  let above: string | undefined;
  for (const child of node.toArray()) {
    if (!(child instanceof Y.XmlElement) || isEmptyParagraph(child)) continue;
    if ((above === 'list' && child.nodeName === 'list') || hasListBreak(child)) return true;
    above = child.nodeName;
  }
  return false;
}

function childrenOf(node: PMNode): PMNode[] {
  const children: PMNode[] = [];
  node.content.forEach((child) => {
    children.push(child);
  });
  return children;
}

function isBlankText(node: PMNode): boolean {
  return (
    node.isText && node.marks.length === 0 && trimTrailingSpacesAndTabs(node.textContent) === ''
  );
}

const lettersIn = (block: PMNode): string =>
  block.children
    .map((node) => {
      const sign = signOf(node.type.name, node.attrs.sourceRaw);
      return node.text ?? sign.padEnd(node.nodeSize, '\ufffc');
    })
    .join('');

function linesIn(block: PMNode) {
  let start = 0;
  return lettersIn(block)
    .split(/[\n\v]/)
    .map((letters) => {
      const line = { start, words: letters.trim() };
      start += letters.length + 1;
      return line;
    });
}

function emptyLinesIn(block: PMNode) {
  const letters = block.type.name === 'paragraph' ? lettersIn(block) : '';
  const found = [...letters.matchAll(EMPTY_LINES)];
  if (found.length > MAX_EMPTIED_LINES) {
    recordWhitespaceDropReason('budget-exceeded');
    return [];
  }
  let taken = 0;
  return found.map(({ 0: lines, index }) => {
    const at = index - taken;
    taken += lines.length;
    return { from: index, to: index + lines.length, at };
  });
}

function withoutEmptyLines(block: PMNode): PMNode {
  const emptyLines = emptyLinesIn(block);
  if (emptyLines.length === 0) return block;
  const words = emptyLines.reduceRight(
    (content, { from, to }) => content.cut(0, from).append(content.cut(to)),
    block.content,
  );
  const written = block.copy(words);
  return serializeBlock(written) === serializeBlock(block) ? written : block;
}

function withEmptyLinesOf(own: PMNode, written: PMNode, derived: PMNode): PMNode {
  const before = linesIn(written);
  const now = linesIn(derived);
  const partners = pairsInOrder(now, before, (left, right) => left.words === right.words);
  const placeOf = (line: number): number => {
    const above = partners.get(before[line - 1]);
    const below = partners.get(before[line]);
    if (above) return now.indexOf(above) + 1;
    return below ? now.indexOf(below) : line;
  };
  const content = emptyLinesIn(own).reduceRight((rest, { from, to, at }) => {
    const place = placeOf(before.filter(({ start }) => start < at).length);
    const start = now[place]?.start ?? derived.content.size;
    const [above, below] = [rest.cut(0, start), rest.cut(start)];
    const lines = own.content.cut(from, to).content.map((line) => {
      const { marks } = below.firstChild ?? line;
      return line.mark((above.lastChild ?? line).marks.filter((mark) => mark.isInSet(marks)));
    });
    return above.append(Fragment.from(lines)).append(below);
  }, derived.content);
  return derived.copy(content);
}

function withoutCarriableRun(block: PMNode): PMNode {
  if (!CARRIABLE_BLOCKS.has(block.type.name)) return block;
  const last = block.lastChild;
  if (last === null || !last.isText || last.marks.length > 0) return block;
  const kept = trimTrailingSpacesAndTabs(last.textContent);
  if (kept === last.textContent) return block;
  const children = childrenOf(block).slice(0, -1);
  if (kept !== '') children.push(block.type.schema.text(kept));
  else if (children.every(isBlankText)) return block;
  return block.copy(Fragment.from(children));
}

function withoutCarriableRuns(node: PMNode, isInTable = false): PMNode {
  if (node.isTextblock) return withoutCarriableRun(isInTable ? node : withoutEmptyLines(node));
  if (node.isLeaf) return node;
  const children = childrenOf(node).map((child) =>
    withoutCarriableRuns(child, isInTable || node.type.name === 'table'),
  );
  return children.every((child, i) => child === node.child(i))
    ? node
    : node.copy(Fragment.from(children));
}

function isRawPreserving(node: PMNode): boolean {
  return typeof node.attrs.sourceRaw === 'string' && node.attrs.sourceRaw !== '';
}

function serializeBlock(node: PMNode): string {
  return mdManager.serialize({ type: 'doc', content: [node.toJSON()] });
}

function linesWritten(block: PMNode): string[] {
  const text = serializeBlock(block);
  const outer = /^[ \t]*/.exec(text)?.[0] ?? '';
  return text
    .split(/\r?\n/)
    .map((line) => (line.startsWith(outer) ? line.slice(outer.length) : line));
}

function areWrittenAlike(left: PMNode, right: PMNode): boolean {
  return linesWritten(left).join('\n') === linesWritten(right).join('\n');
}

function readAlike(left: PMNode, right: PMNode): boolean {
  const read = (block: PMNode) => linesWritten(block).map(trimTrailingSpacesAndTabs).join('\n');
  return read(left) === read(right);
}

function sameBytesOrDerived(candidate: PMNode, derived: PMNode): PMNode {
  if (readAlike(candidate, derived)) return candidate;
  recordWhitespaceDropReason('raw-rejected');
  return derived;
}

function adopt(own: PMNode, stripped: PMNode, derived: PMNode, insideRaw: boolean): PMNode {
  if (own === stripped) return own;
  if (isRawPreserving(derived)) {
    if (insideRaw) return own;
    return sameBytesOrDerived(own, derived);
  }
  if (derived.isTextblock || derived.isLeaf) return own;
  const children = childrenOf(own).map((child, i) =>
    adopt(child, stripped.child(i), derived.child(i), insideRaw),
  );
  return children.every((child, i) => child === own.child(i))
    ? own
    : derived.copy(Fragment.from(children));
}

function pairsAcross(part: ChangeObject<PMNode[]>, next: ChangeObject<PMNode[]> | undefined) {
  if (next === undefined || next.count !== part.count) return false;
  return (part.removed && next.added) || (part.added && next.removed);
}

function isEmptyLine(block: PMNode): boolean {
  return block.type.name === 'paragraph' && block.childCount === 0;
}

function sameItem(left: PMNode, right: PMNode): boolean {
  return left.attrs.checked === right.attrs.checked && left.content.eq(right.content);
}

function carryMiddle(
  own: PMNode[],
  stripped: PMNode[],
  derived: PMNode[],
  insideRaw: boolean,
): PMNode[] {
  if (own.length === 1 && derived.length === 1) {
    return [carry(own[0], stripped[0], derived[0], insideRaw)];
  }
  if (own.length === 0 || derived.length === 0) return derived;
  const parts = diffArrays(stripped, derived, {
    comparator: (left, right) =>
      left.type.name === 'listItem' && left.type === right.type
        ? sameItem(left, right)
        : left.eq(right),
    maxEditLength: MAX_MIDDLE_EDITS,
  });
  if (parts === undefined) {
    if (own.some((node, i) => node !== stripped[i])) recordWhitespaceDropReason('budget-exceeded');
    return derived;
  }
  const out: PMNode[] = [];
  let o = 0;
  let d = 0;
  for (let k = 0; k < parts.length; k += 1) {
    const part = parts[k];
    const matched = !part.added && !part.removed;
    if (matched || pairsAcross(part, parts[k + 1])) {
      for (let j = 0; j < part.count; j += 1, o += 1, d += 1) {
        out.push(carry(own[o], stripped[o], derived[d], insideRaw));
      }
      if (!matched) k += 1;
    } else if (part.removed) {
      o += part.count;
    } else {
      for (let j = 0; j < part.count; j += 1, d += 1) out.push(derived[d]);
    }
  }
  return out;
}

function carryChildren(own: PMNode, stripped: PMNode, derived: PMNode, insideRaw: boolean) {
  const ownKids = childrenOf(own);
  const strippedKids = childrenOf(stripped);
  const derivedKids = childrenOf(derived);
  const shared = Math.min(ownKids.length, derivedKids.length);
  let head = 0;
  while (head < shared && strippedKids[head].eq(derivedKids[head])) head += 1;
  let tail = 0;
  while (
    tail < shared - head &&
    strippedKids[strippedKids.length - 1 - tail].eq(derivedKids[derivedKids.length - 1 - tail])
  ) {
    tail += 1;
  }
  const out: PMNode[] = [];
  for (let i = 0; i < head; i += 1) {
    out.push(adopt(ownKids[i], strippedKids[i], derivedKids[i], insideRaw));
  }
  out.push(
    ...carryMiddle(
      ownKids.slice(head, ownKids.length - tail),
      strippedKids.slice(head, strippedKids.length - tail),
      derivedKids.slice(head, derivedKids.length - tail),
      insideRaw,
    ),
  );
  for (let i = tail; i > 0; i -= 1) {
    out.push(
      adopt(
        ownKids[ownKids.length - i],
        strippedKids[strippedKids.length - i],
        derivedKids[derivedKids.length - i],
        insideRaw,
      ),
    );
  }
  return out;
}

function withoutSigns(block: PMNode): Fragment {
  const isShown = (name: string) => !DELIMITED_MARKS.has(name) && name !== SPELLING_MARK;
  return Fragment.from(
    block.children.map((node) => node.mark(node.marks.filter(({ type }) => isShown(type.name)))),
  );
}

function withCarriableRunOf(own: PMNode, stripped: PMNode, derived: PMNode): PMNode {
  if (
    CARRIABLE_BLOCKS.has(own.type.name) &&
    stripped.sameMarkup(derived) &&
    stripped.textContent === derived.textContent &&
    withoutSigns(stripped).eq(withoutSigns(derived)) &&
    serializeBlock(own) === serializeBlock(derived)
  )
    return own;
  if (own === stripped) return derived;
  const isWrittenOut = emptyLinesIn(stripped).length > 0;
  const written = isWrittenOut ? own : withoutEmptyLines(own);
  const run = written.content.cut(stripped.content.size);
  const spaced = derived.copy(derived.content.append(run));
  const kept = written === own ? spaced : withEmptyLinesOf(own, written, spaced);
  return serializeBlock(kept) === serializeBlock(derived) ? kept : derived;
}

function carry(own: PMNode, stripped: PMNode, derived: PMNode, insideRaw: boolean): PMNode {
  if (stripped.eq(derived)) return adopt(own, stripped, derived, insideRaw);
  if (own.type !== derived.type || derived.isLeaf) return derived;
  if (derived.isTextblock) return withCarriableRunOf(own, stripped, derived);
  const outermostRaw = !insideRaw && isRawPreserving(derived);
  const children = carryChildren(own, stripped, derived, insideRaw || isRawPreserving(derived));
  if (
    children.length === derived.childCount &&
    children.every((child, i) => child === derived.child(i))
  ) {
    return derived;
  }
  const candidate = derived.copy(Fragment.from(children));
  if (!outermostRaw) return candidate;
  return sameBytesOrDerived(candidate, derived);
}

function mapBlocks(
  node: PMNode,
  isWanted: (block: PMNode) => boolean,
  change: (block: PMNode, insideRaw: boolean) => PMNode,
  insideRaw = false,
): PMNode {
  if (isWanted(node)) return change(node, insideRaw);
  if (node.isTextblock || node.isLeaf) return node;
  const raw = insideRaw || isRawPreserving(node);
  const children = childrenOf(node).map((child) => mapBlocks(child, isWanted, change, raw));
  if (children.every((child, i) => child === node.child(i))) return node;
  const candidate = node.copy(Fragment.from(children));
  return raw && !insideRaw && !areWrittenAlike(candidate, node) ? node : candidate;
}

function roleOf({ type, attrs }: PMNode): string {
  return JSON.stringify([type.name, attrs.checked, attrs.componentName, attrs.props]);
}

function blocksAroundLines(block: PMNode, around = ''): readonly string[] {
  if (isOneLine(block)) return [around];
  const within = around + roleOf(block);
  return childrenOf(block).flatMap((child) => blocksAroundLines(child, within));
}

function withBlanksPutBack(own: PMNode, stripped: PMNode, target: PMNode): PMNode {
  const lines = linesOf([own]);
  const bare = linesOf([stripped]);
  const there = linesOf([target]);
  const isHeld = (line: PMNode) => withoutCarriableRun(line) !== line;
  if (there.filter(isHeld).length >= lines.filter(isHeld).length) return target;
  const words = bare.map(withoutWhatIsPutBack);
  const places = placesAmong(there.map(withoutWhatIsPutBack), words);
  const around = blocksAroundLines(stripped);
  const aroundThere = blocksAroundLines(target);
  const putBack = new Map<PMNode, PMNode>();
  lines.forEach((line, at) => {
    const place = places[at];
    if (line === bare[at] || place === undefined || isHeld(there[place])) return;
    const isOnlyOne = words.indexOf(words[at]) === words.lastIndexOf(words[at]);
    if (isOnlyOne && around[at] === aroundThere[place] && staysInOrder(places, at))
      putBack.set(there[place], withCarriableRunOf(line, bare[at], there[place]));
  });
  return mapBlocks(target, isOneLine, (line, isBoxed) => (isBoxed && putBack.get(line)) || line);
}

function withPreservedWhitespaceAndListBreaks(
  xmlFragment: Y.XmlFragment,
  schema: Schema,
  derived: PMNode,
  body?: string,
  bodyBefore?: string,
): PMNode {
  const keepsBreaks = body !== undefined && hasListBreak(xmlFragment);
  const holdsRun = fragmentHoldsCarriableRun(xmlFragment);
  if (!holdsRun && !keepsBreaks) return derived;
  const current = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
  const stripped = withoutCarriableRuns(current);
  const lists = keepsBreaks ? withListBreaks(stripped, derived, body, bodyBefore) : derived;
  if (!holdsRun) return lists;
  const target = withBlanksPutBack(current, stripped, carry(current, stripped, lists, false));
  if (!target.eq(lists)) setActiveSpanAttributes({ 'derive.whitespace.carried': true });
  return target;
}

function mapTables(page: PMNode, change: (table: PMNode, insideRaw: boolean) => PMNode): PMNode {
  return mapBlocks(page, ({ type }) => type.name === 'table', change);
}

function tablesIn(page: PMNode): PMNode[] {
  const tables: PMNode[] = [];
  mapTables(page, (table) => {
    tables.push(table);
    return table;
  });
  return tables;
}

function isEmptyCell(cell: PMNode): boolean {
  return cell.childCount === 1 && childrenOf(cell.child(0)).every(isBlankText);
}

function hasCellBlocks(cell: PMNode): boolean {
  return cell.childCount > 1 || cell.firstChild?.type.name !== 'paragraph';
}

const savedCells = new WeakMap<PMNode, string>();

function cellAsSaved(cell: PMNode): string {
  const known = savedCells.get(cell);
  if (known !== undefined) return known;
  const { table, tableRow, tableCell } = cell.type.schema.nodes;
  const row = tableRow.create(null, tableCell.create(null, cell.content));
  const saved = JSON.stringify([serializeBlock(table.create(null, row)), resolvedIn([cell])]);
  savedCells.set(cell, saved);
  return saved;
}

function sameCell(left: PMNode, right: PMNode): boolean {
  return (
    left.content.eq(right.content) ||
    ((hasCellBlocks(left) || hasCellBlocks(right)) && cellAsSaved(left) === cellAsSaved(right))
  );
}

function sameWords(left: PMNode, right: PMNode): boolean {
  const [longer, shorter] = left.childCount < right.childCount ? [right, left] : [left, right];
  return longer.children.every(
    (cell, i) => shorter.maybeChild(i)?.content.eq(cell.content) ?? isEmptyCell(cell),
  );
}

function pairsInOrder<Item>(
  own: readonly Item[],
  derived: Item[],
  isSame: (left: Item, right: Item) => boolean,
  maxEditLength = MAX_MIDDLE_EDITS,
): Map<Item, Item> {
  const parts = diffArrays([...own], derived, { comparator: isSame, maxEditLength });
  const pairs = new Map<Item, Item>();
  let o = 0;
  let d = 0;
  for (const { added, removed, count } of parts ?? []) {
    if (!added && !removed) {
      for (let j = 0; j < count; j += 1) pairs.set(derived[d + j], own[o + j]);
    }
    if (!added) o += count;
    if (!removed) d += count;
  }
  return pairs;
}

function nodesOf(page: PMNode, name: string): PMNode[] {
  const nodes: PMNode[] = [];
  page.descendants((node) => {
    if (node.type.name === name) nodes.push(node);
    return !node.isTextblock;
  });
  return nodes;
}

interface Row {
  readonly whole: string;
  readonly line: string;
  readonly text: string;
  readonly blanksAbove: readonly string[];
}

function rowsOf(markdown: string): Row[] {
  const rows: Row[] = [];
  let blanksAbove: string[] = [];
  for (const whole of markdown.replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    const line = trimTrailingSpacesAndTabs(whole);
    if (/^[\s>]*$/.test(line)) {
      blanksAbove.push(line);
      continue;
    }
    const text = line.trim().replace(/^>[\s>]*/, (quote) => quote.replace(/\s/g, ''));
    rows.push({ whole, line, text, blanksAbove });
    blanksAbove = [];
  }
  return rows;
}

function isSpacedAs(left: readonly Row[], right: readonly Row[]): boolean {
  return left.every(
    ({ blanksAbove }, i) => i === 0 || blanksAbove.length === right[i]?.blanksAbove.length,
  );
}

function readsAsOneList(above: PMNode, below: PMNode): boolean {
  if (above.type !== below.type || above.attrs.ordered !== below.attrs.ordered) return false;
  return above.attrs.ordered
    ? (above.attrs.listMarkerDelimiter ?? '.') === (below.attrs.listMarkerDelimiter ?? '.')
    : (above.attrs.bulletMarker ?? '-') === (below.attrs.bulletMarker ?? '-');
}

function itemsBelow(node: PMNode): PMNode[] {
  const items: PMNode[] = [];
  node.descendants((child) => {
    const isItem = child.type.name === 'listItem';
    if (isItem) items.push(child);
    return !isItem && !child.isTextblock;
  });
  return items;
}

function itemsIn(
  node: PMNode,
  outer?: PMNode,
  found = new Map<PMNode, PMNode | undefined>(),
): Map<PMNode, PMNode | undefined> {
  for (const child of node.children) {
    const isItem = child.type.name === 'listItem';
    if (isItem) found.set(child, outer);
    if (!child.isTextblock) itemsIn(child, isItem ? child : outer, found);
  }
  return found;
}

function itemsOnPage(
  own: PMNode,
  derived: PMNode,
  saysTheSame: (left: PMNode, right: PMNode) => boolean,
): Map<PMNode, PMNode> {
  const outerBefore = itemsIn(own);
  const outerAfter = itemsIn(derived);
  const onPage = new Map<PMNode, PMNode>();
  const taken = new Set<PMNode>();
  const pair = (item: PMNode, other: PMNode) => {
    onPage.set(item, other);
    taken.add(other);
  };
  const [before, after] = [[...outerBefore.keys()], [...outerAfter.keys()]];
  const isSame = (left: PMNode, right: PMNode) =>
    left.attrs.checked === right.attrs.checked && saysTheSame(left, right);
  for (const comparator of [isSame, saysTheSame]) {
    const fromTheEnd = pairsInOrder(before.toReversed(), after.toReversed(), comparator);
    for (const [item, other] of pairsInOrder(before, after, comparator)) {
      const isCertain = fromTheEnd.get(item) === other;
      if (isCertain && !onPage.has(item) && !taken.has(other)) pair(item, other);
    }
  }
  for (const [item, other] of onPage) {
    const [outer, otherOuter] = [outerAfter.get(item), outerBefore.get(other)];
    if (outer && otherOuter && !onPage.has(outer) && !taken.has(otherOuter))
      pair(outer, otherOuter);
  }
  const pairByPlace = (rowBefore: readonly PMNode[], row: readonly PMNode[]): void => {
    let unpaired: PMNode[] = [];
    let from = 0;
    const pairUntil = (to: number) => {
      const free = rowBefore.slice(from, to).filter((other) => !taken.has(other));
      if (free.length === unpaired.length)
        for (const [i, item] of unpaired.entries()) pair(item, free[i]);
      unpaired = [];
      from = to + 1;
    };
    for (const item of row) {
      const other = onPage.get(item);
      const at = other ? rowBefore.indexOf(other, from) : -1;
      if (!other) unpaired.push(item);
      else if (at >= 0) pairUntil(at);
    }
    pairUntil(rowBefore.length);
    for (const item of row) {
      const other = onPage.get(item);
      if (other) pairByPlace(itemsBelow(other), itemsBelow(item));
    }
  };
  pairByPlace(itemsBelow(own), itemsBelow(derived));
  return onPage;
}

function evenlySpaced(node: PMNode): PMNode {
  if (node.isLeaf || node.isTextblock) return node;
  const attrs = {
    ...node.attrs,
    ...('spread' in node.attrs && { spread: true }),
    ...('sourceDirty' in node.attrs && { sourceDirty: true }),
  };
  const children = node.children.filter((child) => !isEmptyLine(child)).map(evenlySpaced);
  return node.type.create(attrs, children, node.marks);
}

const RESOLVED_ATTRS = ['props', 'src', 'resolved', 'resolvedSrc', 'href', 'title'];

function resolvedIn(nodes: readonly PMNode[]): string {
  let last = '';
  let found = '';
  const visit = (node: PMNode) => {
    if (isEmptyLine(node)) return;
    const values = [node, ...node.marks].flatMap(({ attrs }) =>
      RESOLVED_ATTRS.flatMap((name) => attrs[name] ?? []),
    );
    if (node.isText && values.length === 0 && node.textContent.trim() === '') return;
    const resolved = JSON.stringify(values);
    if (resolved !== last) found += resolved;
    last = resolved;
    if (node.isText && values.length > 0) found += node.textContent.replace(/\s+/g, '');
    node.children.forEach(visit);
  };
  nodes.forEach(visit);
  return found;
}

function withoutLastEmptyLines(node: PMNode): PMNode {
  const { lastChild, childCount, content } = node;
  if (!lastChild || !['list', 'listItem'].includes(node.type.name)) return node;
  if (childCount > 1 && isEmptyLine(lastChild))
    return withoutLastEmptyLines(node.cut(0, content.size - lastChild.nodeSize));
  const last = withoutLastEmptyLines(lastChild);
  return last === lastChild ? node : node.copy(content.replaceChild(childCount - 1, last));
}

function endingAbove(below: PMNode | null, blocks: readonly PMNode[]): readonly PMNode[] {
  if (!below || !isEmptyLine(below)) return blocks;
  return [...blocks.slice(0, -1), ...blocks.slice(-1).map(withoutLastEmptyLines)];
}

const GAP_SIGN = '\uE000';

interface ListBreak {
  readonly above: PMNode;
  readonly emptyLines: readonly PMNode[];
  readonly below: PMNode;
  readonly pos: number;
}

interface Gap {
  readonly listBreak: ListBreak;
  readonly mayStandAbove: readonly PMNode[];
}

function itemsToSign(items: readonly PMNode[], gaps: readonly Gap[]): Set<PMNode> {
  const places = gaps.flatMap(({ mayStandAbove }) =>
    mayStandAbove.map((item) => items.indexOf(item)),
  );
  const ends = places.flatMap((at) => [at - 1, at, at + 1]);
  return new Set(
    [1, ...ends, items.length - 1].filter((at) => at > 0).flatMap((at) => items[at] ?? []),
  );
}

function withListBreaks(
  own: PMNode,
  derived: PMNode,
  body: string,
  bodyBefore: string | undefined,
): PMNode {
  const { schema } = derived.type;
  const listOf = new Map<PMNode | undefined, PMNode>();
  const breakAbove = new Map<PMNode, ListBreak>();
  const breakBelow = new Map<PMNode, ListBreak>();
  const partedBlocks = new Set<number>();
  own.descendants((below, pos, parent, i) => {
    if (!parent || below.type.name !== 'list') return !below.isTextblock;
    for (const item of below.children) listOf.set(item, below);
    let j = i - 1;
    while (j >= 0 && isEmptyLine(parent.child(j))) j--;
    const above = parent.maybeChild(j);
    if (above && readsAsOneList(above, below)) {
      const listBreak = { above, emptyLines: parent.children.slice(j + 1, i), below, pos };
      breakAbove.set(below, listBreak);
      breakBelow.set(above, listBreak);
      for (const at of parent === own ? [j, i] : [own.resolve(pos).index(0)]) partedBlocks.add(at);
    }
    return true;
  });
  if (breakAbove.size === 0) return derived;

  const print = (blocks: readonly PMNode[]) =>
    mdManager.serialize(derived.type.create(null, blocks).toJSON(), { skipFreshnessDerive: true });
  const textEvenlySpaced = (blocks: readonly PMNode[]) =>
    print(blocks.filter((block) => !isEmptyLine(block)).map(evenlySpaced)).replace(/\r\n?/g, '\n');
  const texts = new Map<PMNode, string>();
  const textOf = (item: PMNode): string => {
    const text = texts.get(item) ?? textEvenlySpaced(item.children);
    texts.set(item, text);
    return text;
  };
  const saysTheSame = (left: PMNode, right: PMNode) =>
    left.content.eq(right.content) ||
    (textOf(left) === textOf(right) && resolvedIn(left.children) === resolvedIn(right.children));
  const onPage = itemsOnPage(own, derived, saysTheSame);
  const isSpreadOtherwise = (node: PMNode) =>
    onPage.has(node) &&
    onPage.get(node)?.attrs.spread !== node.attrs.spread &&
    !isEmptyLine(node.child(0));

  const outerOnPage = itemsIn(own);
  function listAround(item: PMNode | undefined, lists: ReadonlySet<PMNode>): PMNode | undefined {
    const list = listOf.get(item);
    if (!item || (list && lists.has(list))) return list;
    return listAround(outerOnPage.get(item), lists);
  }

  function gapsIn({ children: items }: PMNode): Gap[] {
    const gaps: Gap[] = [];
    const lists = new Set(
      items
        .flatMap((item) => listOf.get(onPage.get(item)) ?? [])
        .filter((list) => breakAbove.has(list) || breakBelow.has(list)),
    );
    let upper: PMNode | undefined;
    let next = 1;
    for (const [i, item] of items.entries()) {
      const lower = listAround(onPage.get(item), lists);
      if (!lower) continue;
      const listBreak = lower === upper ? undefined : breakAbove.get(lower);
      if (listBreak) gaps.push({ listBreak, mayStandAbove: items.slice(next, i + 1).toReversed() });
      upper = lower;
      next = i + 1;
    }
    const listBreak = upper && breakBelow.get(upper);
    if (listBreak) gaps.push({ listBreak, mayStandAbove: items.slice(next) });
    return gaps.filter(({ mayStandAbove }) => mayStandAbove.length > 0);
  }

  function withChildren(node: PMNode, children: readonly PMNode[]): PMNode {
    const isSame = children.length === node.childCount;
    if (isSame && children.every((child, i) => child === node.child(i))) return node;
    const attrs = 'sourceDirty' in node.attrs ? { ...node.attrs, sourceDirty: true } : node.attrs;
    return node.type.create(attrs, children, node.marks);
  }

  let gapSign = GAP_SIGN;
  while (body.includes(gapSign)) gapSign += GAP_SIGN;
  const sign = schema.nodes.paragraph.create(null, schema.text(gapSign));

  function withSigns(node: PMNode, gaps: Gap[], signed: PMNode[]): PMNode[] {
    if (node.isLeaf || node.isTextblock) return [node];
    const found = node.type.name === 'list' ? gapsIn(node) : [];
    gaps.push(...found);
    const toSign = new Set(isSpreadOtherwise(node) ? node.children.slice(1) : []);
    if (found.length > 0) for (const item of itemsToSign(node.children, found)) toSign.add(item);
    const parts: PMNode[][] = [[]];
    for (const child of node.children) {
      if (toSign.has(child)) {
        signed.push(child);
        parts.push([]);
      }
      parts[parts.length - 1].push(...withSigns(child, gaps, signed));
    }
    const isParted = found.length > 0;
    let { start } = node.attrs;
    const shown = parts.flatMap((part, i) => {
      const list = isParted ? [node.type.create({ ...node.attrs, start }, part)] : part;
      if (node.attrs.ordered) start += part.length;
      return i > 0 ? [sign, ...list] : list;
    });
    return isParted ? shown : [withChildren(node, shown)];
  }

  function withBreaks(
    node: PMNode,
    breaks: ReadonlyMap<PMNode, ListBreak>,
    blanksAbove: ReadonlyMap<PMNode, readonly string[]>,
  ): readonly PMNode[] {
    if (node.isLeaf || node.isTextblock) return [node];
    const isSetOff = (child: PMNode) => (blanksAbove.get(child)?.length ?? 0) > 0;
    const children = node.children.flatMap((child, i) =>
      endingAbove(node.maybeChild(i + 1), withBreaks(child, breaks, blanksAbove)),
    );
    const joined = withChildren(node, children);
    const mine = onPage.get(node);
    if (mine) {
      const spread = isSpreadOtherwise(node)
        ? node.children.slice(1).every(isSetOff)
        : node.attrs.spread;
      const hasSameLists = nodesOf(mine, 'list').length === nodesOf(joined, 'list').length;
      const { content } = hasSameLists && saysTheSame(mine, node) ? mine : joined;
      return [node.type.create({ ...node.attrs, spread }, content)];
    }
    if (!node.children.some((item) => breaks.has(item))) return [joined];
    const parts: PMNode[] = [];
    let { start } = node.attrs;
    let from = 0;
    const addPart = (to: number, shown: PMNode) => {
      const rows = node.children.slice(from + 1, to).filter((item) => blanksAbove.has(item));
      const setOff = rows.filter(isSetOff).length;
      const isEven = rows.length > 0 && (setOff === 0 || setOff === rows.length);
      const spread = isEven ? setOff > 0 : shown.attrs.spread;
      parts.push(node.type.create({ ...node.attrs, start, spread }, children.slice(from, to)));
      if (node.attrs.ordered) start += to - from;
      from = to;
    };
    let last = node;
    for (const [i, item] of node.children.entries()) {
      const listBreak = breaks.get(item);
      if (!listBreak) continue;
      const { above, emptyLines, below } = listBreak;
      addPart(i, above);
      parts.push(...emptyLines);
      const countedOn = below.attrs.start === above.attrs.start + above.childCount;
      if (!countedOn && item.attrs.sourceOrdinal === below.attrs.start) start = below.attrs.start;
      last = below;
    }
    addPart(node.childCount, last);
    return parts;
  }

  function blanksPrintedAt({ emptyLines, pos }: ListBreak): number {
    const { list, listItem, paragraph } = schema.nodes;
    const line = (word: string) => paragraph.create(null, schema.text(word));
    const alone = (word: string) => list.create(null, [listItem.create(null, [line(word)])]);
    const $gap = own.resolve(pos);
    let blocks = [alone('above'), ...emptyLines, alone('below')];
    for (let depth = $gap.depth; depth > 0; depth--) {
      const { type, attrs } = $gap.node(depth);
      const shown = 'sourceDirty' in attrs ? { ...attrs, sourceDirty: true } : attrs;
      blocks = [type.create(shown, type === listItem ? [line('outer'), ...blocks] : blocks)];
    }
    const below = rowsOf(print(blocks)).find(({ text }) => text.endsWith('below'));
    return below?.blanksAbove.length ?? 0;
  }

  const writtenBefore = bodyBefore === undefined ? [] : rowsOf(bodyBefore);
  const rowCounts = new Map<PMNode, number>();
  const rowCount = (block: PMNode): number => {
    const count = rowCounts.get(block) ?? rowsOf(print([block])).length;
    rowCounts.set(block, count);
    return count;
  };

  function partOf(
    rows: readonly Row[],
    part: readonly Row[],
    by: 'line' | 'text',
    above: readonly PMNode[],
  ): readonly Row[] | undefined {
    const places = placesOf(
      rows.map((row) => row[by]),
      part.map((row) => row[by]),
    );
    const rowsAbove =
      places.length > 1 ? above.reduce((sum, block) => sum + rowCount(block), 0) : 0;
    const [place] = places.toSorted((a, b) => Math.abs(a - rowsAbove) - Math.abs(b - rowsAbove));
    return place === undefined ? undefined : rows.slice(place, place + part.length);
  }

  function blanksWrittenBeforeAt({ above, below }: ListBreak, before: readonly Row[]): number {
    const last = { ...above.attrs, start: above.attrs.start + above.childCount - 1 };
    const rowAbove = rowsOf(print([above.type.create(last, above.lastChild)])).at(-1);
    const [rowBelow] = rowsOf(print([below.type.create(below.attrs, below.firstChild)]));
    const blanks = before
      .filter(({ text }, i) => text === rowBelow?.text && before[i - 1]?.text === rowAbove?.text)
      .map(({ blanksAbove }) => blanksAbove.length);
    return Math.max(...(blanks.length > 0 ? blanks : [Number.POSITIVE_INFINITY]));
  }

  const written = rowsOf(body);
  const blockOf = new Map(
    own.children.flatMap((block, i) => [...itemsIn(block).keys()].map((item) => [item, i])),
  );

  function isSamePart(rowsShown: readonly Row[], shown: readonly PMNode[], block: PMNode) {
    const lines = (rows: readonly Row[]) =>
      rows
        .flatMap(({ blanksAbove, whole }) => [...new Set(blanksAbove.filter(Boolean)), whole])
        .join('\n');
    const letters = (blocks: readonly PMNode[]) =>
      blocks.map(({ textContent }) => textContent.replace(/\s+/g, '')).join('');
    const codeIn = (blocks: readonly PMNode[]) =>
      blocks.flatMap((node) => nodesOf(node, 'codeBlock').map(({ textContent }) => textContent));
    const hasSameLines =
      lines(rowsShown) === lines(rowsOf(print([block]))) &&
      letters(shown) === letters([block]) &&
      JSON.stringify(codeIn(shown)) === JSON.stringify(codeIn([block]));
    return (
      (hasSameLines || textEvenlySpaced(shown) === textEvenlySpaced([block])) &&
      resolvedIn(shown) === resolvedIn([block])
    );
  }

  function parted(block: PMNode, at: number): readonly PMNode[] {
    const below = derived.maybeChild(at + 1);
    const blocksAbove = derived.children.slice(0, at);
    const places = new Set(
      [...itemsIn(block).keys()].flatMap((item) => blockOf.get(onPage.get(item) ?? item) ?? []),
    );
    if (![...places].some((place) => partedBlocks.has(place))) return [block];

    const first = Math.min(...places);
    const shown = own.children.slice(first, Math.max(...places) + 1);
    const rowsShown = rowsOf(print(shown));
    const before = partOf(writtenBefore, rowsShown, 'line', own.children.slice(0, first));
    const now = partOf(written, rowsShown, 'line', blocksAbove);
    const isUntouched = now?.every(({ blanksAbove: { length } }, i) => {
      if (i === 0 || length === rowsShown[i].blanksAbove.length) return true;
      return length > 0 && length === before?.[i].blanksAbove.length;
    });
    if (isUntouched && isSamePart(rowsShown, shown, block)) return endingAbove(below, shown);

    const gaps: Gap[] = [];
    const signed: PMNode[] = [];
    const withSign = withSigns(block, gaps, signed);
    if (gaps.length === 0) return [block];
    const rowsRead: Row[] = [];
    const signedRows: number[] = [];
    for (const row of rowsOf(print(withSign))) {
      if (row.text.endsWith(gapSign)) signedRows.push(rowsRead.length);
      else rowsRead.push(row);
    }
    const rows = partOf(written, rowsRead, 'text', blocksAbove);
    if (!rows) return [block];
    const blanksAbove = new Map(
      signed.map((item, i) => [item, rows[signedRows[i]]?.blanksAbove ?? []]),
    );
    const blanks = (item: PMNode) => blanksAbove.get(item)?.length ?? 0;
    const breaks = new Map<PMNode, ListBreak>();
    for (const { listBreak, mayStandAbove } of gaps) {
      const item = mayStandAbove.reduce((most, other) =>
        blanks(other) > blanks(most) ? other : most,
      );
      const isWritten =
        blanks(item) > 1 ||
        blanks(item) >= blanksPrintedAt(listBreak) ||
        (blanks(item) > 0 &&
          blanks(item) >= blanksWrittenBeforeAt(listBreak, before ?? writtenBefore));
      if (isWritten) breaks.set(item, listBreak);
    }
    if (breaks.size === 0) return [block];
    const blocks = endingAbove(below, withBreaks(block, breaks, blanksAbove));
    const isInQuote = [...blanksAbove.values()].flat().some((line) => line !== '');
    return isInQuote && !isSpacedAs(rows, rowsOf(print(blocks))) ? [block] : blocks;
  }

  return withChildren(derived, derived.children.flatMap(parted));
}

function ownPartnersFor(
  own: readonly PMNode[],
  derived: readonly PMNode[],
  isSame: (left: PMNode, right: PMNode) => boolean,
  [isPairedNow, ...later]: ((node: PMNode) => boolean)[],
): (PMNode | undefined)[] {
  if (isPairedNow === undefined) {
    return derived.map(() => (own.length === 1 && derived.length === 1 ? own[0] : undefined));
  }
  const pairs = pairsInOrder(own, derived.filter(isPairedNow), isSame);
  const partners: (PMNode | undefined)[] = [];
  let o = 0;
  for (const [d, node] of derived.entries()) {
    const partner = pairs.get(node);
    if (partner === undefined) continue;
    const at = own.indexOf(partner, o);
    const between = derived.slice(partners.length, d);
    partners.push(...ownPartnersFor(own.slice(o, at), between, isSame, later), partner);
    o = at + 1;
  }
  const rest = derived.slice(partners.length);
  return [...partners, ...ownPartnersFor(own.slice(o), rest, isSame, later)];
}

function withEmptyLastCellsOf(own: PMNode, derived: PMNode): PMNode {
  const width = derived.child(0).childCount;
  const isFull = (row: PMNode) => row.childCount === width;
  const ownRows = ownPartnersFor(own.children, derived.children, sameWords, [isFull, () => true]);
  const rows = derived.children.map((row, i) => {
    const left = ownRows[i]?.children.slice(row.childCount, width) ?? [];
    return left.every(isEmptyCell)
      ? row.copy(row.content.append(Fragment.from(left.map((cell) => withWidth(cell, null)))))
      : row;
  });
  return derived.copy(Fragment.from(rows));
}

function hasSameWords(left: PMNode, right: PMNode): boolean {
  return (
    left.childCount === right.childCount &&
    left.children.every((row, i) => sameWords(row, right.child(i)))
  );
}

function hasAllCells(table: PMNode): boolean {
  return table.children.every((row) => row.childCount === table.child(0).childCount);
}

function ownTablesFor(own: PMNode[], derived: PMNode[]): (PMNode | undefined)[] {
  const moved = own.length - derived.length;
  const isSameAt = (table: PMNode, at: number) =>
    own[at] !== undefined && hasSameWords(own[at], table);
  const start = derived.findIndex((table, i) => !isSameAt(table, i));
  if (start === -1) return own;
  const end =
    derived.findLastIndex(
      (table, i) => i < start || i + moved < start || !isSameAt(table, i + moved),
    ) + 1;
  const changed = ownPartnersFor(
    own.slice(start, end + moved),
    derived.slice(start, end),
    hasSameWords,
    [hasAllCells, () => true],
  );
  return [...own.slice(0, start), ...changed, ...own.slice(end + moved)];
}

function withWidth(cell: PMNode, colwidth: number[] | null): PMNode {
  return cell.attrs.colwidth === colwidth
    ? cell
    : cell.type.create({ ...cell.attrs, colwidth }, cell.content, cell.marks);
}

function withColumnWidthsOf(own: PMNode, table: PMNode): PMNode {
  if (
    own.childCount !== table.childCount ||
    own.children.some((row, i) => row.childCount !== table.child(i).childCount) ||
    !own.children.some((row) => row.children.some((cell) => cell.attrs.colwidth !== null))
  ) {
    return table;
  }
  const rows = table.children.map((row, i) => {
    const cells = row.children.map((cell, j) =>
      withWidth(cell, own.child(i).child(j).attrs.colwidth),
    );
    return row.copy(Fragment.from(cells));
  });
  const resized = table.copy(Fragment.from(rows));
  if (own.eq(resized)) return own;
  return serializeBlock(own) === serializeBlock(table) ? resized : table;
}

function withPreservedTableState(
  xmlFragment: Y.XmlFragment,
  schema: Schema,
  derived: PMNode,
): PMNode {
  const tables = tablesIn(derived);
  if (tables.length === 0) return derived;
  const widths = xmlFragment.createTreeWalker(
    (node) => node instanceof Y.XmlElement && node.hasAttribute('colwidth'),
  );
  if (tables.every(hasAllCells) && widths.next().done) return derived;
  const own = tablesIn(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema));
  const ownTables = ownTablesFor(own, tables);
  const atSamePlace = own.length === tables.length ? own : [];
  let index = -1;
  return mapTables(derived, (table, insideRaw) => {
    index += 1;
    const partner = ownTables[index];
    const isWhole = !partner || insideRaw || hasAllCells(table);
    const target = isWhole ? table : withEmptyLastCellsOf(partner, table);
    return withColumnWidthsOf(partner ?? atSamePlace[index] ?? table, target);
  });
}

type Comparison = (own: PMNode, derived: PMNode) => boolean;

function pairsFromTheStart(
  own: readonly PMNode[],
  derived: readonly PMNode[],
  isSame: Comparison,
): Map<PMNode, PMNode> {
  const shorter = Math.min(own.length, derived.length);
  let start = 0;
  while (start < shorter && isSame(own[start], derived[start])) start += 1;
  let end = 0;
  const last = (nodes: readonly PMNode[]) => nodes[nodes.length - 1 - end];
  while (end < shorter - start && isSame(last(own), last(derived))) end += 1;
  const [ownMiddle, middle] = [own, derived].map((nodes) => nodes.slice(start, nodes.length - end));
  const pairs = pairsInOrder(ownMiddle, middle, isSame, MAX_CHANGED_ROWS);
  for (let i = 0; i < start; i += 1) pairs.set(derived[i], own[i]);
  for (let i = 1; i <= end; i += 1) pairs.set(derived[derived.length - i], own[own.length - i]);
  return pairs;
}

function counterpartsOf(
  own: readonly PMNode[],
  derived: readonly PMNode[],
  [isSame, ...looser]: readonly Comparison[],
): (PMNode | undefined)[] {
  if (!isSame) return derived.map((_, i) => (own.length === derived.length ? own[i] : undefined));
  const pairs = pairsFromTheStart(own, derived, isSame);
  const fromTheEnd = pairsFromTheStart(own.toReversed(), derived.toReversed(), isSame);
  const nodesFromTheEnd = new Map([...fromTheEnd].map(([node, pair]) => [pair, node]));
  const counterparts: (PMNode | undefined)[] = [];
  let next = 0;
  const closeGap = (ownEnd: number, end: number) => {
    const gap = derived.slice(counterparts.length, end);
    counterparts.push(...counterpartsOf(own.slice(next, ownEnd), gap, looser));
  };
  for (const [i, node] of derived.entries()) {
    const pair = pairs.get(node);
    if (!pair || (fromTheEnd.get(node) ?? pair) !== pair) continue;
    if ((nodesFromTheEnd.get(pair) ?? node) !== node) continue;
    const at = own.indexOf(pair, next);
    closeGap(at, i);
    counterparts.push(pair);
    next = at + 1;
  }
  closeGap(own.length, derived.length);
  return counterparts;
}

function saysTheSame(own: PMNode | null, derived: PMNode | null): boolean {
  if (own && derived) return sameCell(own, derived);
  return [own, derived].every((cell) => !cell || isEmptyCell(cell));
}

function isSameRow(own: PMNode, derived: PMNode): boolean {
  const { children } = own.childCount < derived.childCount ? derived : own;
  return children.every((_, i) => saysTheSame(own.maybeChild(i), derived.maybeChild(i)));
}

function isSameTable(own: PMNode, derived: PMNode): boolean {
  return (
    own.childCount === derived.childCount &&
    own.children.every((row, i) => isSameRow(row, derived.child(i)))
  );
}

function hasSameHeadings(own: PMNode, derived: PMNode): boolean {
  return isSameRow(own.child(0), derived.child(0));
}

function hasMergedCells(table: PMNode): boolean {
  return table.children.some((row) =>
    row.children.some(({ attrs }) => attrs.colspan > 1 || attrs.rowspan > 1),
  );
}

function holdsTasks(node: PMNode): boolean {
  return node.children.some(
    (child) => typeof child.attrs.checked === 'boolean' || holdsTasks(child),
  );
}

function withCellBlocksOf(own: PMNode, table: PMNode): PMNode {
  const [ownHeader, ...ownRows] = own.children;
  const [header, ...rows] = table.children;
  const ownColumns = counterpartsOf(ownHeader.children, header.children, [sameCell]).map(
    (heading) => (heading ? ownHeader.children.indexOf(heading) : -1),
  );
  const name = ownColumns.findIndex((ownColumn) => ownColumn >= 0);
  const isSameBesideNewColumns: Comparison = (before, row) =>
    ownColumns.every(
      (ownColumn, i) =>
        ownColumn < 0 || saysTheSame(before.maybeChild(ownColumn), row.maybeChild(i)),
    );
  const hasSameName: Comparison = (before, row) => {
    const [own, derived] = [before.maybeChild(ownColumns[name]), row.maybeChild(name)];
    return own !== null && derived !== null && !isEmptyCell(own) && sameCell(own, derived);
  };
  const keepsColumns =
    ownHeader.childCount === header.childCount && ownColumns.every((own, i) => own === i);
  const looser = keepsColumns ? [hasSameName] : [isSameBesideNewColumns, hasSameName];
  const counterparts = [ownHeader, ...counterpartsOf(ownRows, rows, [isSameRow, ...looser])];
  return table.copy(
    Fragment.from(
      table.children.map((row, i) => {
        const before = counterparts[i];
        if (!before?.children.some(hasCellBlocks)) return row;
        const isUntouched = isSameRow(before, row);
        return row.copy(
          Fragment.from(
            row.children.map((cell, column) => {
              const own = before.maybeChild(isUntouched ? column : ownColumns[column]);
              const isOwn = own && hasCellBlocks(own) && !holdsTasks(own) && sameCell(own, cell);
              return isOwn ? cell.copy(own.content) : cell;
            }),
          ),
        );
      }),
    ),
  );
}

function withPreservedCellBlocks(
  xmlFragment: Y.XmlFragment,
  schema: Schema,
  derived: PMNode,
): PMNode {
  const cellsWithBlocks = xmlFragment.createTreeWalker((node) => {
    if (!(node instanceof Y.XmlElement)) return false;
    if (node.nodeName !== 'tableCell' && node.nodeName !== 'tableHeader') return false;
    const first = node.firstChild;
    return node.length > 1 || (first instanceof Y.XmlElement && first.nodeName !== 'paragraph');
  });
  if (cellsWithBlocks.next().done) return derived;
  const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
  const ownTables = counterpartsOf(tablesIn(page), tablesIn(derived), [
    isSameTable,
    hasSameHeadings,
  ]);
  let index = -1;
  const kept = mapTables(derived, (table) => {
    index += 1;
    const before = ownTables[index];
    return before && !hasMergedCells(before) ? withCellBlocksOf(before, table) : table;
  });
  const comments = schema.marks[COMMENT_THREAD_MARK_NAME];
  const { doc: withoutComments } = new Transform(kept).removeMark(0, kept.content.size, comments);
  return withPreservedCommentThreadMarks(xmlFragment, schema, withoutComments, page);
}

const BLOCKS_WITH_AN_END: ReadonlySet<string> = new Set([
  'blockquote',
  'commentBlock',
  'jsxComponent',
]);

function holdsOpenedLine(node: Y.XmlFragment | Y.XmlElement): boolean {
  return node.toArray().some((block) => {
    if (!(block instanceof Y.XmlElement)) return false;
    const isOpened =
      BLOCKS_WITH_AN_END.has(block.nodeName) &&
      block.length > 1 &&
      block.toArray().some((child) => child instanceof Y.XmlElement && isEmptyParagraph(child));
    return isOpened || holdsOpenedLine(block);
  });
}

const isWritten = (block: PMNode): boolean => !isEmptyLine(block);

function holdsEmptyLine(node: PMNode): boolean {
  return (
    !node.isTextblock && node.children.some((child) => !isWritten(child) || holdsEmptyLine(child))
  );
}

function writtenIn(node: PMNode): string {
  const written = (block: PMNode): PMNode =>
    holdsEmptyLine(block)
      ? block.copy(Fragment.from(block.children.filter(isWritten).map(written)))
      : block;
  return JSON.stringify(written(node), (key, value) =>
    key.startsWith('source') ? undefined : value,
  );
}

function wordsOf(node: PMNode): string[] {
  return node.textBetween(0, node.content.size, ' ').trim().split(/\s+/);
}

function sharesMostWords(left: PMNode, right: PMNode): boolean {
  const words = wordsOf(left);
  const others = new Set(wordsOf(right));
  return words.filter((word) => others.has(word)).length * 2 >= words.length;
}

function partnersFor(own: readonly PMNode[], derived: PMNode[]): Map<PMNode, PMNode> {
  const pairs = pairsInOrder(
    own,
    derived,
    (left, right) =>
      left.eq(right) || (holdsEmptyLine(left) && writtenIn(left) === writtenIn(right)),
  );
  for (const isPartner of [sharesMostWords, () => true]) {
    const paired = new Set(pairs.values());
    const more = pairsInOrder(own, derived, (left, right) =>
      paired.has(left) || pairs.has(right)
        ? pairs.get(right) === left
        : left.type === right.type && isPartner(left, right),
    );
    for (const [block, partner] of more) pairs.set(block, partner);
  }
  const partners = new Map([...pairs].map(([block, partner]) => [partner, block]));
  const changed = own.filter((block) => !partners.has(block));
  const unpaired = derived.filter((block) => !pairs.has(block));
  for (const type of new Set(changed.map((block) => block.type))) {
    const before = changed.filter((block) => block.type === type);
    const after = unpaired.filter((block) => block.type === type);
    if (before.length !== after.length) continue;
    for (const [i, block] of before.entries()) partners.set(block, after[i]);
  }
  return partners;
}

function placeOfLine(
  line: number,
  own: PMNode,
  derived: PMNode,
  partners: ReadonlyMap<PMNode, PMNode>,
): number | undefined {
  const above = own.children.slice(0, line).findLast(isWritten);
  const below = own.children.slice(line).find(isWritten);
  const partnerAbove = above && partners.get(above);
  const partnerBelow = below && partners.get(below);
  if (partnerAbove) return derived.children.indexOf(partnerAbove) + 1;
  if (partnerBelow) return derived.children.indexOf(partnerBelow);
  if (!below) return derived.childCount;
  return above ? undefined : 0;
}

function withOpenedLinesOf(own: PMNode, derived: PMNode): PMNode {
  if (own.type !== derived.type || !holdsEmptyLine(own) || derived.isLeaf) return derived;
  const written = own.children.filter(isWritten);
  const partners = partnersFor(written, derived.children.filter(isWritten));
  const filled = new Map(
    [...partners].map(([block, partner]) => [partner, withOpenedLinesOf(block, partner)]),
  );
  const children = derived.children.map((block) => filled.get(block) ?? block);
  const read = derived.copy(Fragment.from(children));
  const takesLines =
    BLOCKS_WITH_AN_END.has(derived.type.name) &&
    written.length > 0 &&
    derived.children.every(isWritten);
  if (!takesLines) return read;
  const blocks = own.children.reduceRight<readonly PMNode[]>((below, block, i) => {
    const place = isWritten(block) ? undefined : placeOfLine(i, own, derived, partners);
    return place === undefined ? below : below.toSpliced(place, 0, block);
  }, children);
  const opened = derived.copy(Fragment.from(blocks));
  return readAlike(opened, read) ? opened : read;
}

const UNFINISHED_BLOCKS: ReadonlySet<string> = new Set(['paragraph', 'rawMdxFallback', 'list']);
const SOURCE_BLOCK_TYPING_PAUSE_MS = 60_000;
const MAX_BLOCKS_BEING_TYPED_IN = 16;
const sourceBlockTypedAt = new Map<string, number>();

function idInEveryCopy(block: Y.XmlElement): string {
  return `${block._item?.id.client}:${block._item?.id.clock}`;
}

function wasJustNow(typedAt: number | undefined): boolean {
  return typedAt !== undefined && Date.now() - typedAt < SOURCE_BLOCK_TYPING_PAUSE_MS;
}

export function noteTypingInSourceBlocks(events: readonly Y.YEvent<Y.XmlFragment>[]): void {
  const blocks = events
    .map(({ target }) => (target instanceof Y.XmlText ? target.parent : target))
    .filter((block) => block instanceof Y.XmlElement)
    .filter((block) => block.nodeName === 'rawMdxFallback');
  if (blocks.length === 0) return;
  for (const [id, typedAt] of sourceBlockTypedAt) {
    if (!wasJustNow(typedAt)) sourceBlockTypedAt.delete(id);
  }
  for (const block of blocks) sourceBlockTypedAt.set(idInEveryCopy(block), Date.now());
}

function isBeingTypedIn(node: Y.XmlElement | Y.XmlText | Y.XmlHook): boolean {
  if (!(node instanceof Y.XmlElement)) return false;
  return (
    wasJustNow(sourceBlockTypedAt.get(idInEveryCopy(node))) || node.toArray().some(isBeingTypedIn)
  );
}

function holdsSourceBlock(node: PMNode): boolean {
  return node.type.name === 'rawMdxFallback' || childrenOf(node).some(holdsSourceBlock);
}

function finishedBlocks(
  nodes: readonly PMNode[],
  counts = new Map<string, number>(),
): ReadonlyMap<string, number> {
  for (const node of nodes) {
    const { name } = node.type;
    if (node.isBlock && !UNFINISHED_BLOCKS.has(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
    if (node.isBlock) finishedBlocks(childrenOf(node), counts);
  }
  return counts;
}

function finishesNothing(read: readonly PMNode[], block: PMNode): boolean {
  const before = finishedBlocks([block]);
  return (
    read.some(holdsSourceBlock) &&
    [...finishedBlocks(read)].every(([name, count]) => count <= (before.get(name) ?? 0))
  );
}

const comparable = (text: string): string => text.replaceAll('\r\n', '\n').trimEnd();

function placesOf<T>(whole: ArrayLike<T>, part: ArrayLike<T>): number[] {
  const borders = new Uint32Array(part.length);
  const matched = (sign: T, met: number): number => {
    let length = met;
    while (length > 0 && part[length] !== sign) length = borders[length - 1];
    return part[length] === sign ? length + 1 : length;
  };
  for (let at = 1; at < part.length; at += 1) borders[at] = matched(part[at], borders[at - 1]);
  const places: number[] = [];
  let met = 0;
  for (let at = 0; at < whole.length; at += 1) {
    met = matched(whole[at], met);
    if (met < part.length) continue;
    places.push(at + 1 - met);
    met = borders[met - 1];
  }
  return places;
}

function withoutLastLineBreaks(text: string): string {
  let end = text.length;
  while (text[end - 1] === '\n') end -= 1;
  return text.slice(0, end);
}

function readingOf(block: PMNode): string {
  return JSON.stringify(block.toJSON(), (key, value) => {
    if (key === 'position') return undefined;
    if (typeof value === 'string') return withoutLastLineBreaks(value.replaceAll('\r\n', '\n'));
    return value?.type === 'rawMdxFallback' ? { ...value, attrs: undefined } : value;
  });
}

function recordSourceBlocks(kept: number, readAnew: number): void {
  setActiveSpanAttributes({
    'derive.source_block.kept': kept,
    'derive.source_block.read_anew': readAnew,
  });
}

export function withSourceBlocksBeingTypedIn(
  xmlFragment: Y.XmlFragment,
  schema: Schema,
  derived: PMNode,
  source: string,
  parseOpts: Parameters<typeof mdManager.parseWithFallback>[1],
): PMNode {
  const beingTypedIn = xmlFragment.toArray().map(isBeingTypedIn);
  const count = beingTypedIn.filter(Boolean).length;
  if (count === 0) return derived;
  if (count > MAX_BLOCKS_BEING_TYPED_IN) {
    recordSourceBlocks(0, count);
    return derived;
  }
  const text = comparable(source);
  const shown = childrenOf(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema));
  const readings = new Map<PMNode, string>();
  const readingInPage = (block: PMNode): string => {
    const reading = readings.get(block) ?? readingOf(block);
    readings.set(block, reading);
    return reading;
  };
  let page = derived;
  let kept = 0;
  let readAnew = 0;
  for (const block of shown.filter((_, i) => beingTypedIn[i])) {
    const own = comparable(serializeBlock(block));
    const read = childrenOf(schema.nodeFromJSON(mdManager.parseWithFallback(own, parseOpts)));
    if (read.length === 1 && read[0].eq(block)) continue;
    const blocks = childrenOf(page);
    const types = new Set(read.map(({ type }) => type));
    const places =
      !block.textContent.endsWith('\n') &&
      finishesNothing(read, block) &&
      placesOf(text, own).length > 0
        ? placesOf(
            blocks.map((other) => (types.has(other.type) ? readingInPage(other) : undefined)),
            read.map(readingOf),
          )
        : [];
    if (places.length === 1) {
      kept += 1;
      page = page.copy(Fragment.from(blocks.toSpliced(places[0], read.length, block)));
    } else {
      readAnew += 1;
    }
  }
  if (kept + readAnew > 0) recordSourceBlocks(kept, readAnew);
  return page;
}

export function withPreservedFragmentOnlyState(
  xmlFragment: Y.XmlFragment,
  schema: Schema,
  pmNode: PMNode,
  body?: string,
  bodyBefore?: string,
): PMNode {
  const derived = withPreservedCellBlocks(
    xmlFragment,
    schema,
    withPreservedWhitespaceAndListBreaks(
      xmlFragment,
      schema,
      withPreservedTableState(
        xmlFragment,
        schema,
        withPreservedCommentThreadMarks(xmlFragment, schema, pmNode),
      ),
      body,
      bodyBefore,
    ),
  );
  return holdsOpenedLine(xmlFragment)
    ? withOpenedLinesOf(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema), derived)
    : derived;
}
