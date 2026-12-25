import { isBrowserConnectionType } from '@inkeep/openknowledge-core/client-version';
import {
  type DocId,
  getLogger,
  type WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';

const log = getLogger('sqlite-storage:typing-tally');

const QUIET_AFTER_A_LINE_MS = 60_000;
const MOST_PIECES_PER_CHANGE = 5_000;
const NOTHING_COUNTED = {
  typedLetters: 0,
  lostLetters: 0,
  lostOtherLetters: 0,
  lossTimes: 0,
  uncountedChanges: 0,
};

type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;
type IdRanges = DecodedUpdate['ds'];

interface TakenChange {
  readonly document: Y.Doc;
  readonly doc: DocId;
  readonly writer: WriterActor;
  readonly update: DecodedUpdate;
}

interface Letters {
  readonly typed: number;
  readonly lost: number;
  readonly lostOther: number;
  readonly countedInFull: boolean;
}

interface Page {
  readonly typists: Set<number>;
  readonly people: Set<string>;
  tally: typeof NOTHING_COUNTED & { err?: unknown };
  quietUntil: number;
}

function arrivesInRemovedBlock({ store }: Y.Doc, arrivedInOne: IdRanges, item: Y.Item): boolean {
  const neighbour = item.origin ?? item.rightOrigin;
  const anchor = neighbour ?? item.parent;
  if (!(anchor instanceof Y.ID)) return false;
  if (anchor.clock >= Y.getState(store, anchor.client)) return Y.isDeleted(arrivedInOne, anchor);
  const held = Y.getItem(store, anchor);
  if (!(held instanceof Y.Item)) return true;
  if (neighbour === null) return held.deleted;
  return held.parent instanceof Y.AbstractType && held.parent._item?.deleted === true;
}

function arrivingLetters(
  { document, update: { structs } }: TakenChange,
  typists: Set<number>,
): Letters {
  const arrivedInRemovedBlock = Y.createDeleteSet();
  const reached = new Map<number, number>();
  let typed = 0;
  let lost = 0;
  for (const struct of structs.slice(0, MOST_PIECES_PER_CHANGE)) {
    const { client, clock } = struct.id;
    const next = reached.get(client) ?? Y.getState(document.store, client);
    const waitsForMissingChange = clock > next;
    if (waitsForMissingChange) continue;
    const end = clock + struct.length;
    reached.set(client, Math.max(next, end));
    if (!(struct instanceof Y.Item)) continue;
    const removed = arrivesInRemovedBlock(document, arrivedInRemovedBlock, struct);
    if (removed) {
      const ranges = arrivedInRemovedBlock.clients.get(client) ?? [];
      ranges.push({ clock, len: struct.length });
      arrivedInRemovedBlock.clients.set(client, ranges);
    }
    if (!(struct.content instanceof Y.ContentString)) continue;
    const letters = Math.max(0, end - next);
    typed += letters;
    if (letters > 0) typists.add(client);
    if (removed) lost += letters;
  }
  return {
    typed,
    lost,
    lostOther: 0,
    countedInFull: structs.length <= MOST_PIECES_PER_CHANGE,
  };
}

function lettersUnseen({ id, length }: Y.Item, removedByAuthor: IdRanges): number {
  const end = id.clock + length;
  let from = id.clock;
  let to = end;
  while (from < to) {
    const middle = Math.floor((from + to) / 2);
    if (Y.isDeleted(removedByAuthor, Y.createID(id.client, middle))) from = middle + 1;
    else to = middle;
  }
  return end - from;
}

function lettersRemovedUnseen(
  { document: { store }, update: { ds } }: TakenChange,
  typists: ReadonlySet<number>,
): Letters {
  let piecesLeft = MOST_PIECES_PER_CHANGE;
  let lost = 0;
  let lostOther = 0;
  const countIn = (block: Y.ContentType): void => {
    for (let item = block.type._start; item !== null; item = item.right) {
      if (piecesLeft-- <= 0) return;
      if (item.deleted) continue;
      if (item.content instanceof Y.ContentType && !Y.isDeleted(ds, item.id)) countIn(item.content);
      if (!(item.content instanceof Y.ContentString)) continue;
      if (typists.has(item.id.client)) lost += lettersUnseen(item, ds);
      else lostOther += lettersUnseen(item, ds);
    }
  };
  for (const [client, ranges] of ds.clients) {
    const structs = store.clients.get(client) ?? [];
    for (const { clock, len } of ranges) {
      if (piecesLeft-- <= 0) break;
      if (clock >= Y.getState(store, client)) continue;
      let index = Y.findIndexSS(structs, clock);
      for (; index < structs.length && structs[index].id.clock < clock + len; index++) {
        if (piecesLeft-- <= 0) break;
        const struct = structs[index];
        if (struct instanceof Y.Item && struct.content instanceof Y.ContentType)
          countIn(struct.content);
      }
    }
  }
  return { typed: 0, lost, lostOther, countedInFull: piecesLeft >= 0 };
}

function countLetters(change: TakenChange, { typists, people }: Page): Letters {
  const removed = lettersRemovedUnseen(change, typists);
  if (!isBrowserConnectionType(change.writer.connectionType ?? undefined)) return removed;
  people.add(change.writer.principalId);
  const arriving = arrivingLetters(change, typists);
  return {
    typed: arriving.typed,
    lost: arriving.lost + removed.lost,
    lostOther: removed.lostOther,
    countedInFull: arriving.countedInFull && removed.countedInFull,
  };
}

export function createTypingTally(brainId: string): (change: TakenChange) => void {
  const pages = new WeakMap<Y.Doc, Page>();
  return (change) => {
    const { document, doc } = change;
    const page: Page = pages.get(document) ?? {
      typists: new Set(),
      people: new Set(),
      tally: { ...NOTHING_COUNTED },
      quietUntil: 0,
    };
    pages.set(document, page);
    const { tally, typists, people } = page;
    const windowsBefore = typists.size;
    let letters: Letters = { typed: 0, lost: 0, lostOther: 0, countedInFull: false };
    try {
      letters = countLetters(change, page);
    } catch (err) {
      tally.err = err;
    }
    const { typed, lost, lostOther, countedInFull } = letters;
    if (typed + lost + lostOther === 0 && countedInFull) return;
    tally.typedLetters += typed;
    tally.lostLetters += lost;
    tally.lostOtherLetters += lostOther;
    if (lost > 0) tally.lossTimes += 1;
    if (!countedInFull) tally.uncountedChanges += 1;
    const canWait = lost + lostOther === 0 && typists.size === windowsBefore;
    const now = Date.now();
    if (canWait && now < page.quietUntil) return;
    page.quietUntil = now + QUIET_AFTER_A_LINE_MS;
    page.tally = { ...NOTHING_COUNTED };
    log.info(
      { event: 'typing-tally', brainId, doc, people: people.size, ...tally },
      'letters typed on a page, and letters lost with a block somebody else replaced',
    );
  };
}
