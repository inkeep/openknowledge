import { trimTrailingSpacesAndTabs } from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import { Fragment, type Node as PMNode, type Schema } from '@tiptap/pm/model';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { type ChangeObject, diffArrays } from 'diff';
import * as Y from 'yjs';
import { withPreservedCommentThreadMarks } from './comments/mark-bridge.ts';
import { withoutEscapeMarks } from './escape-marks.ts';
import { mdManager } from './md-manager.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';

const CARRIABLE_BLOCKS: ReadonlySet<string> = new Set(['paragraph', 'heading']);
const MAX_MIDDLE_EDITS = 64;

type WhitespaceDropReason = 'budget-exceeded' | 'raw-rejected';

function recordWhitespaceDropReason(reason: WhitespaceDropReason): void {
  setActiveSpanAttributes({ 'derive.whitespace.drop_reason': reason });
}

interface TextDeltaOp {
  readonly insert?: unknown;
  readonly attributes?: Record<string, unknown>;
}

function endsInUnmarkedRun(text: Y.XmlText): boolean {
  const last = (text.toDelta() as TextDeltaOp[]).at(-1);
  return (
    last !== undefined &&
    last.attributes === undefined &&
    typeof last.insert === 'string' &&
    trimTrailingSpacesAndTabs(last.insert) !== last.insert
  );
}

