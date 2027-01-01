import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { initProseMirrorDoc, updateYFragment } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { runAsOwnUndoStep, undoManagerOf } from './undo-isolation.ts';
import { type YSyncPositions, ySyncPositions } from './ysync-positions.ts';

type Step = Y.UndoManager['undoStack'][number];
type Nodes = YSyncPositions['binding']['mapping'];
type Meta = ReturnType<typeof initProseMirrorDoc>['meta'];

interface Block {
  readonly element: Y.XmlElement;
  readonly node: PmNode;
}

type Part = Y.XmlElement | Y.XmlText;
type Items = readonly Pick<Y.Item, 'id' | 'length'>[];

interface Move {
  readonly from: Y.XmlElement;
  readonly to: Y.XmlElement;
  readonly parts: readonly { readonly from: Part; readonly to: Part; readonly letters: Items }[];
  readonly asMoved: PmNode;
}

const nodesBeforeMove = new WeakMap<Y.UndoManager, Nodes>();
const moves = new WeakMap<Step, readonly Move[]>();
const editedByOthers = new WeakSet<Part>();

function asMove<Result>(history: Y.UndoManager, nodes: Nodes, move: () => Result): Result {
  nodesBeforeMove.set(history, new Map(nodes));
  try {
    return move();
  } finally {
    nodesBeforeMove.delete(history);
  }
}

export function rememberAsMove(state: EditorState, move: () => void): void {
  const history = undoManagerOf(state);
  const sync = ySyncPositions(state);
  if (history && sync) asMove(history, sync.binding.mapping, move);
  else move();
}

export function runAsMove(state: EditorState, move: () => void): void {
  runAsOwnUndoStep(undoManagerOf(state), () => rememberAsMove(state, move));
}

export function dispatchAsMove(view: EditorView, tr: Transaction): void {
  runAsMove(view.state, () => view.dispatch(tr));
}

export function movesBlocks(step: Step): boolean {
  return moves.has(step);
}

function withoutNumber(node: PmNode): PmNode {
  if (!('sourceOrdinal' in node.attrs)) return node;
  return node.type.create({ ...node.attrs, sourceOrdinal: null }, node.content, node.marks);
}

function blockOf({ content }: Y.Item, nodes: Nodes): Block | null {
  const element = content instanceof Y.ContentType ? content.type : null;
  const node = element && nodes.get(element);
  if (!(element instanceof Y.XmlElement) || !node || Array.isArray(node)) return null;
  return { element, node: withoutNumber(node) };
}

function itemsOfList(block: Block, nodes: Nodes): Block[] {
  if (block.node.type.name !== 'list') return [block];
  const items: Block[] = [];
  for (let item = block.element._start; item; item = item.right) {
    const block = blockOf(item, nodes);
    if (block) items.push(block);
  }
  return items;
}

function partsIn(block: Part, stood: (item: Y.Item) => boolean): Part[] {
  const parts: Part[] = [];
  for (let item = block instanceof Y.XmlElement ? block._start : null; item; item = item.right) {
    const part = item.content instanceof Y.ContentType ? item.content.type : null;
    if ((part instanceof Y.XmlElement || part instanceof Y.XmlText) && stood(item))
      parts.push(part);
  }
  return parts;
}

function lettersOf(text: Y.XmlText): Items {
  const letters: Pick<Y.Item, 'id' | 'length'>[] = [];
  for (let item = text._start; item; item = item.right)
    if (!item.deleted && item.content instanceof Y.ContentString)
      letters.push({ id: item.id, length: item.length });
  return letters;
}

function pairParts(from: Part, to: Part, deleted: Y.Transaction['deleteSet']): Move['parts'] {
  const originals = partsIn(from, ({ id }) => Y.isDeleted(deleted, id));
  const copies = partsIn(to, (item) => !item.deleted);
  const inside =
    originals.length === copies.length
      ? originals.flatMap((part, i) => pairParts(part, copies[i], deleted))
      : [];
  return [{ from, to, letters: to instanceof Y.XmlText ? lettersOf(to) : [] }, ...inside];
}

function movedBlocks(
  { beforeState, changed, deleteSet }: Y.Transaction,
  before: Nodes,
  now: Nodes,
) {
  let gone: Block[] = [];
  let added: Block[] = [];
  for (const [type, keys] of changed) {
    if (!keys.has(null)) continue;
    for (let item = type._start; item; item = item.right) {
      const isNew = item.id.clock >= (beforeState.get(item.id.client) ?? 0);
      const isGone = !isNew && Y.isDeleted(deleteSet, item.id);
      if (!isGone && (!isNew || item.deleted)) continue;
      const block = blockOf(item, isGone ? before : now);
      if (!block) return [];
      (isGone ? gone : added).push(block);
    }
  }

  const moved: Move[] = [];
  const pairOff = () => {
    gone = gone.filter(({ element: from, node }) => {
      const i = added.findIndex((block) => block.node.eq(node));
      if (i < 0) return true;
      const [{ element: to, node: asMoved }] = added.splice(i, 1);
      moved.push({ from, to, parts: pairParts(from, to, deleteSet), asMoved });
      return false;
    });
  };
  pairOff();
  gone = gone.flatMap((block) => itemsOfList(block, before));
  added = added.flatMap((block) => itemsOfList(block, now));
  pairOff();
  return gone.length || added.length ? [] : moved;
}

