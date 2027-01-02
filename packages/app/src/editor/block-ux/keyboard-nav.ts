import { incrementJsxArrowNodeSelectFailed } from '@inkeep/openknowledge-core/metrics/parse-health';
import type { Editor, KeyboardShortcutCommand } from '@tiptap/core';
import { Extension, isiOS, isMacOS } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Node as PMNode, ResolvedPos } from '@tiptap/pm/model';
import { AllSelection, NodeSelection, Plugin, Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection, cellAround, nextCell } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { DOCUMENT_SCROLL_HOST_SELECTOR } from '../document-scrollports.ts';
import { isLocalUserActivityOrigin } from '../extensions/autonomous-fragment-edit.ts';
import {
  isSelfClosingComponent,
  positionOutsideSelfClosingComponent,
} from '../extensions/self-closing-component-selection.ts';
import { isTabs } from '../extensions/tab-selection.ts';
import { textDirectionAt } from '../rename-focus-held-input.ts';
import { emptyBodyCaret, gapCursorAt, isShownSelection } from '../selection/place-caret.ts';
import { CELL_NODES } from '../table-cell-context.ts';

type ArrowDirection = 'up' | 'down' | 'left' | 'right';

function isBlockWithoutContentAt(doc: PMNode, pos: number): boolean {
  const node = doc.nodeAt(pos);
  return node?.isBlock === true && !node.isTextblock && node.childCount === 0;
}

function tryL0NodeSelect(editor: Editor, dir: ArrowDirection): boolean {
  const { state, view } = editor;
  const { $head, empty } = state.selection;
  if (!empty || !$head.parent.isTextblock) return false;
  if (!view.endOfTextblock(dir)) return false;

  const isForward = dir === 'down' || dir === 'right';

  let adj: ReturnType<typeof state.doc.nodeAt> | null = null;
  let adjPos = -1;
  if (isForward) {
    const afterPos = $head.after();
    if (afterPos >= state.doc.content.size) return false;
    adj = state.doc.nodeAt(afterPos);
    adjPos = afterPos;
  } else {
    const beforePos = $head.before();
    if (beforePos <= 0) return false;
    const $beforePos = state.doc.resolve(beforePos);
    adj = $beforePos.nodeBefore;
    if (!adj) return false;
    adjPos = beforePos - adj.nodeSize;
  }

  if (!adj) return false;
  if (adj.type.name !== 'jsxComponent') return false;
  if (adj.childCount !== 0) return false;
  if (!NodeSelection.isSelectable(adj)) return false;

  try {
    const sel = NodeSelection.create(state.doc, adjPos);
    editor.view.dispatch(state.tr.setSelection(sel).scrollIntoView());
    return true;
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    incrementJsxArrowNodeSelectFailed(dir);
    console.warn(
      JSON.stringify({
        event: 'jsx-component-arrow-node-select-failed',
        direction: dir,
        tier: 'L0',
        reason: err.message.slice(0, 500),
      }),
    );
    return true;
  }
}

function tryExitCompoundJsxUp(editor: Editor): boolean {
  const { state, view } = editor;
  if (!(state.selection instanceof TextSelection)) return false;
  if (!state.selection.empty) return false;
  if (!view.endOfTextblock('up')) return false;

  const $head = state.selection.$head;

  let jsxDepth = -1;
  for (let d = $head.depth - 1; d >= 1; d--) {
    if ($head.node(d).type.name === 'jsxComponent') {
      jsxDepth = d;
      break;
    }
  }
  if (jsxDepth < 0) return false;

  for (let d = $head.depth; d > jsxDepth; d--) {
    if ($head.index(d - 1) !== 0) return false;
  }

  const exitPos = $head.before(jsxDepth);

  try {
    const $exitPos = state.doc.resolve(exitPos);
    const found = shownTextCaretFrom(view, $exitPos, -1);
    if (!found) return false;
    editor.view.dispatch(state.tr.setSelection(found).scrollIntoView());
    return true;
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    incrementJsxArrowNodeSelectFailed('up');
    console.warn(
      JSON.stringify({
        event: 'jsx-component-arrow-node-select-failed',
        direction: 'up',
        tier: 'L2c',
        reason: err.message.slice(0, 500),
      }),
    );
    return true;
  }
}

function blockBeside($edge: ResolvedPos, forward: boolean): PMNode | null {
  return forward ? $edge.nodeAfter : $edge.nodeBefore;
}

function inOrBeyondNextCell($cell: ResolvedPos, direction: 1 | -1): ResolvedPos {
  const { doc, depth } = $cell;
  const $next = nextCell($cell, 'vert', direction);
  if (!$next)
    return doc.resolve(direction === 1 ? $cell.after(depth - 1) : $cell.before(depth - 1));
  const size = $next.nodeAfter?.nodeSize ?? 0;
  return doc.resolve(direction === 1 ? $next.pos + 1 : $next.pos + size - 1);
}

