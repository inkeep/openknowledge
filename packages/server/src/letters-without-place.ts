import * as Y from 'yjs';
import { walkYTextItems } from './agent-activity.ts';

type Kind = 'kept' | 'removed' | 'unseen' | 'written';
type View = 'page' | 'draft' | 'merged';

interface Piece {
  readonly kind: Kind;
  readonly text: string;
}

interface Side {
  readonly nearest: Readonly<Record<View, string>>;
  readonly hasBreak: Readonly<Record<View, boolean>>;
  readonly hasRemoved: boolean;
}

const VIEWS_WITH: Readonly<Record<Kind, readonly View[]>> = {
  kept: ['page', 'draft', 'merged'],
  removed: ['page'],
  unseen: ['page', 'merged'],
  written: ['draft', 'merged'],
};

const LINE_BREAK = /[\r\n]/;
const isLineEdge = (letter: string) => letter === '' || LINE_BREAK.test(letter);
const firstLetter = (text: string) => text.slice(0, 1);
const lastLetter = (text: string) => text.slice(-1);

export function mergeInPieces(
  document: Y.Doc,
  update: Uint8Array,
  readState: Uint8Array,
): readonly Piece[] {
  const seen = Y.decodeStateVector(readState);
  const pieces: Piece[] = [];
  const add = (kind: Kind, text: string) => {
    const last = pieces.at(-1);
    if (text === '') return;
    if (last?.kind === kind) pieces[pieces.length - 1] = { kind, text: last.text + text };
    else pieces.push({ kind, text });
  };
  const collect = (event: Y.YTextEvent) => {
    for (const item of walkYTextItems(event.target)) {
      if (!(item.content instanceof Y.ContentString)) continue;
      const { str } = item.content;
      if (event.adds(item)) add('written', item.deleted ? '' : str);
      else if (event.deletes(item)) add('removed', str);
      else if (!item.deleted) {
        const known = Math.max(0, (seen.get(item.id.client) ?? 0) - item.id.clock);
        add('kept', str.slice(0, known));
        add('unseen', str.slice(known));
      }
    }
  };
  const source = document.getText('source');
  source.observe(collect);
  Y.applyUpdate(document, update);
  source.unobserve(collect);
  return pieces;
}

function sidesFrom(
  kept: string,
  pieces: readonly Piece[],
  nearestLetter: (text: string) => string,
): Side[] {
  const edge = nearestLetter(kept);
  let side: Side = {
    nearest: { page: edge, draft: edge, merged: edge },
    hasBreak: { page: false, draft: false, merged: false },
    hasRemoved: false,
  };
  return pieces.map(({ kind, text }) => {
    const here = side;
    const nearest = { ...side.nearest };
    const hasBreak = { ...side.hasBreak };
    for (const view of VIEWS_WITH[kind]) {
      nearest[view] = nearestLetter(text);
      hasBreak[view] ||= LINE_BREAK.test(text);
    }
    side = { nearest, hasBreak, hasRemoved: side.hasRemoved || kind === 'removed' };
    return here;
  });
}

function losesPlace(changed: readonly Piece[], before: string, after: string): boolean {
  const isRewritten = changed.some(({ kind, text }) => kind === 'written' && text.trim() !== '');
  const lefts = sidesFrom(before, changed, lastLetter);
  const rights = sidesFrom(after, changed.toReversed(), firstLetter).toReversed();
  return changed.some(({ kind, text }, at) => {
    if (kind === 'removed') return false;
    const [left, right] = [lefts[at], rights[at]];
    const beginsLine = LINE_BREAK.test(firstLetter(text));
    const endsLine = LINE_BREAK.test(lastLetter(text));
    const isWholeLinesIn = (view: View) =>
      (beginsLine || isLineEdge(left.nearest[view])) &&
      (endsLine || isLineEdge(right.nearest[view]));
    const isInsideRemovedText = kind === 'unseen' && left.hasRemoved && right.hasRemoved;
    if (
      isInsideRemovedText &&
      (isRewritten || !isWholeLinesIn('page') || !isWholeLinesIn('merged'))
    )
      return true;
    const own = kind === 'unseen' ? 'page' : 'draft';
    const neighbors = [
      ...(beginsLine || isLineEdge(lastLetter(before)) ? [] : [left]),
      ...(endsLine || isLineEdge(firstLetter(after)) ? [] : [right]),
    ].map(({ hasBreak }) => ({ wasOnLine: !hasBreak[own], isOnLine: !hasBreak.merged }));
    return (
      !neighbors.some(({ wasOnLine, isOnLine }) => wasOnLine && isOnLine) &&
      neighbors.some(({ wasOnLine, isOnLine }) => wasOnLine !== isOnLine)
    );
  });
}

export function leavesLettersWithoutPlace(pieces: readonly Piece[]): boolean {
  let before = '';
  let changed: Piece[] = [];
  for (const piece of [...pieces, { kind: 'kept', text: '' } as const]) {
    if (piece.kind !== 'kept') {
      changed.push(piece);
      continue;
    }
    if (losesPlace(changed, before, piece.text)) return true;
    before = piece.text;
    changed = [];
  }
  return false;
}
