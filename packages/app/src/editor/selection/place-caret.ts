import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import { NodeSelection, Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { Mapping } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { CELL_NODES } from '../table-cell-context.ts';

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

export function selectAnew(view: EditorView): void {
  if (!view.hasFocus()) return;
  // UPSTREAM(prosemirror-view@1.44.3): focus() leaves a selection alone that reads the same, and WebKit goes on typing where that one was last visible.
  view.dom.ownerDocument.getSelection()?.removeAllRanges();
  view.focus();
}

export function isInHiddenPart(view: EditorView, node: Node | null): boolean {
  return view.dom.contains(elementOf(node)?.closest('[aria-hidden="true"]') ?? null);
}

export function isShown(view: EditorView, dom: Node | null): boolean {
  return !isInHiddenPart(view, dom) && (elementOf(dom)?.checkVisibility() ?? false);
}

export function isShownAt(view: EditorView, pos: number): boolean {
  return isShown(view, view.domAtPos(pos).node);
}

export function isShownSelection(view: EditorView, selection: Selection): boolean {
  return selection instanceof NodeSelection
    ? isShown(view, view.nodeDOM(selection.from))
    : isShownAt(view, selection.from);
}

export function emptyBodyCaret(view: EditorView, pos: number): GapCursor | null {
  const root = view.nodeDOM(pos);
  if (!(root instanceof HTMLElement) || !view.editable) return null;
  for (const body of root.querySelectorAll('[data-empty-body]')) {
    if (!isShown(view, body)) continue;
    const $inside = view.state.doc.resolve(view.posAtDOM(body, 0));
    if ($inside.parent.type.name !== 'jsxComponent' || $inside.parent.childCount) continue;
    const tab = $inside.parent.attrs.componentName === 'Tab' && $inside.depth > 1;
    if ($inside.before() === pos || (tab && $inside.before(-1) === pos))
      return gapCursorAt($inside);
  }
  return null;
}

export function moveCaretIntoNode(view: EditorView, pos: number, nodeSize: number): boolean {
  const { doc } = view.state;
  const gap = emptyBodyCaret(view, pos);
  if (gap) {
    view.dispatch(view.state.tr.setSelection(gap).scrollIntoView());
    return true;
  }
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

export function caretOnLineBelow(tr: Transaction, end: number): Selection | null {
  const $end = tr.doc.resolve(end);
  const { parent } = $end;
  const caret = caretAfterBlock($end);
  const goesOn = caret instanceof TextSelection && caret.from > end;
  const next = $end.nodeAfter;
  const hasFreeLine = next?.type.name === 'paragraph' && next.content.size === 0;
  if (!goesOn || hasFreeLine || CELL_NODES.has(parent.type.name)) return caret;
  tr.insert(end, parent.type.schema.nodes.paragraph.create());
  return TextSelection.create(tr.doc, end + 1);
}

export function moveCaretToLineBelow(view: EditorView, end: number): boolean {
  const { tr } = view.state;
  const caret = caretOnLineBelow(tr, end);
  if (!caret) return false;
  view.dispatch(tr.setSelection(caret).scrollIntoView());
  return true;
}

interface PastedRange {
  readonly from: number;
  readonly to: number;
}

function endOfPastedBlocks(doc: ProseMirrorNode, pasted: PastedRange) {
  let $end = doc.resolve(pasted.to);
  while ($end.depth > 0 && $end.parentOffset === 0) $end = doc.resolve($end.before());
  let pos = $end.pos;
  let last = $end.nodeBefore;
  while (last && !last.isAtom) {
    const isPastedWhole = pos - last.nodeSize >= pasted.from;
    if (isPastedWhole && last.type.spec.isolating) break;
    pos -= 1;
    if (last.isTextblock) return { pos, insideTextblock: true };
    last = last.lastChild;
  }
  return { pos, insideTextblock: false };
}

function rangeOfPastedBlocks(tr: Transaction, replaced: Selection): PastedRange | null {
  const [{ $from, $to }, ...rest] = replaced.ranges;
  if (!rest.length) return tr.changedRange();
  if (!(replaced instanceof TextSelection)) return null;
  return { from: tr.mapping.map($from.pos, -1), to: tr.mapping.map($to.pos) };
}

export function placeCaretBehindPastedBlocks(
  tr: Transaction,
  replaced: Selection,
  pasted = rangeOfPastedBlocks(tr, replaced),
): Transaction {
  if (!pasted) return tr;
  const { pos, insideTextblock } = endOfPastedBlocks(tr.doc, pasted);
  if (insideTextblock) return tr.setSelection(TextSelection.create(tr.doc, pos));
  const { $to } = replaced;
  const endsInFrontOfLine = !replaced.empty && $to.parentOffset === 0;
  const isAtLineEdge = $to.parent.isTextblock && ($to.pos === $to.end() || endsInFrontOfLine);
  const isOverBlock = replaced instanceof NodeSelection && replaced.node.isBlock;
  const needsLine = isAtLineEdge || isOverBlock;
  const caret = needsLine ? caretOnLineBelow(tr, pos) : caretAfterBlock(tr.doc.resolve(pos));
  return tr.setSelection(caret ?? Selection.near(tr.doc.resolve(pos), -1));
}

export function placeCaretOnLineBelowPicture(tr: Transaction): void {
  const inserted = tr.changedRange();
  const caret = inserted && caretOnLineBelow(tr, endOfPastedBlocks(tr.doc, inserted).pos);
  if (caret) tr.setSelection(caret);
}