function shownCaretInColumn(
  view: EditorView,
  $from: ResolvedPos,
  direction: 1 | -1,
): Selection | null {
  let $at = $from;
  for (;;) {
    const caret = shownTextCaretFrom(view, $at, direction);
    const $cell = cellAround($at);
    if (!caret || !$cell) return caret;
    const end = $cell.pos + ($cell.nodeAfter?.nodeSize ?? 0);
    if (caret.head > $cell.pos && caret.head < end) return caret;
    $at = inOrBeyondNextCell($cell, direction);
  }
}

interface PlaceBesideFold {
  readonly $at: ResolvedPos;
  readonly isBehindBlock: boolean;
}

function placeBesideFold(
  view: EditorView,
  $from: ResolvedPos,
  forward: boolean,
  search: 'gap' | 'caret' | 'column',
): PlaceBesideFold | null {
  const { doc } = $from;
  let $at = $from;
  let isBehindBlock = false;
  for (;;) {
    const block = blockBeside($at, forward);
    if (block) {
      const start = forward ? $at.pos : $at.pos - block.nodeSize;
      const target =
        block.isTextblock && search !== 'gap'
          ? TextSelection.create(doc, start + 1)
          : NodeSelection.create(doc, start);
      if (!isShownSelection(view, target)) return { $at, isBehindBlock };
      if (block.isAtom || block.isTextblock) return null;
      const steps = block.childCount === 0 ? block.nodeSize : 1;
      isBehindBlock ||= block.childCount === 0;
      $at = doc.resolve(forward ? $at.pos + steps : $at.pos - steps);
      continue;
    }
    if ($at.depth === 0) return null;
    $at =
      search === 'column' && $at.parent.type.spec.tableRole?.endsWith('cell')
        ? inOrBeyondNextCell(doc.resolve($at.before()), forward ? 1 : -1)
        : doc.resolve(forward ? $at.after() : $at.before());
  }
}

function dropsMarkingBesideFold(view: EditorView, event: KeyboardEvent): boolean {
  const forward = event.key === 'ArrowRight';
  if (!forward && event.key !== 'ArrowLeft') return false;
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
  const { selection, doc } = view.state;
  if (!(selection instanceof TextSelection) || selection.empty) return false;
  const $side = forward ? selection.$to : selection.$from;
  if (!$side.parent.isTextblock) return false;
  const $edge = doc.resolve(forward ? $side.after() : $side.before());
  return placeBesideFold(view, $edge, forward, 'caret') !== null;
}

function isInRightToLeftBlock(view: EditorView, $pos: ResolvedPos): boolean {
  const block = $pos.depth > 0 ? view.nodeDOM($pos.before()) : view.dom;
  return block instanceof Element && getComputedStyle(block).direction === 'rtl';
}

function isFirefox(): boolean {
  return navigator.userAgent.includes('Firefox/');
}

function isMarkedRightToLeft(view: EditorView, $pos: ResolvedPos, by: 'letter' | 'word'): boolean {
  const isWindows = navigator.userAgent.includes('Windows');
  // UPSTREAM(firefox@162): Shift with Left or Right follows the order of the letters in right-to-left text too, by letter except on Windows and by word on a Mac.
  const followsLetters = isFirefox() && (by === 'letter' ? !isWindows : isMacOS());
  return !followsLetters && isInRightToLeftBlock(view, $pos);
}

const CALLOUTS: ReadonlySet<unknown> = new Set(['Callout', 'GFMCallout']);

