import { dominantLineEnding, splitDocumentHeadBom } from '@inkeep/openknowledge-core';
import {
  applyFastDiff,
  detectFmRegion,
  joinFmBlocks,
  putPropertyLinesInFm,
} from '@inkeep/openknowledge-core/bridge';
import * as Y from 'yjs';
import { walkYTextItems } from './agent-activity.ts';

type Step = readonly Y.Transaction[];
type Cause = 'arrival' | 'write' | 'undo';

interface Stray {
  readonly item: Y.Item;
  readonly known: string;
  readonly late: string;
  readonly was: number;
}

const OPENING_LINE = /---[ \t]*\r?\n/y;

function strayLetters(document: Y.Doc, live: string, head: number, [first, ...later]: Step) {
  if (first === undefined) return undefined;
  const knownPart = ({ id, length }: Y.Item) =>
    Math.min(length, Math.max(0, (first.beforeState.get(id.client) ?? 0) - id.clock));
  const { clients } = Y.mergeDeleteSets([first, ...later].map(({ deleteSet }) => deleteSet));
  const deletedNow = (item: Y.Item) => {
    const { client, clock: start } = item.id;
    const end = start + knownPart(item);
    const ranges = clients.get(client) ?? [];
    let [at, last] = [0, ranges.length];
    while (at < last) {
      const middle = (at + last) >>> 1;
      if (ranges[middle].clock + ranges[middle].len <= start) at = middle + 1;
      else last = middle;
    }
    let count = 0;
    for (; at < ranges.length && ranges[at].clock < end; at++)
      count += Math.min(ranges[at].clock + ranges[at].len, end) - Math.max(ranges[at].clock, start);
    return count;
  };
  const strays: Stray[] = [];
  const passed = new Set<unknown>();
  let at = 0;
  let was = 0;
  for (const item of walkYTextItems(document.getText('source'))) {
    const known = knownPart(item);
    if (item.deleted) was += deletedNow(item);
    else {
      if (at === head && passed.size === head) return undefined;
      const isNewOrTop = known === 0 || was === head;
      const replaces = item.origin !== null && Y.getItem(document.store, item.origin).deleted;
      OPENING_LINE.lastIndex = at;
      if (isNewOrTop && replaces && OPENING_LINE.test(live)) {
        if (detectFmRegion(live.slice(at)).fenced === '') return undefined;
        return { strays, passed, block: item, isNew: known === 0, at };
      }
      const letters = live.slice(at, at + item.length);
      if (at >= head)
        strays.push({ item, known: letters.slice(0, known), late: letters.slice(known), was });
      at += item.length;
      was += known;
    }
    passed.add(item);
  }
  return undefined;
}

export function returnStrandedProperties(
  document: Y.Doc,
  previous: string,
  step: Step,
  cause: Cause,
): boolean {
  const text = document.getText('source');
  const live = text.toString();
  const head = live.length - splitDocumentHeadBom(live).source.length;
  const last = detectFmRegion(previous.slice(head)).fenced;
  if (last === '' || detectFmRegion(live.slice(head)).fenced !== '') return false;
  const front = strayLetters(document, live, head, step);
  if (front === undefined || (cause === 'arrival' && !front.isNew)) return false;

  const itemAt = (id: Y.ID | null) => id && Y.getItem(document.store, id);
  const rightOf = new Map<unknown, unknown>();
  for (const { item } of front.strays.toReversed()) {
    const right = itemAt(item.rightOrigin);
    rightOf.set(item, rightOf.has(right) ? rightOf.get(right) : right);
  }
  const yaml = head + last.indexOf('\n') + 1;
  const unseen = new Set<number>();
  let changed = '';
  let inside = '';
  let below = '';
  for (const { item, known, late, was } of front.strays) {
    const inBlock = head + last.length - was;
    if (inBlock <= 0) below += known;
    else if (!previous.startsWith(known, was)) inside += known;
    else {
      changed += known.slice(0, inBlock);
      below += known.slice(inBlock);
      for (let i = 0; i < Math.min(known.length, inBlock); i++) unseen.add(was - yaml + i);
    }
    const right = rightOf.get(item);
    if (late !== '' && right === front.block) return false;
    if (front.passed.has(right)) inside += late;
    else below += late;
  }

  const { fenced, body } = detectFmRegion(live.slice(front.at));
  const joined = changed === '' ? null : joinFmBlocks(fenced, last, unseen);
  if (joined === null) inside = changed + inside;
  const whole = joined?.fenced ?? fenced;
  const lines = inside.replace(/^\r?\n/, '').replace(/\r?\n?$/, '\n');
  const isWhole = inside.includes('\n') && /^\S/.test(lines);
  const withLate = isWhole ? putPropertyLinesInFm(whole, lines, cause === 'undo') : null;
  const rest = below + body;
  const eol = dominantLineEnding(live);
  const isPutBelow = withLate === null && inside.trim() !== '';
  const stray = isPutBelow ? inside.replace(/^[\r\n]+/, '').trimEnd() + eol : '';
  const note = (joined?.unsure ?? '') + stray;
  const gap = note === '' || /^(\r?\n|$)/.test(rest) ? '' : eol;
  const top = live.slice(0, head) + (withLate ?? whole) + note + gap;
  // UPSTREAM(yjs@13.6.31): an update applied inside a running transaction leaves the text's search markers at their old places, so the next write by index goes astray.
  if (text._searchMarker) text._searchMarker.length = 0;
  text.delete(head, front.at - head);
  applyFastDiff(text, text.toString(), top + rest);
  return true;
}

export function strandsLetters(document: Y.Doc, update: Uint8Array): boolean {
  const text = document.getText('source');
  const { source } = splitDocumentHeadBom(text.toString());
  if (detectFmRegion(source).fenced === '') return false;
  const deletedInFront = new Set<unknown>();
  let block: unknown;
  let mark = text.length - source.length;
  for (const item of walkYTextItems(text)) {
    block = item;
    if (item.deleted) deletedInFront.add(item);
    else if (item.length > mark) break;
    else mark -= item.length;
  }
  const heldAt = (id: Y.ID | null) =>
    id !== null &&
    id.clock < Y.getState(document.store, id.client) &&
    Y.getItem(document.store, id);
  return Y.decodeUpdate(update).structs.some(
    (added) =>
      added instanceof Y.Item &&
      deletedInFront.has(heldAt(added.origin)) &&
      heldAt(added.rightOrigin) !== block,
  );
}