function isContentOf(page: Y.XmlFragment, item: Y.Item): boolean {
  const endsFormat = item.content instanceof Y.ContentFormat && item.content.value === null;
  return !endsFormat && item.parentSub === null && Y.isParentOf(page, item);
}

function takesOutContent(
  { doc, deleteSet, changed }: Y.Transaction,
  page: Y.XmlFragment,
  { client, clock: first }: Y.ID,
): boolean {
  for (const [type, keys] of changed) {
    const isOwn = type._item?.id.client === client && type._item.id.clock >= first;
    const isEmpty = type instanceof Y.XmlElement && type.length === 0;
    if (isOwn && isEmpty && [...keys].some((attribute) => attribute !== null)) return true;
  }
  return (deleteSet.clients.get(client) ?? []).some(({ clock, len }) => {
    for (let at = Math.max(clock, first); at < clock + len; ) {
      const item = Y.getItem(doc.store, Y.createID(client, at));
      if (isContentOf(page, item)) return true;
      at = item.id.clock + item.length;
    }
    return false;
  });
}

export function rememberMovedBlocks(view: EditorView, history: Y.UndoManager) {
  const { doc } = history;
  const first = Y.createID(doc.clientID, Y.getState(doc.store, doc.clientID));
  let moved: readonly Move[] = [];
  history.on('stack-item-added', ({ stackItem }) => {
    if (moved.length) moves.set(stackItem, moved);
  });
  history.on('stack-item-updated', ({ stackItem }) => moves.delete(stackItem));
  return (transaction: Y.Transaction) => {
    const before = nodesBeforeMove.get(history);
    const sync = ySyncPositions(view.state);
    moved = before && sync ? movedBlocks(transaction, before, sync.binding.mapping) : [];
    if (transaction.local) return;
    for (const type of transaction.changedParentTypes.keys())
      if (type instanceof Y.XmlElement) editedByOthers.add(type);
    if (sync && takesOutContent(transaction, sync.type, first))
      for (const step of [...history.undoStack, ...history.redoStack]) moves.delete(step);
  };
}

function current<P extends Part>(doc: Y.Doc, first: P) {
  let part = first;
  let edited = editedByOthers.has(part);
  while (part._item?.redone) {
    const { content } = Y.getItem(doc.store, part._item.redone);
    if (!(content instanceof Y.ContentType)) break;
    part = content.type as P;
    edited ||= editedByOthers.has(part);
  }
  return { block: part._item?.deleted ? null : part, edited };
}

function isInNote({ parent }: Y.XmlElement): boolean {
  return parent instanceof Y.XmlElement && (parent.nodeName === 'commentBlock' || isInNote(parent));
}

function returnsAsItWas({ from, to }: Move): boolean {
  return to.nodeName === 'paragraph' || (isInNote(to) && !isInNote(from));
}

function withChangesSince(asMoved: PmNode, now: PmNode, restored: PmNode): PmNode {
  const attrs = Object.entries(now.attrs).map(([name, value]) => {
    const isAsMoved = JSON.stringify(asMoved.attrs[name]) === JSON.stringify(value);
    return [name, isAsMoved || name === 'sourceOrdinal' ? restored.attrs[name] : value];
  });
  return now.type.create(Object.fromEntries(attrs), now.content, now.marks);
}

function nameOf({ client, clock }: Y.ID, offset = 0): string {
  return `${client} ${clock + offset}`;
}

function latest(doc: Y.Doc, { client, clock }: Y.ID) {
  let id = Y.createID(client, clock);
  let item = Y.getItem(doc.store, id);
  while (item.redone) {
    id = Y.createID(item.redone.client, item.redone.clock + id.clock - item.id.clock);
    item = Y.getItem(doc.store, id);
  }
  return { id, item };
}

function latestOfEach(doc: Y.Doc, items: Items) {
  return items.flatMap(({ id, length }) =>
    Array.from({ length }, (_, i) => latest(doc, Y.createID(id.client, id.clock + i))),
  );
}