function tryEnterCompoundJsx(
  editor: Editor,
  dir: ArrowDirection,
  phase: 'folded' | 'normal' = 'normal',
): boolean {
  const { state, view } = editor;
  const { selection, doc } = state;
  const isSideways = dir === 'left' || dir === 'right';
  const isTextSelection = selection instanceof TextSelection;
  const isCells = selection instanceof CellSelection;
  const isReversed =
    isSideways && !isTextSelection && !isCells && isInRightToLeftBlock(view, selection.$from);
  const forward = (dir === 'down' || dir === 'right') !== isReversed;
  let step: 1 | -1 = forward ? 1 : -1;
  const $side = forward ? selection.$to : selection.$from;
  const isText = isTextSelection && $side.parent.isTextblock;
  if (phase === 'normal' && !(isText && selection.empty)) return false;
  if (isText && isSideways && !selection.empty) return false;
  if (isText ? !view.endOfTextblock(dir) : $side.parent.inlineContent) return false;
  if (forward && isCells) return false;
  if (
    isSideways &&
    forward &&
    selection instanceof GapCursor &&
    selection.head === doc.content.size
  ) {
    let last = doc.lastChild;
    while (
      last &&
      (last.type.name === 'blockquote' ||
        last.type.name === 'list' ||
        last.type.name === 'listItem' ||
        CALLOUTS.has(last.attrs.componentName))
    ) {
      last = last.lastChild;
    }
    if (last?.type.name === 'table') return true;
  }

  try {
    let $edge = $side;
    if (isText) $edge = doc.resolve(forward ? $side.after() : $side.before());
    const isInColumn = isText && !isSideways && cellAround($side) !== null;
    const beside = blockBeside($edge, forward);
    if (isText && selection.empty && beside?.attrs.componentName === 'Tabs') {
      const body = emptyBodyCaret(view, forward ? $edge.pos : $edge.pos - beside.nodeSize);
      if (body) {
        view.dispatch(state.tr.setSelection(body).scrollIntoView());
        return true;
      }
    }
    const isEmptyBeside =
      beside?.isAtom === false && !beside.isTextblock && beside.childCount === 0;
    const gap = selection.empty || isText || isCells ? null : gapCursorAt($side);
    let isBehindBlock = false;
    if (phase === 'normal') {
      if (beside?.type.name !== 'jsxComponent' || isEmptyBeside) return false;
    } else {
      const isTakenByL0OrL2 = isText || (!isSideways && selection instanceof NodeSelection);
      if (isEmptyBeside && isTakenByL0OrL2) return false;
      const isReversedCaret =
        isText &&
        isSideways &&
        ($side.parent.content.size > 0
          ? $side.pos === (forward ? $side.start() : $side.end())
          : isInRightToLeftBlock(view, $side));
      const search = isInColumn ? 'column' : 'caret';
      let fold = placeBesideFold(view, $edge, forward, isReversedCaret ? 'gap' : search);
      if (!fold && isReversedCaret) {
        step = forward ? -1 : 1;
        const $other = doc.resolve(forward ? $side.before() : $side.after());
        fold = placeBesideFold(view, $other, !forward, 'caret');
      }
      if (!fold) {
        const $behind = forward ? selection.$from : selection.$to;
        if (!isReversed || !placeBesideFold(view, $behind, !forward, 'gap')) return false;
        const next = gap ?? Selection.findFrom($side, step);
        if (next) view.dispatch(state.tr.setSelection(next).scrollIntoView());
        return true;
      }
      ({ $at: $edge, isBehindBlock } = fold);
    }
    const collapsed = isText && !selection.empty ? TextSelection.create(doc, $side.pos) : null;
    let found: Selection | null = isBehindBlock ? gap : null;
    const shownCaretFrom = isInColumn ? shownCaretInColumn : shownTextCaretFrom;
    found ??= shownCaretFrom(view, $edge, step) ?? collapsed ?? gap;
    if (!found && !selection.empty) found = shownTextCaretFrom(view, $edge, forward ? -1 : 1);
    if (!found) return true;
    editor.view.dispatch(state.tr.setSelection(found).scrollIntoView());
    return true;
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    incrementJsxArrowNodeSelectFailed(dir);
    console.warn(
      JSON.stringify({
        event: 'jsx-component-arrow-node-select-failed',
        direction: dir,
        tier: 'L2d',
        reason: err.message.slice(0, 500),
      }),
    );
    return true;
  }
}

function tryLeaveSelfClosingComponentUp(editor: Editor): boolean {
  const { state } = editor;
  const { selection } = state;
  if (!(selection instanceof NodeSelection) || !isSelfClosingComponent(selection.node)) {
    return false;
  }
  const above = Selection.findFrom(state.doc.resolve(selection.from), -1);
  if (!above) return false;
  editor.view.dispatch(state.tr.setSelection(above).scrollIntoView());
  return true;
}

function takeOutEmptyCallout({ state, view }: Editor): boolean {
  const { $from, empty } = state.selection;
  const { isTextblock, content } = $from.parent;
  if (!empty || $from.depth < 2 || !isTextblock || content.size > 0) return false;
  const { attrs, childCount } = $from.node(-1);
  if (!CALLOUTS.has(attrs.componentName) || attrs.props.title || childCount > 1) return false;
  const start = $from.before(-1);
  const line = state.schema.nodes.paragraph.create();
  const tr = state.tr.replaceWith(start, $from.after(-1), line);
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, start + 1)).scrollIntoView());
  return true;
}

