import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import { NodeSelection, Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { Mapping } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';

export function insertParagraphAt(view: EditorView, pos: number): boolean {
  const paragraph = view.state.schema.nodes.paragraph?.create();
  if (!paragraph) return false;
  const tr = view.state.tr.insert(pos, paragraph);
  if (tr.doc.content.size === view.state.doc.content.size) return false;
  tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function moveCaretAfterNode(view: EditorView, pos: number, nodeSize: number): boolean {
  const { doc } = view.state;
  const forward = Selection.findFrom(doc.resolve(pos + nodeSize), 1, true);
  if (!forward) return false;
  view.dispatch(view.state.tr.setSelection(forward).scrollIntoView());
  return true;
}

function elementOf(node: Node | null): Element | null {
  return node instanceof Element ? node : (node?.parentElement ?? null);
}

export function isInHiddenPart(view: EditorView, node: Node | null): boolean {
  return view.dom.contains(elementOf(node)?.closest('[aria-hidden="true"]') ?? null);
}

export function isShownSelection(view: EditorView, selection: Selection): boolean {
  const dom =
    selection instanceof NodeSelection
      ? view.nodeDOM(selection.from)
      : view.domAtPos(selection.from).node;
  return !isInHiddenPart(view, dom) && (elementOf(dom)?.checkVisibility() ?? false);
}

export function moveCaretIntoNode(view: EditorView, pos: number, nodeSize: number): boolean {
  const { doc } = view.state;
  let $from = doc.resolve(pos + 1);
  for (;;) {
    const caret = Selection.findFrom($from, 1, true);
    if (!caret || caret.from >= pos + nodeSize) return false;
    if (isShownSelection(view, caret)) {
      view.dispatch(view.state.tr.setSelection(caret).scrollIntoView());
      return true;
    }
    $from = doc.resolve(caret.$from.after());
  }
}

export function gapCursorAt($pos: ResolvedPos): GapCursor | null {
  const probe = new GapCursor($pos).map($pos.doc, new Mapping());
  return probe instanceof GapCursor ? probe : null;
}

export function placeGapCursorAfterNode(view: EditorView, pos: number, nodeSize: number): boolean {
  const gap = gapCursorAt(view.state.doc.resolve(pos + nodeSize));
  if (!gap) return false;
  view.dispatch(view.state.tr.setSelection(gap).scrollIntoView());
  return true;
}

export function caretAfterBlock($afterBlock: ResolvedPos): Selection | null {
  const { doc } = $afterBlock;
  let $pos = $afterBlock;
  for (;;) {
    const gap = gapCursorAt($pos);
    if (gap) return gap;
    const next = $pos.nodeAfter;
    if (next?.isTextblock) return TextSelection.create(doc, $pos.pos + 1);
    const intoContainer = next !== null && !next.isAtom && !next.type.spec.isolating;
    const outOfParent = next === null && $pos.depth > 0;
    if (intoContainer) {
      $pos = doc.resolve($pos.pos + 1);
    } else if (outOfParent) {
      $pos = doc.resolve($pos.after());
    } else {
      return Selection.findFrom($afterBlock, -1, true);
    }
  }
}

export function caretBehindPastedBlocks(
  doc: ProseMirrorNode,
  pasted: { readonly from: number; readonly to: number },
): Selection {
  let $end = doc.resolve(pasted.to);
  while ($end.depth > 0 && $end.parentOffset === 0) $end = doc.resolve($end.before());
  let pos = $end.pos;
  let last = $end.nodeBefore;
  while (last && !last.isAtom) {
    const isPastedWhole = pos - last.nodeSize >= pasted.from;
    if (isPastedWhole && last.type.spec.isolating) break;
    pos -= 1;
    if (last.isTextblock) return TextSelection.create(doc, pos);
    last = last.lastChild;
  }
  const $lastBlockEnd = doc.resolve(pos);
  return caretAfterBlock($lastBlockEnd) ?? Selection.near($lastBlockEnd, -1);
}

export function placeCaretBehindPastedBlocks(tr: Transaction, replaced: Selection): void {
  const pasted = replaced.ranges.length === 1 ? tr.changedRange() : null;
  if (pasted) tr.setSelection(caretBehindPastedBlocks(tr.doc, pasted));
}