function addedBetween(doc: Y.Doc, letters: Items): string[] {
  const standing = latestOfEach(doc, letters);
  const names = new Set(standing.map(({ id }) => nameOf(id)));
  const text = standing[0]?.item.parent;
  const added = [''];
  for (let item = text instanceof Y.XmlText ? text._start : null; item; item = item.right) {
    if (item.deleted || !(item.content instanceof Y.ContentString)) continue;
    for (let i = 0; i < item.length; i++)
      if (names.has(nameOf(item.id, i))) added.push('');
      else added[added.length - 1] += item.content.str[i];
  }
  return added;
}

function insertBetween(text: Y.XmlText, added: readonly string[]): void {
  let at = 0;
  for (const words of added) {
    text.insert(at, words);
    at += words.length + 1;
  }
}

function emptyLike(part: Part): Part {
  return part instanceof Y.XmlText ? new Y.XmlText() : new Y.XmlElement(part.nodeName);
}

interface Today {
  readonly from: Part;
  readonly node: PmNode | null;
  readonly added: readonly string[];
  readonly newParts: readonly (Part | null)[];
}

function todayOf(
  doc: Y.Doc,
  copy: Part,
  node: PmNode | null,
  parts: ReadonlyMap<Part | null, Move['parts'][number]>,
): Today[] {
  const part = parts.get(copy);
  if (!part) return [];
  const { from, letters } = part;
  const added = copy instanceof Y.XmlText ? addedBetween(doc, letters) : [];
  const inside = partsIn(copy, (item) => !item.deleted);
  const newParts = inside.map((child) => (parts.has(child) ? null : emptyLike(child)));
  const blocks = node?.inlineContent ? null : node;
  return [
    { from, node, added, newParts },
    ...inside.flatMap((child, i) => todayOf(doc, child, blocks?.child(i) ?? null, parts)),
  ];
}

function puttingInto(doc: Y.Doc, { from, added, newParts }: Today): (() => void) | null {
  const { block } = current(doc, from);
  if (block instanceof Y.XmlText)
    return block.length === added.length - 1 ? () => insertBetween(block, added) : null;
  if (!block) return null;
  const [only, ...others] = block.toArray();
  const isEmptied = only instanceof Y.XmlText && only.length === 0 && others.length === 0;
  const inEmptied = isEmptied ? newParts.findIndex((part) => part instanceof Y.XmlText) : -1;
  const rooms = newParts.map((part, i) => (i === inEmptied ? null : part));
  const standing = rooms.filter((part) => part === null).length;
  const isExact = standing === block.length || (isEmptied && newParts.length === 0);
  if (!isExact) return null;
  return () => {
    for (const [i, part] of rooms.entries()) if (part) block.insert(i, [part]);
  };
}

function bringUpToDate(doc: Y.Doc, today: readonly Today[], meta: Meta): boolean {
  const acts = today.map((part) => puttingInto(doc, part));
  if (!acts.every((act) => act !== null)) return false;
  for (const act of acts) act();
  for (const { from, node } of today.slice(1).toReversed()) {
    const { block } = current(doc, from);
    if (block instanceof Y.XmlElement && node) updateYFragment(doc, block, node, meta);
  }
  return true;
}

export function takeBackMove(
  state: EditorState,
  history: Y.UndoManager,
  direction: 'undo' | 'redo',
  step: Step,
): boolean {
  const moved = moves.get(step);
  const sync = ySyncPositions(state);
  if (!moved || !sync) return false;
  const { doc, binding } = sync;
  const changes = moved.flatMap((move) => {
    const { block, edited } = current(doc, move.to);
    const now = block && edited && binding.mapping.get(block);
    if (!now || Array.isArray(now) || returnsAsItWas(move)) return [];
    const parts = new Map(move.parts.map((part) => [current(doc, part.to).block, part]));
    return [{ ...move, now, today: todayOf(doc, block, now, parts) }];
  });
  if (changes.length === 0)
    return asMove(history, binding.mapping, () => history[direction]() !== null);

  const travelling = direction === 'undo' ? 'undoing' : 'redoing';
  const goBackWithTodaysWords = () => {
    history[direction]();
    const { meta } = initProseMirrorDoc(sync.type, state.schema);
    for (const { from, asMoved, now, today } of changes) {
      const { block } = current(doc, from);
      const node = block && meta.mapping.get(block);
      if (!block || !node || Array.isArray(node)) continue;
      const becomes = withChangesSince(asMoved, now, node);
      if (!node.eq(becomes) && bringUpToDate(doc, today, meta))
        updateYFragment(doc, block, becomes, meta);
      editedByOthers.add(block);
      for (const part of block.createTreeWalker((type) => type instanceof Y.XmlElement))
        if (part instanceof Y.XmlElement) editedByOthers.add(part);
    }
    history[travelling] = true;
    history.currStackItem = step;
  };
  try {
    asMove(history, binding.mapping, () => doc.transact(goBackWithTodaysWords, history));
  } finally {
    history[travelling] = false;
    history.currStackItem = null;
  }
  return true;
}