export function shownTextCaretFrom(
  view: EditorView,
  $start: ResolvedPos,
  direction: 1 | -1,
): Selection | null {
  const { doc } = $start;
  let caret = Selection.findFrom($start, direction, true);
  while (caret) {
    const isInText = positionOutsideSelfClosingComponent(doc, caret.from) === caret.from;
    if (isInText && isShownSelection(view, caret)) return caret;
    const next = direction === 1 ? caret.$from.after() : caret.$from.before();
    caret = Selection.findFrom(doc.resolve(next), direction, true);
  }
  return null;
}

function isBlockShownBetween(view: EditorView, from: number, to: number): boolean {
  let isShown = false;
  view.state.doc.nodesBetween(from, to, (node, pos) => {
    if (pos < from || pos + node.nodeSize > to) return true;
    const dom = view.nodeDOM(pos);
    isShown ||= dom instanceof Element && dom.checkVisibility();
    return false;
  });
  return isShown;
}

function caretStartingPage(view: EditorView): Selection | null {
  const caret = shownTextCaretFrom(view, view.state.doc.resolve(0), 1);
  return caret && !isBlockShownBetween(view, 0, caret.$head.before()) ? caret : null;
}

function caretEndingPage(view: EditorView): Selection | null {
  const { doc } = view.state;
  const end = doc.content.size;
  const caret = shownTextCaretFrom(view, doc.resolve(end), -1);
  return caret && !isBlockShownBetween(view, caret.$head.after(), end) ? caret : null;
}

function scrollToLastBlock(view: EditorView): void {
  const { doc } = view.state;
  const block = view.nodeDOM(doc.content.size - (doc.lastChild?.nodeSize ?? 0));
  const pane = view.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR);
  if (!(block instanceof Element) || !pane) return;
  const { top, bottom } = pane.getBoundingClientRect();
  const coveredHeight = Number.parseFloat(getComputedStyle(pane).scrollPaddingBottom);
  const end = block.getBoundingClientRect().bottom;
  if (end < top || end > bottom - coveredHeight) block.scrollIntoView({ block: 'end' });
}

function goToPageStart({ view }: Editor): boolean {
  const { doc, selection, tr } = view.state;
  const $start = doc.resolve(0);
  const isAboveFirstBlock = selection.empty && selection.head === 0;
  const place = isAboveFirstBlock
    ? selection
    : (caretStartingPage(view) ?? gapCursorAt($start) ?? shownTextCaretFrom(view, $start, 1));
  if (!place) return false;
  view.dispatch(tr.setSelection(place).scrollIntoView());
  return true;
}

function goToPageEnd({ view }: Editor): boolean {
  const { doc, selection, tr } = view.state;
  const $end = doc.resolve(doc.content.size);
  const isBehindLastBlock = selection.empty && selection.head === $end.pos;
  const place = isBehindLastBlock
    ? selection
    : (caretEndingPage(view) ?? gapCursorAt($end) ?? shownTextCaretFrom(view, $end, -1));
  if (!place) return false;
  scrollToLastBlock(view);
  view.dispatch(tr.setSelection(place).scrollIntoView());
  return true;
}

function letGoOfPage(editor: Editor, event: KeyboardEvent): boolean {
  const { view } = editor;
  const { doc, selection, tr } = view.state;
  const { key, shiftKey, altKey, ctrlKey } = event;
  const isApple = isMacOS() || isiOS();
  const isArrow = key === 'ArrowLeft' || key === 'ArrowRight';
  const movesCaret = isApple ? isArrow : !altKey && (isArrow || key === 'Home' || key === 'End');
  if (!(selection instanceof AllSelection) || shiftKey || !movesCaret) return false;
  const isWordStep = isArrow && ctrlKey && !isApple;
  const last = shownTextCaretFrom(view, doc.resolve(doc.content.size), -1);
  const leftFrom = isWordStep ? last : shownTextCaretFrom(view, doc.resolve(0), 1);
  const isReversed = leftFrom !== null && textDirectionAt(view, leftFrom.head) === 'rtl';
  const isForward = isArrow && (key === 'ArrowRight') !== isReversed;
  if (isArrow && !isForward && !isWordStep) return goToPageStart(editor);
  if (isForward || !last) return goToPageEnd(editor);
  const object = isWordStep ? last.$head.nodeBefore : null;
  const isObject = object !== null && !object.isText && NodeSelection.isSelectable(object);
  const caret = isObject ? TextSelection.create(doc, last.head - object.nodeSize) : last;
  view.dispatch(tr.setSelection(caret).scrollIntoView());
  return isObject;
}

function caretBackAt(view: EditorView, $pos: ResolvedPos): Selection {
  if ($pos.parent.inlineContent) return new TextSelection($pos);
  const block = $pos.nodeAfter ?? $pos.nodeBefore;
  const text = shownTextCaretFrom(view, $pos, $pos.nodeAfter ? 1 : -1);
  const isInBlock = text && block && Math.abs(text.head - $pos.pos) < block.nodeSize;
  return gapCursorAt($pos) ?? (isInBlock ? text : new GapCursor($pos));
}

