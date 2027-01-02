import { commands, type Editor, Extension } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { Fragment, type Node, type ResolvedPos, Slice } from '@tiptap/pm/model';
import {
  NodeSelection,
  Plugin,
  Selection,
  SelectionRange,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import type { Mappable } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { lastInputWasKeyboard } from '@/lib/input-modality';
import { revealEditorTarget } from '../reveal-editor-target';
import { gapCursorAt, isShownAt, selectAnew } from '../selection/place-caret';
import { caretInFirstClearedCell } from '../table-cell-context';
import { isOwnUndoRedo } from './autonomous-fragment-edit';

interface TabSelectionStorage {
  isInUse: boolean;
}

declare module '@tiptap/core' {
  interface Storage {
    tabSelection?: TabSelectionStorage;
  }
}

export function isTabs({ type, attrs }: Node): boolean {
  return type.name === 'jsxComponent' && attrs.componentName === 'Tabs';
}

function panelDepths($pos: ResolvedPos, shared: number): number[] {
  const panels: number[] = [];
  for (let depth = $pos.depth - 1; depth > shared; depth--) {
    if (isTabs($pos.node(depth))) panels.push(depth + 1);
  }
  return panels;
}

export function isInTabs($pos: ResolvedPos): boolean {
  return panelDepths($pos, 0).length > 0;
}

function pieceBetween($from: ResolvedPos, $to: ResolvedPos): SelectionRange {
  const { doc } = $from;
  while ($from.pos < $to.pos && !$from.parent.inlineContent && $from.pos === $from.end()) {
    $from = doc.resolve($from.after());
  }
  while ($from.pos < $to.pos && !$to.parent.inlineContent && $to.pos === $to.start()) {
    $to = doc.resolve($to.before());
  }
  return new SelectionRange($from, $to);
}

function withValidStart(content: Fragment, open: number): Fragment {
  const first = content.firstChild;
  if (!first || open === 0) return content;
  const inside = withValidStart(first.content, open - 1);
  const missing = first.type.contentMatch.fillBefore(inside) ?? Fragment.empty;
  return content.replaceChild(0, first.copy(missing.append(inside)));
}

function withFirstLineApart([first, ...later]: SelectionRange[]): SelectionRange[] {
  const { $from, $to } = first;
  if (!$from.parent.inlineContent) return [first, ...later];
  const line = new SelectionRange($from, $from.doc.resolve($from.end()));
  const below = pieceBetween($from.doc.resolve($from.after()), $to);
  return below.$from.pos < below.$to.pos ? [line, below, ...later] : [line, ...later];
}

function withLastLineApart(ranges: SelectionRange[]): SelectionRange[] {
  const { $from, $to } = ranges[ranges.length - 1];
  const line = new SelectionRange($to.doc.resolve($to.start()), $to);
  const above = pieceBetween($from, $to.doc.resolve($to.before()));
  return [...ranges.slice(0, -1), ...(above.$from.pos < above.$to.pos ? [above] : []), line];
}

function isLastLineOfTab($end: ResolvedPos, tab: number): boolean {
  let isLast = true;
  $end.doc.slice($end.after(), $end.end(tab)).content.descendants((node) => {
    isLast &&= !node.isTextblock;
    return !isTabs(node);
  });
  return isLast;
}

class BlockEdgeSelection extends TextSelection {
  override map(doc: Node, mapping: Mappable): Selection {
    const anchor = mapping.mapResult(this.anchor);
    const head = mapping.mapResult(this.head);
    if (anchor.deletedAcross || head.deletedAcross || anchor.pos === head.pos)
      return super.map(doc, mapping);
    return new BlockEdgeSelection(doc.resolve(anchor.pos), doc.resolve(head.pos));
  }
}

export class TabSelection extends BlockEdgeSelection {
  readonly pieces: readonly SelectionRange[];
  private readonly goesOnAtEnd: boolean;
  private readonly startsOfEndTabs: readonly number[];

  constructor(
    { $anchor, $head }: TextSelection,
    pieces: SelectionRange[],
    ranges: SelectionRange[],
    goesOnAtEnd: boolean,
    startsOfEndTabs: number[],
  ) {
    super($anchor, $head);
    this.pieces = pieces;
    this.ranges = ranges;
    this.goesOnAtEnd = goesOnAtEnd;
    this.startsOfEndTabs = startsOfEndTabs;
  }

  giveEmptiedTabsALine(tr: Transaction, start = 0): void {
    const { storedMarks } = tr;
    const line = tr.doc.type.schema.nodes.paragraph.create();
    for (const startOfTab of this.startsOfEndTabs) {
      const $tab = tr.doc.resolve(tr.mapping.slice(start).map(startOfTab, -1));
      if (!$tab.parent.childCount && $tab.parent.canReplaceWith(0, 0, line.type))
        tr.insert($tab.pos, line).setStoredMarks(storedMarks);
    }
  }

  goOnAfterDelete(tr: Transaction, start: number): void {
    this.giveEmptiedTabsALine(tr, start);
    const { doc, storedMarks } = tr;
    const place = tr.mapping.slice(start).map(this.goesOnAtEnd ? this.to : this.from, -1);
    const $place = doc.resolve(place);
    const isAtOnlyLine = $place.parent.childCount === 1 && $place.nodeAfter?.isTextblock;
    const caret = $place.parent.inlineContent
      ? new TextSelection($place)
      : (gapCursorAt($place) ?? Selection.near($place, this.goesOnAtEnd || isAtOnlyLine ? 1 : -1));
    tr.setSelection(caret).setStoredMarks(storedMarks);
  }

  override replace(tr: Transaction, content = Slice.empty) {
    const start = tr.steps.length;
    super.replace(tr, content);
    if (!content.size) {
      this.goOnAfterDelete(tr, start);
      return;
    }
    this.giveEmptiedTabsALine(tr, start);
    const end = tr.mapping.slice(start).map(this.ranges[0].$to.pos);
    if (tr.selection.from > end) tr.setSelection(Selection.near(tr.doc.resolve(end), -1));
  }

  override replaceWith(tr: Transaction, node: Node) {
    if (!node.isInline) {
      this.replace(tr, new Slice(Fragment.from(node), 0, 0));
      return;
    }
    const start = tr.steps.length;
    super.replaceWith(tr, node);
    this.giveEmptiedTabsALine(tr, start);
  }

  override content(): Slice {
    return this.pieces
      .map(({ $from, $to }) => $from.doc.slice($from.pos, $to.pos))
      .reduce(
        (left, { content, openStart, openEnd }) =>
          new Slice(
            left.content.append(withValidStart(content, openStart)),
            left.openStart,
            openEnd,
          ),
      );
  }

  override get $to(): ResolvedPos {
    return this.$anchor.max(this.$head);
  }
}

function sharedDepthWith($end: ResolvedPos, ends: readonly ResolvedPos[]): number {
  return Math.max(...ends.map(({ pos }) => $end.sharedDepth(pos)));
}

function entersAnotherTab($end: ResolvedPos, ends: readonly ResolvedPos[]): boolean {
  return panelDepths($end, sharedDepthWith($end, ends) - 1).length > 0;
}

function entersIsolatedBlock($end: ResolvedPos, ends: readonly ResolvedPos[]): boolean {
  for (let depth = $end.depth; depth > sharedDepthWith($end, ends); depth--) {
    const { isolating, code } = $end.node(depth).type.spec;
    if (isolating || code) return true;
  }
  return false;
}

function leavesOutBlock($end: ResolvedPos, $text: ResolvedPos): boolean {
  const levelsBetween = $text.depth - $text.sharedDepth($end.pos);
  return Math.abs($end.pos - $text.pos) > levelsBetween;
}

function isOutOfSight(view: EditorView, { depth, doc, pos }: ResolvedPos): boolean {
  return depth > 0 && doc === view.state.doc && !isShownAt(view, pos);
}

function shownEnd(
  view: EditorView,
  $end: ResolvedPos,
  $other: ResolvedPos,
  goesBack = $end.pos > $other.pos,
): ResolvedPos {
  const { doc } = $end;
  const isBehind = $end.pos > $other.pos;
  const shared = $end.sharedDepth($other.pos);
  if (isTabs($end.node(shared)) && $other.depth > shared) {
    return doc.resolve(isBehind ? $other.end(shared + 1) : $other.start(shared + 1));
  }
  let $shown = $end;
  while (isTabs($shown.parent) || isOutOfSight(view, $shown))
    $shown = doc.resolve(goesBack ? $shown.before() : $shown.after());
  return $shown;
}

function outsideBlocksNotPressed(
  view: EditorView,
  $pos: ResolvedPos,
  clientY: number,
): ResolvedPos {
  const { doc } = $pos;
  for (let depth = 1; depth <= $pos.depth; depth++) {
    const block = view.nodeDOM($pos.before(depth));
    if (!(block instanceof Element)) return $pos;
    const { top, bottom } = block.getBoundingClientRect();
    if (clientY < top) return doc.resolve($pos.before(depth));
    if (clientY > bottom) return doc.resolve($pos.after(depth));
  }
  return $pos;
}

export function caretBetweenBlocks(
  view: EditorView,
  $pos: ResolvedPos,
  clientY: number,
): Selection | null {
  const $gap = outsideBlocksNotPressed(view, $pos, clientY);
  if (!view.editable || $gap.parent.inlineContent || isOutOfSight(view, $gap)) return null;
  if ($pos.parent.inlineContent && !isOutOfSight(view, $pos)) return null;
  const linesBeside = [-1, 1]
    .map((direction) => Selection.findFrom($gap, direction, true))
    .filter((line) => line !== null)
    .filter(({ $head }) => !leavesOutBlock($gap, $head) && !isOutOfSight(view, $head));
  if (linesBeside.length === 2) return null;
  const { parent, doc } = $gap;
  const { paragraph } = doc.type.schema.nodes;
  const takesLine = parent.canReplaceWith($gap.index(), $gap.index(), paragraph);
  return gapCursorAt($gap) ?? linesBeside[0] ?? (takesLine ? new GapCursor($gap) : null);
}

function holdsTabs({ $from, $to }: Selection): boolean {
  let holds = false;
  $from.doc.nodesBetween($from.pos, $to.pos, (node) => {
    holds ||= isTabs(node);
    return !holds;
  });
  return holds;
}

function selectionOfShownPieces(selection: TextSelection): TabSelection | null {
  const { $from, $to } = selection;
  const { doc } = $from;
  const shared = $from.sharedDepth($to.pos);
  const start = panelDepths($from, shared);
  const end = panelDepths($to, shared).reverse();
  const startsInLine = $from.parent.inlineContent;
  const endsInLine = $to.parent.inlineContent;
  const goesOnAtEnd = !start.length && !startsInLine && (endsInLine || end.length > 0);
  if (!start.length && !end.length) {
    if ((startsInLine && endsInLine) || !holdsTabs(selection)) return null;
    const whole = [new SelectionRange($from, $to)];
    const ranges = goesOnAtEnd ? withLastLineApart(whole) : whole;
    return new TabSelection(selection, whole, ranges, goesOnAtEnd, []);
  }

  const pieces: SelectionRange[] = [];
  let from = $from;
  for (const depth of start) {
    pieces.push(pieceBetween(from, doc.resolve($from.end(depth))));
    from = doc.resolve($from.after(depth - 1));
  }
  for (const depth of end) {
    pieces.push(pieceBetween(from, doc.resolve($to.before(depth - 1))));
    from = doc.resolve($to.start(depth));
  }
  pieces.push(pieceBetween(from, $to));

  const ranges = withFirstLineApart(pieces);
  const keepsLastLine =
    endsInLine && (goesOnAtEnd || end.slice(-1).some((tab) => isLastLineOfTab($to, tab)));
  return new TabSelection(
    selection,
    pieces,
    keepsLastLine ? withLastLineApart(ranges) : ranges,
    goesOnAtEnd,
    [
      ...start.slice(0, 1).map((depth) => $from.start(depth)),
      ...end.slice(-1).map((depth) => $to.start(depth)),
    ],
  );
}

function tabSelection(): Plugin {
  let pressedY = 0;
  let pressOrRelease: MouseEvent | undefined;
  return new Plugin({
    props: {
      handleDOMEvents: {
        mousedown: (_view, event) => {
          pressedY = event.clientY;
          pressOrRelease = event;
        },
        mouseup: (_view, event) => {
          pressOrRelease = event;
        },
      },
      createSelectionBetween(view, $anchor, $head) {
        if ($anchor.pos === $head.pos)
          return pressOrRelease?.eventPhase ? caretBetweenBlocks(view, $head, pressedY) : null;
        const { doc, selection } = view.state;
        const isRestored = $head.doc !== doc;
        const isStep = !isRestored && lastInputWasKeyboard();
        const goesBack = isStep ? $head.pos < selection.head : undefined;
        const { $anchor: $began } = selection;
        if (isStep && selection instanceof TextSelection && !$began.parent.inlineContent) {
          const $last = shownEnd(view, $head, $began, goesBack);
          return $last.pos === $began.pos ? gapCursorAt($began) : new TextSelection($began, $last);
        }
        const $end = shownEnd(view, $head, $anchor, goesBack);
        const $start = shownEnd(view, $anchor, $end);
        const text = TextSelection.between($start, $end);
        const staysBesideBlock = ($place: ResolvedPos, $text: ResolvedPos, isMoved: boolean) =>
          entersAnotherTab($text, [$start, $end]) ||
          isOutOfSight(view, $text) ||
          ((isMoved || isRestored) &&
            (leavesOutBlock($place, $text) || entersIsolatedBlock($text, [$start, $end])));
        const isBesideBlock =
          staysBesideBlock($start, text.$anchor, $start !== $anchor) ||
          staysBesideBlock($end, text.$head, $end !== $head);
        if (isBesideBlock) return new TextSelection($start, $end);
        return $start === $anchor && $end === $head ? null : text;
      },
    },

    appendTransaction(_transactions, _old, { selection, tr }) {
      if (
        !(selection instanceof TextSelection) ||
        selection.empty ||
        selection instanceof TabSelection ||
        (selection.$from.parent.inlineContent && selection.$from.sameParent(selection.$to))
      )
        return null;
      const shown = selectionOfShownPieces(selection);
      if (shown) return tr.setSelection(shown);
      const { $anchor, $head } = selection;
      const isInWords = $anchor.parent.inlineContent && $head.parent.inlineContent;
      if (isInWords || selection instanceof BlockEdgeSelection) return null;
      return tr.setSelection(new BlockEdgeSelection($anchor, $head));
    },
  });
}

export function isInUse({ storage }: Editor): boolean {
  return storage.tabSelection?.isInUse === true;
}

function showSelection({ view }: Editor): void {
  const { anchor, head, $anchor, $head } = view.state.selection;
  const hidden = [anchor, head]
    .map((end) => view.domAtPos(end).node)
    .filter((node) => !(node instanceof Element ? node : node.parentElement)?.checkVisibility());
  if (!hidden.length && ![$anchor, $head].some(isInTabs)) return;
  for (const node of hidden) revealEditorTarget(node, view.dom);
  if (hidden.length) selectAnew(view);
  view.dispatch(view.state.tr.scrollIntoView());
}

function showSelectedBlock({ view }: Editor): void {
  const block = view.nodeDOM(view.state.selection.from);
  if (!(block instanceof Element) || block.checkVisibility()) return;
  revealEditorTarget(block, view.dom);
}

export const TabSelectionExtension = Extension.create<object, TabSelectionStorage>({
  name: 'tabSelection',

  addStorage: () => ({ isInUse: false }),

  onFocus() {
    this.storage.isInUse = true;
  },

  onTransaction({ editor, transaction }) {
    if (!isOwnUndoRedo(transaction)) return;
    const { selection } = editor.state;
    if (selection instanceof TextSelection || selection instanceof GapCursor) showSelection(editor);
    if (selection instanceof NodeSelection) showSelectedBlock(editor);
  },

  addCommands() {
    return {
      deleteSelection: () => (props) => {
        const { tr, dispatch } = props;
        const { selection } = tr;
        const start = tr.steps.length;
        const isDeleted = commands.deleteSelection()(props);
        if (dispatch && isDeleted && selection instanceof CellSelection)
          tr.setSelection(caretInFirstClearedCell(selection, tr, start));
        if (!(selection instanceof TabSelection)) return isDeleted;
        if (dispatch && isDeleted) selection.goOnAfterDelete(tr, start);
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    return [tabSelection()];
  },
});
