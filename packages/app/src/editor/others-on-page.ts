import type { Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, PluginKey, type Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type { CollaborationCursorState } from './collaboration-cursor-overlay';
import { mayBeOpenElsewhere } from './human-presence-activity';
import { readRelativePosition } from './peer-relative-position';
import { toAbsolutePosition, ySyncPositions } from './ysync-positions';

export const collaborationCursorOverlayKey = new PluginKey<CollaborationCursorState>(
  'collaborationCursorOverlay',
);

export function isAloneOnPage(state: EditorState): boolean {
  const page = collaborationCursorOverlayKey.getState(state);
  if (!page) return true;
  const { awareness, documentPath } = page;
  return (
    [...awareness.getStates().keys()].every((id) => id === awareness.clientID) &&
    !mayBeOpenElsewhere(documentPath)
  );
}

const STILL_WRITING_MS = 10_000;

const writtenByOthersAt = new WeakMap<PmNode, number>();

function isWrittenElsewhere(tr: Transaction): boolean {
  const change: { isUndoRedoOperation?: boolean } | undefined = tr.getMeta(ySyncPluginKey);
  return change?.isUndoRedoOperation === false;
}

function blocksIn(doc: PmNode): PmNode[] {
  const blocks: PmNode[] = [];
  doc.descendants((node) => {
    blocks.push(node);
    return !node.inlineContent;
  });
  return blocks;
}

function blocksChanged(before: PmNode, after: PmNode): PmNode[] {
  const [old, now] = [before, after].map(blocksIn);
  const added = now.length - old.length;
  const gone = old.filter((block, i) => !(now[i]?.eq(block) || now[i + added]?.eq(block)));
  const come = now.filter((block, i) => !(old[i]?.eq(block) || old[i - added]?.eq(block)));
  const known = new Set(gone.map((block) => JSON.stringify(block)));
  return come.filter((block) => !known.has(JSON.stringify(block)));
}

export function noteWritingOfOthers(tr: Transaction): void {
  if (!isWrittenElsewhere(tr)) return;
  const now = performance.now();
  for (const block of blocksChanged(tr.before, tr.doc)) writtenByOthersAt.set(block, now);
}

export function lastWrittenByOthers({ doc }: EditorState, from: number, to: number): number {
  let last = 0;
  doc.nodesBetween(from, to, (node, pos) => {
    if (pos >= from) last = Math.max(last, writtenByOthersAt.get(node) ?? 0);
    return !node.inlineContent;
  });
  return performance.now() - last < STILL_WRITING_MS ? last : 0;
}

export function isSomebodyElseIn(state: EditorState, from: number, to: number): boolean {
  const awareness = collaborationCursorOverlayKey.getState(state)?.awareness;
  const sync = ySyncPositions(state);
  if (!awareness || !sync) return false;
  return [...awareness.getStates()].some(([id, { cursor }]) => {
    const head = id === awareness.clientID ? null : readRelativePosition(cursor?.head);
    const endOfItsText = head && readRelativePosition({ type: head.type, assoc: head.assoc });
    return [head, endOfItsText].some((place) => {
      const pos = place && toAbsolutePosition(sync, place);
      return pos !== null && from < pos && pos < to;
    });
  });
}