function markingBetween(view: EditorView, $anchor: ResolvedPos, head: number): Selection {
  if (head === $anchor.pos) return caretBackAt(view, $anchor);
  return TextSelection.create($anchor.doc, $anchor.pos, head);
}

function extendToPageStart({ view }: Editor): boolean {
  const { selection, tr } = view.state;
  const { $anchor, anchor } = selection;
  const startsCell = $anchor.parentOffset === 0 && cellAround($anchor) !== null;
  if (selection instanceof AllSelection || startsCell) return false;
  if (selection.head > 0) {
    const caret = caretStartingPage(view);
    const isBelowTable = caret && cellAround(caret.$head) && !cellAround($anchor);
    const head = caret && !isBelowTable && caret.head <= anchor ? caret.head : 0;
    tr.setSelection(markingBetween(view, $anchor, head));
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

function extendToPageEnd({ view }: Editor): boolean {
  const { doc, selection, tr } = view.state;
  const { $anchor, anchor } = selection;
  if (selection.head < doc.content.size) {
    const caret = caretEndingPage(view);
    const endsInText = caret && (caret.$head.parentOffset > 0 || caret.$head.sameParent($anchor));
    const head = endsInText && caret.head >= anchor ? caret.head : doc.content.size;
    tr.setSelection(markingBetween(view, $anchor, head));
  }
  scrollToLastBlock(view);
  view.dispatch(tr.scrollIntoView());
  return true;
}

function stepBesideBlock(editor: Editor, dir: 'left' | 'right'): boolean {
  const { view } = editor;
  const { doc, selection, tr } = view.state;
  if (!(selection instanceof GapCursor)) return false;
  const { $head, head } = selection;
  const forward = (dir === 'right') !== isMarkedRightToLeft(view, $head, 'letter');
  const block = blockBeside($head, forward);
  if (!block) return true;
  const selected = NodeSelection.create(doc, forward ? head : head - block.nodeSize);
  view.dispatch(tr.setSelection(selected).scrollIntoView());
  return true;
}

function isSetApart({ isAtom, type: { spec } }: PMNode): boolean {
  return isAtom || spec.isolating === true || spec.code === true;
}

function textRightBeside($place: ResolvedPos, step: 1 | -1, $anchor = $place): ResolvedPos | null {
  let $at = $place;
  while (!$at.parent.inlineContent) {
    const block = blockBeside($at, step === 1);
    if (!block) return null;
    const distance = ($anchor.pos - $at.pos) * step;
    const holdsAnchor = distance > 0 && distance < block.nodeSize;
    if (isSetApart(block) && !holdsAnchor) return null;
    $at = $at.doc.resolve($at.pos + step);
  }
  return $at;
}

interface MarkingStep {
  readonly view: EditorView;
  readonly $anchor: ResolvedPos;
  readonly step: 1 | -1;
  readonly by: 'letter' | 'word' | 'line';
  readonly column: number | null;
}

function markingAfterStep(
  { view, $anchor, step, column }: MarkingStep,
  $next: ResolvedPos,
): Selection {
  if (($next.pos - $anchor.pos) * step > 0) return new TextSelection($anchor, $next);
  const $text = textRightBeside($next, step, $anchor) ?? $next;
  const isBackAtStart = ($text.pos - $anchor.pos) * step >= 0;
  if (isBackAtStart) return caretBackAt(view, $anchor);
  const keepsColumn = $text !== $next && column !== null;
  const $end = keepsColumn ? inColumn(view, $text, column) : $text;
  return markingBetween(view, $anchor, $end.pos);
}

function enteredTable($from: ResolvedPos, $to: ResolvedPos): number | null {
  for (let depth = $from.sharedDepth($to.pos) + 1; depth < $to.depth; depth++)
    if ($to.node(depth).type.spec.tableRole === 'table') return depth;
  return null;
}

function nextPlace(
  view: EditorView,
  $edge: ResolvedPos,
  step: 1 | -1,
  passesBlocks: boolean,
): ResolvedPos {
  const { doc, pos } = $edge;
  const size = blockBeside($edge, step === 1)?.nodeSize ?? 0;
  const text = shownTextCaretFrom(view, $edge, step);
  const isInBlock = text !== null && (text.head - pos) * step < size;
  if (!text || !(isInBlock || passesBlocks)) return doc.resolve(pos + step * size);
  const table = enteredTable($edge, text.$head);
  if (table === null) return text.$head;
  return doc.resolve(step === 1 ? text.$head.after(table) : text.$head.before(table));
}

function isStepForBrowser($from: ResolvedPos, $to: ResolvedPos): boolean {
  const inCode = $from.parent.type.spec.code === true;
  // UPSTREAM(firefox@162): Shift+Down on the last line of a block of code stays there.
  if (inCode && $to.pos > $from.pos && isFirefox()) return false;
  const depth = $from.sharedDepth($to.pos);
  const start = $from.start(depth);
  const [first, last] = [$from.pos, $to.pos].sort((a, b) => a - b);
  let meetsTitleOrTable = false;
  const look = ({ attrs, isTextblock, type }: PMNode, pos: number) => {
    if (isTextblock) return false;
    const beginsHere = pos >= first;
    meetsTitleOrTable ||= beginsHere && CALLOUTS.has(attrs.componentName);
    meetsTitleOrTable ||= type.spec.tableRole === 'table';
    return !meetsTitleOrTable;
  };
  $from.node(depth).nodesBetween(first - start, last - start, look, start);
  return !meetsTitleOrTable;
}

function isOnEdgeRow(view: EditorView, pos: number, edge: number, step: 1 | -1): boolean {
  const here = view.coordsAtPos(pos);
  if (step === -1) return view.coordsAtPos(edge).bottom > here.top + 1;
  // UPSTREAM(webkit@27.2): the end of right-to-left text has no place on the screen, so the last letter tells the row too.
  const lastRow = Math.max(view.coordsAtPos(edge).top, view.coordsAtPos(edge - 1).top);
  return lastRow < here.bottom - 1;
}

function inColumn(view: EditorView, $line: ResolvedPos, column: number): ResolvedPos {
  const line = view.nodeDOM($line.before());
  if (!(line instanceof Element)) return $line;
  const { left, right } = line.getBoundingClientRect();
  const { top, bottom } = view.coordsAtPos($line.pos);
  const place = { left: Math.min(Math.max(column, left + 1), right - 1), top: (top + bottom) / 2 };
  const pos = view.posAtCoords(place)?.pos ?? -1;
  return pos >= $line.start() && pos <= $line.end() ? $line.doc.resolve(pos) : $line;
}

function headAfterStep(
  { view, $anchor, step, by, column }: MarkingStep,
  $head: ResolvedPos,
): ResolvedPos | null {
  const { doc } = $head;
  const isForward = step === 1;
  const isInText = $head.parent.inlineContent;
  const lineEdge = isForward ? $head.end() : $head.start();
  const isAtEdge = !isInText || $head.pos === lineEdge;
  if (!isAtEdge && by !== 'line') return null;
  if (!isAtEdge && !isOnEdgeRow(view, $head.pos, lineEdge, step)) return null;
  let $edge = isInText ? doc.resolve(lineEdge + step) : $head;
  let isApart = !isInText || isSetApart($head.parent);
  while (!blockBeside($edge, isForward) || isTabs($edge.parent)) {
    if ($edge.depth === 0) return isAtEdge ? $head : null;
    if (CELL_NODES.has($edge.parent.type.name)) return null;
    isApart ||= isSetApart($edge.parent);
    $edge = doc.resolve(isForward ? $edge.after() : $edge.before());
  }
  if (!isApart && textRightBeside($edge, step)) return null;

  const isLineStep = isInText && by === 'line';
  const $next = nextPlace(view, $edge, step, isLineStep && !cellAround($head));
  if (isLineStep && isStepForBrowser($head, $next)) return null;
  const passesAnchor = ($anchor.pos - $edge.pos) * ($anchor.pos - $next.pos) < 0;
  if (passesAnchor) return null;
  const keepsColumn = isLineStep && $next.parent.inlineContent && column !== null;
  return keepsColumn ? inColumn(view, $next, column) : $next;
}

function markOn({ view, storage }: Editor, dir: ArrowDirection, by: MarkingStep['by']): boolean {
  const { doc, selection, tr } = view.state;
  const isBlock = selection instanceof NodeSelection && selection.node.isBlock;
  const isPlace = selection instanceof TextSelection || selection instanceof GapCursor;
  if (!isBlock && !isPlace) return false;
  const isReversed = by !== 'line' && isMarkedRightToLeft(view, selection.$head, by);
  const isForward = (dir === 'down' || dir === 'right') !== isReversed;
  const isTab = isBlock && isTabs(selection.$from.parent);
  if (isTab && selection.node.childCount === 0) return true;
  const inset = isTab ? 1 : 0;
  const $from = doc.resolve(selection.from + inset);
  const $to = doc.resolve(selection.to - inset);
  const [$start, $end] = isForward ? [$from, $to] : [$to, $from];
  const { $anchor, $head } = isBlock ? { $anchor: $start, $head: $end } : selection;
  const column = by === 'line' ? (storage.hardBreakArrowDown?.columnX ?? null) : null;
  const marking: MarkingStep = { view, $anchor, step: isForward ? 1 : -1, by, column };

  const $first = headAfterStep(marking, $head);
  if (!$first || $first === $head) return $first !== null;
  const { inlineContent: isText, content } = $first.parent;
  const isOnlyBesideText = isText && (by === 'word' || !$head.parent.inlineContent);
  const goesOn = isOnlyBesideText && (by === 'line' || content.size > 0);
  const readsOn = by === 'line' || isMarkedRightToLeft(view, $first, by) === isReversed;
  const $next = goesOn && readsOn ? headAfterStep({ ...marking, column: null }, $first) : $first;
  view.dispatch(tr.setSelection(markingAfterStep(marking, $next ?? $first)).scrollIntoView());
  if (!$next && storage.hardBreakArrowDown) storage.hardBreakArrowDown.awaitsArrowMove = true;
  if (goesOn && !readsOn) {
    const direction = isForward ? 'forward' : 'backward';
    const unit = by === 'word' ? 'word' : 'character';
    view.dom.ownerDocument.getSelection()?.modify('extend', direction, unit);
  }
  return $next !== null;
}

export const StartAndEndKeys = Extension.create({
  name: 'startAndEndKeys',
  priority: 50,

  addProseMirrorPlugins() {
    const handleKeyDown = (_view: EditorView, event: KeyboardEvent) =>
      letGoOfPage(this.editor, event);
    return [new Plugin({ props: { handleKeyDown } })];
  },

  addKeyboardShortcuts(): Record<string, KeyboardShortcutCommand> {
    const goToStart = () => goToPageStart(this.editor);
    const goToEnd = () => goToPageEnd(this.editor);
    const extendToStart = () => extendToPageStart(this.editor);
    const extendToEnd = () => extendToPageEnd(this.editor);
    return isMacOS() || isiOS()
      ? {
          'Mod-ArrowUp': goToStart,
          'Mod-ArrowDown': goToEnd,
          'Shift-Mod-ArrowUp': extendToStart,
          'Shift-Mod-ArrowDown': extendToEnd,
          'Shift-Home': extendToStart,
          'Shift-End': extendToEnd,
        }
      : {
          'Mod-Home': goToStart,
          'Mod-End': goToEnd,
          'Shift-Mod-Home': extendToStart,
          'Shift-Mod-End': extendToEnd,
        };
  },
});

export const KeyboardNav = Extension.create<object, { escapedInText: boolean }>({
  name: 'keyboardNav',
  priority: 50,

  addExtensions() {
    return [
      StartAndEndKeys,
      Extension.create({
        name: 'componentArrowsBeforeGapCursor',
        addKeyboardShortcuts() {
          const move = (dir: ArrowDirection) => tryEnterCompoundJsx(this.editor, dir, 'folded');
          return {
            ArrowUp: () => move('up'),
            ArrowDown: () => move('down'),
            ArrowLeft: () => move('left'),
            ArrowRight: () => move('right'),
          };
        },
        addProseMirrorPlugins() {
          const leaveToBrowser = dropsMarkingBesideFold;
          return [new Plugin({ props: { handleDOMEvents: { keydown: leaveToBrowser } } })];
        },
      }),
    ];
  },

  addStorage() {
    return { escapedInText: false };
  },

  onTransaction({ transaction }) {
    if (!isLocalUserActivityOrigin(transaction)) return;
    if (transaction.selectionSet || transaction.docChanged) this.storage.escapedInText = false;
  },

  onBlur() {
    this.storage.escapedInText = false;
  },

  addKeyboardShortcuts() {
    return {
      'Shift-ArrowLeft': ({ editor }) =>
        stepBesideBlock(editor, 'left') || markOn(editor, 'left', 'letter'),
      'Shift-ArrowRight': ({ editor }) =>
        stepBesideBlock(editor, 'right') || markOn(editor, 'right', 'letter'),
      'Ctrl-Shift-ArrowLeft': ({ editor }) => markOn(editor, 'left', 'word'),
      'Ctrl-Shift-ArrowRight': ({ editor }) => markOn(editor, 'right', 'word'),
      'Alt-Shift-ArrowLeft': ({ editor }) => markOn(editor, 'left', 'word'),
      'Alt-Shift-ArrowRight': ({ editor }) => markOn(editor, 'right', 'word'),
      'Shift-ArrowUp': ({ editor }) => markOn(editor, 'up', 'line'),
      'Shift-ArrowDown': ({ editor }) => markOn(editor, 'down', 'line'),

      Backspace: ({ editor }) => takeOutEmptyCallout(editor),
      'Mod-Backspace': ({ editor }) => takeOutEmptyCallout(editor),

      Escape: ({ editor }) => {
        const { state } = editor;
        const { selection } = state;
        const caret = selection.empty
          ? selection
          : (shownTextCaretFrom(editor.view, selection.$head, -1) ??
            shownTextCaretFrom(editor.view, selection.$head, 1));
        if (this.storage.escapedInText || !caret) return editor.commands.blur();
        if (caret !== selection) editor.view.dispatch(state.tr.setSelection(caret));
        this.storage.escapedInText = true;
        return true;
      },

      ArrowUp: ({ editor }) => {
        if (tryL0NodeSelect(editor, 'up')) return true;
        if (tryExitCompoundJsxUp(editor)) return true;
        if (tryEnterCompoundJsx(editor, 'up')) return true;
        if (tryLeaveSelfClosingComponentUp(editor)) return true;

        const { state } = editor;
        if (!(state.selection instanceof NodeSelection)) return false;

        const prevNode = state.selection.$from.nodeBefore;
        if (!prevNode) return false;

        const prevNodePos = state.selection.from - prevNode.nodeSize;
        if (!isBlockWithoutContentAt(state.doc, prevNodePos)) return false;

        try {
          const sel = NodeSelection.create(state.doc, prevNodePos);
          editor.view.dispatch(state.tr.setSelection(sel).scrollIntoView());
          return true;
        } catch (err) {
          if (!(err instanceof RangeError)) throw err;
          incrementJsxArrowNodeSelectFailed('up');
          console.warn(
            JSON.stringify({
              event: 'jsx-component-arrow-node-select-failed',
              direction: 'up',
              tier: 'L2',
              reason: err.message.slice(0, 500),
            }),
          );
          return false;
        }
      },

      ArrowDown: ({ editor }) => {
        if (tryL0NodeSelect(editor, 'down')) return true;
        if (tryEnterCompoundJsx(editor, 'down')) return true;

        const { state } = editor;
        if (!(state.selection instanceof NodeSelection)) return false;

        const pos = state.selection.from;
        const nodeSize = state.selection.node.nodeSize;
        const nextPos = pos + nodeSize;

        if (nextPos >= state.doc.content.size) return false;
        if (!isBlockWithoutContentAt(state.doc, nextPos)) return false;

        try {
          const sel = NodeSelection.create(state.doc, nextPos);
          editor.view.dispatch(state.tr.setSelection(sel).scrollIntoView());
          return true;
        } catch (err) {
          if (!(err instanceof RangeError)) throw err;
          incrementJsxArrowNodeSelectFailed('down');
          console.warn(
            JSON.stringify({
              event: 'jsx-component-arrow-node-select-failed',
              direction: 'down',
              tier: 'L2',
              reason: err.message.slice(0, 500),
            }),
          );
          return false;
        }
      },

      ArrowLeft: ({ editor }) =>
        tryL0NodeSelect(editor, 'left') || tryEnterCompoundJsx(editor, 'left'),

      ArrowRight: ({ editor }) =>
        tryL0NodeSelect(editor, 'right') || tryEnterCompoundJsx(editor, 'right'),

      Enter: ({ editor }) => {
        const { state } = editor;
        if (!(state.selection instanceof TextSelection)) return false;
        if (!state.selection.empty) return false;

        const $from = state.selection.$from;

        const parentNode = $from.parent;
        if (parentNode.type.name !== 'paragraph' || parentNode.textContent !== '') return false;

        if ($from.depth < 2) return false;

        let componentDepth = -1;
        for (let d = $from.depth - 1; d >= 1; d--) {
          if ($from.node(d).type.name === 'jsxComponent') {
            componentDepth = d;
            break;
          }
        }
        if (componentDepth < 0) return false;

        const componentNode = $from.node(componentDepth);
        const paragraphIndex = $from.index(componentDepth);
        if (paragraphIndex !== componentNode.childCount - 1) return false;

        const insertPos = $from.after(componentDepth);
        if (insertPos > state.doc.content.size) return false;

        const tr = state.tr;
        const emptyParaFrom = $from.before($from.depth);
        const emptyParaTo = $from.after($from.depth);
        tr.delete(emptyParaFrom, emptyParaTo);

        const adjustedInsertPos = insertPos - (emptyParaTo - emptyParaFrom);
        const newPara = state.schema.nodes.paragraph.create();
        tr.insert(adjustedInsertPos, newPara);

        const cursorPos = adjustedInsertPos + 1;
        tr.setSelection(TextSelection.create(tr.doc, cursorPos));
        editor.view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
  },
});