function fragmentHoldsCarriableRun(node: Y.XmlFragment | Y.XmlElement): boolean {
  for (const child of node.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (CARRIABLE_BLOCKS.has(child.nodeName)) {
      const last = child.length > 0 ? child.get(child.length - 1) : undefined;
      if (last instanceof Y.XmlText && endsInUnmarkedRun(last)) return true;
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

function withoutCarriableRuns(node: PMNode): PMNode {
  if (node.isTextblock) return withoutCarriableRun(node);
  if (node.isLeaf) return node;
  const children = childrenOf(node).map(withoutCarriableRuns);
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

function sameBytesOrDerived(candidate: PMNode, derived: PMNode): PMNode {
  if (serializeBlock(candidate) === serializeBlock(derived)) return candidate;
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

function withCarriableRunOf(own: PMNode, stripped: PMNode, derived: PMNode): PMNode {
  if (own === stripped) return derived;
  const run = own.content.cut(stripped.content.size);
  const kept = derived.copy(derived.content.append(run));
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

function withPreservedWhitespaceAndListBreaks(
  xmlFragment: Y.XmlFragment,
  schema: Schema,
  derived: PMNode,
  body?: string,
): PMNode {
  const keepsBreaks = body !== undefined && hasListBreak(xmlFragment);
  if (!fragmentHoldsCarriableRun(xmlFragment) && !keepsBreaks) return derived;
  const current = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
  const stripped = withoutCarriableRuns(current);
  const lists = keepsBreaks ? withListBreaks(stripped, derived, body) : derived;
  if (current === stripped) return lists;
  const target = carry(current, stripped, lists, false);
  if (!target.eq(lists)) setActiveSpanAttributes({ 'derive.whitespace.carried': true });
  return target;
}

function mapTables(
  node: PMNode,
  change: (table: PMNode, insideRaw: boolean) => PMNode,
  insideRaw = false,
): PMNode {
  if (node.type.name === 'table') return change(node, insideRaw);
  if (node.isTextblock || node.isLeaf) return node;
  const raw = insideRaw || isRawPreserving(node);
  const children = childrenOf(node).map((child) => mapTables(child, change, raw));
  return children.every((child, i) => child === node.child(i))
    ? node
    : node.copy(Fragment.from(children));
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

function sameWords(left: PMNode, right: PMNode): boolean {
  const [longer, shorter] = left.childCount < right.childCount ? [right, left] : [left, right];
  return longer.children.every(
    (cell, i) => shorter.maybeChild(i)?.content.eq(cell.content) ?? isEmptyCell(cell),
  );
}

function pairsInOrder(
  own: readonly PMNode[],
  derived: PMNode[],
  isSame: (left: PMNode, right: PMNode) => boolean,
): Map<PMNode, PMNode> {
  const parts = diffArrays([...own], derived, {
    comparator: isSame,
    maxEditLength: MAX_MIDDLE_EDITS,
  });
  const pairs = new Map<PMNode, PMNode>();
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

function linesOf(markdown: string): string[] {
  return markdown.split(/\r\n?|\n/).map(trimTrailingSpacesAndTabs);
}

function readsAsOneList(above: PMNode, below: PMNode): boolean {
  if (above.type !== below.type || above.attrs.ordered !== below.attrs.ordered) return false;
  return above.attrs.ordered
    ? (above.attrs.listMarkerDelimiter ?? '.') === (below.attrs.listMarkerDelimiter ?? '.')
    : (above.attrs.bulletMarker ?? '-') === (below.attrs.bulletMarker ?? '-');
}

function withReplacedInPlace(
  own: readonly PMNode[],
  derived: readonly PMNode[],
  pairs: ReadonlyMap<PMNode, PMNode>,
): Map<PMNode, PMNode> {
  const places = new Map(pairs);
  let o = 0;
  let replaced: PMNode[] = [];
  const pairUntil = (end: number) => {
    const isSameCount = replaced.length === end - o;
    if (isSameCount) for (const [i, item] of replaced.entries()) places.set(item, own[o + i]);
    replaced = [];
    o = end + 1;
  };
  for (const item of derived) {
    const partner = pairs.get(item);
    if (partner) pairUntil(own.indexOf(partner, o));
    else replaced.push(item);
  }
  pairUntil(own.length);
  return places;
}

function withListsJoined(node: PMNode): PMNode {
  if (node.isLeaf || node.isTextblock) return node;
  const blocks: PMNode[] = [];
  for (const block of node.children.map(withListsJoined)) {
    const above = blocks.at(-1);
    if (isEmptyLine(block)) continue;
    if (above?.type.name === 'list' && readsAsOneList(above, block))
      blocks.splice(-1, 1, above.copy(above.content.append(block.content)));
    else blocks.push(block);
  }
  return node.copy(Fragment.from(blocks));
}

function wordingOf(item: PMNode): string {
  const reading: unknown = JSON.parse(readingOf(withListsJoined(withoutEscapeMarks(item))));
  return JSON.stringify(reading, (key, value) =>
    key === 'spread' || key.startsWith('source') ? undefined : value,
  );
}

function withoutLastEmptyLines(node: PMNode): PMNode {
  const { lastChild, childCount, content } = node;
  if (!lastChild || !['list', 'listItem'].includes(node.type.name)) return node;
  if (childCount > 1 && isEmptyLine(lastChild))
    return withoutLastEmptyLines(node.cut(0, content.size - lastChild.nodeSize));
  const last = withoutLastEmptyLines(lastChild);
  return last === lastChild ? node : node.copy(content.replaceChild(childCount - 1, last));
}

type Gaps = ReadonlyMap<PMNode, readonly PMNode[]>;

function withListBreaks(own: PMNode, derived: PMNode, body: string): PMNode {
  const breaks = new Map<PMNode, readonly PMNode[]>();
  const listOf = new Map<PMNode | undefined, PMNode>();
  own.descendants((node, _pos, parent, i) => {
    if (!parent || node.type.name !== 'list' || !node.firstChild) return !node.isTextblock;
    for (const item of node.children) listOf.set(item, node);
    let j = i - 1;
    while (j >= 0 && isEmptyLine(parent.child(j))) j--;
    if (j >= 0 && readsAsOneList(parent.child(j), node)) {
      breaks.set(node.firstChild, parent.children.slice(j, i + 1));
    }
  });
  if (breaks.size === 0) return derived;
  const wordings = new Map<PMNode, string>();
  const wording = (item: PMNode): string => {
    const known = wordings.get(item) ?? wordingOf(item);
    wordings.set(item, known);
    return known;
  };
  const isSame = (left: PMNode, right: PMNode) =>
    sameItem(left, right) || wording(left) === wording(right);
  const before = nodesOf(own, 'listItem');
  const after = nodesOf(derived, 'listItem');
  const pairs = pairsInOrder(before, after, isSame);
  const reverse = pairsInOrder(before.toReversed(), after.toReversed(), isSame);
  for (const [item, partner] of pairs) {
    if (reverse.get(item) !== partner) pairs.delete(item);
  }
  const places = withReplacedInPlace(before, after, pairs);

  function withChildren(node: PMNode, children: readonly PMNode[]): PMNode {
    if (children.every((child, i) => child === node.child(i))) return node;
    const attrs = 'sourceDirty' in node.attrs ? { ...node.attrs, sourceDirty: true } : node.attrs;
    return node.type.create(attrs, children, node.marks);
  }

  const behind = new Map([...breaks.values()].map((lists) => [lists[0].lastChild, lists]));

  function gapsBeside(side: 'below' | 'above' | 'both'): Gaps {
    const partners = side === 'both' ? pairs : places;
    const gaps = new Map<PMNode, readonly PMNode[]>();
    for (const { children } of nodesOf(derived, 'list'))
      for (const [i, item] of children.entries()) {
        const above = behind.get(partners.get(children[i - 1]) ?? null);
        const below = breaks.get(partners.get(item) ?? item);
        const lists = above === below || side === 'below' ? below : side === 'above' && above;
        if (i > 0 && lists) gaps.set(item, lists);
      }
    return gaps;
  }

  function split(node: PMNode, gaps: Gaps, isOnPage = false, isSpread = false): PMNode[] {
    const own = isOnPage && pairs.get(node);
    if (own) return [own];
    if (node.isLeaf || node.isTextblock || !node.firstChild) return [node];
    const children = node.children.flatMap((child) => split(child, gaps, isOnPage, isSpread));
    const read = withChildren(node, children);
    const onPage = isOnPage && (places.get(node) ?? listOf.get(places.get(node.firstChild)));
    const { spread } = onPage ? onPage.attrs : node.attrs;
    const joined =
      spread === node.attrs.spread
        ? read
        : node.type.create({ ...read.attrs, spread }, read.content);
    if (node.type.name !== 'list') return [joined];
    const parts: PMNode[] = [];
    let { start } = node.attrs;
    let from = 0;
    const addPart = (to: number, onPage: PMNode) => {
      const attrs = { ...node.attrs, start, spread: isSpread || onPage.attrs.spread };
      parts.push(node.type.create(attrs, joined.children.slice(from, to)));
      if (node.attrs.ordered) start += to - from;
      from = to;
    };
    let below: PMNode | undefined;
    for (const [i, item] of node.children.entries()) {
      const lists = gaps.get(item);
      if (!lists) continue;
      const above = lists[0];
      below = lists[lists.length - 1];
      addPart(i, above);
      parts.push(...lists.slice(1, -1));
      const countedOn = below.attrs.start === above.attrs.start + above.childCount;
      if (!countedOn && item.attrs.sourceOrdinal === below.attrs.start) start = below.attrs.start;
    }
    if (!below) return [joined];
    addPart(node.childCount, below);
    return parts;
  }

  const written = linesOf(body.replace(/^\uFEFF/, ''));
  const isWritten = (blocks: readonly PMNode[]) => {
    const page = derived.type.create(null, blocks).toJSON();
    const printed = mdManager.serialize(page, { skipFreshnessDerive: true });
    return placesOf(written, linesOf(withoutLastLineBreaks(printed))).length > 0;
  };
  const guesses = [gapsBeside('below'), gapsBeside('above'), gapsBeside('both')];
  const blocks = derived.children.flatMap((block) => {
    for (const gaps of guesses) {
      if (split(block, gaps)[0] === block) continue;
      for (const isSpread of [false, true])
        for (const isOnPage of [true, false]) {
          const parts = split(block, gaps, isOnPage, isSpread);
          parts.push(...parts.splice(-1).map(withoutLastEmptyLines));
          if (isWritten(parts)) return parts;
        }
    }
    return block;
  });
  return withChildren(derived, blocks);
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
): PMNode {
  return withPreservedWhitespaceAndListBreaks(
    xmlFragment,
    schema,
    withPreservedTableState(
      xmlFragment,
      schema,
      withPreservedCommentThreadMarks(xmlFragment, schema, pmNode),
    ),
    body,
  );
}
