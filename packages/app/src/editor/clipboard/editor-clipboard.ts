import { GapCursor } from '@tiptap/pm/gapcursor';
import { Fragment, type ResolvedPos, Slice } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorProps, EditorView } from '@tiptap/pm/view';
import { positionOutsideSelfClosingComponent } from '../extensions/self-closing-component-selection.ts';
import { isShownSelection } from '../selection/place-caret.ts';
import { sliceContainsClipboardOmitted, standsInOmitted } from './comment-scrub.ts';
import { createCopyCutHandler } from './handle-copy.ts';
import {
  canLinkSelection,
  codeAsWords,
  createHandleDrop,
  createHandlePaste,
  type LinkToOwnPage,
} from './handle-paste.ts';
import { takeHiddenWordsInFields } from './hidden-fields.ts';
import { linksForOtherApps } from './links-for-other-apps.ts';
import { detectLoneTrustedUrl } from './lone-url.ts';
import { createClipboardMarkdownManager } from './markdown.ts';
import { sliceAsMarked, withoutStoredWords } from './marked-source.ts';
import { watchClipboardCopies } from './own-clipboard-text.ts';
import {
  codeOfOneBlock,
  createClipboardHtmlSerializer,
  createClipboardTextSerializer,
  projectComponentCopySlice,
} from './serialize.ts';
import { installShiftTracker } from './shift-tracker.ts';
import { withoutTouchedHeadings } from './touched-headings.ts';
import type { UserMentionNameResolver } from './user-mention-clipboard.ts';

type EditorClipboardProps = Pick<
  EditorProps,
  | 'clipboardTextParser'
  | 'clipboardTextSerializer'
  | 'clipboardSerializer'
  | 'handlePaste'
  | 'handleDrop'
  | 'handleDOMEvents'
  | 'transformCopied'
>;

export interface EditorClipboard {
  readonly attach: (view: EditorView) => void;
  readonly editorProps: EditorClipboardProps;
}

function gapThatTakesBlocks(view: EditorView, $point: ResolvedPos): GapCursor {
  const gap = new GapCursor($point);
  const { name } = $point.parent.type;
  const isBeforeItemWords = name === 'listItem' && $point.index() === 0;
  const isBetweenTableParts = name === 'table' || name === 'tableRow';
  if (!isBeforeItemWords && !isBetweenTableParts && isShownSelection(view, gap)) return gap;
  return gapThatTakesBlocks(view, $point.doc.resolve($point.before()));
}

function isOverSelection(view: EditorView, { clientX }: DragEvent, pos: number): boolean {
  const { from, to } = view.state.selection;
  const start = view.domAtPos(from);
  const end = view.domAtPos(to);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  const line = view.coordsAtPos(pos);
  const middle = (line.top + line.bottom) / 2;
  return [...range.getClientRects()].some(
    ({ left, right, top, bottom }) =>
      left <= clientX && clientX <= right && top <= middle && middle <= bottom,
  );
}

function selectDropPoint(view: EditorView, event: DragEvent, href: string | null): void {
  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!hit) return;
  if (
    href &&
    !event.shiftKey &&
    canLinkSelection(view.state) &&
    isOverSelection(view, event, hit.pos)
  ) {
    return;
  }
  const { doc, tr } = view.state;
  const $point = doc.resolve(positionOutsideSelfClosingComponent(doc, hit.pos));
  const selection = $point.parent.inlineContent
    ? new TextSelection($point)
    : gapThatTakesBlocks(view, $point);
  view.dispatch(tr.setSelection(selection));
  const placed = view.state.selection;
  if (!placed.empty) {
    view.dispatch(view.state.tr.setSelection(new GapCursor(placed.$from)));
  }
  view.focus();
}

function carryCodeAsWords(view: EditorView, event: DragEvent): void {
  const { dragging } = view;
  const code = dragging && codeOfOneBlock(dragging.slice);
  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!code || !hit) return;
  const $point = view.state.doc.resolve(hit.pos);
  if (!$point.parent.inlineContent || $point.parent.content.size === 0) return;
  view.dragging = { ...dragging, slice: new Slice(codeAsWords(code, $point), 0, 0) };
}

function hasDifferentLinkTarget(slice: Slice, pasteHref: string): boolean {
  let differs = false;
  slice.content.descendants((node) => {
    if (differs) return false;
    differs = node.marks.some(({ type, attrs }) => {
      const href: unknown = attrs.href;
      return type.name === 'link' && typeof href === 'string' && href !== '' && href !== pasteHref;
    });
    return !differs;
  });
  return differs;
}

function renewingCaret<Input extends Event>(
  insert: (view: EditorView, event: Input, slice: Slice) => boolean,
) {
  return (view: EditorView, event: Input, slice: Slice): boolean => {
    const inserted = insert(view, event, slice);
    const caret = view.dom.ownerDocument.getSelection();
    // UPSTREAM(prosemirror-view@1.44.3): blocks arriving above a caret leave its DOM position as it was, and Chrome goes on typing at the old place
    if (inserted && caret?.isCollapsed) caret.collapse(caret.anchorNode, caret.anchorOffset);
    return inserted;
  };
}

export function createEditorClipboard(deps: {
  readonly resolveUserMentionName?: UserMentionNameResolver;
  readonly takePastedImageFiles?: (view: EditorView, files: readonly File[]) => boolean;
  readonly linkToOwnPage?: LinkToOwnPage;
}): EditorClipboard {
  installShiftTracker();
  takeHiddenWordsInFields();
  watchClipboardCopies();
  const mdManager = createClipboardMarkdownManager();
  let activeCopy: { view: EditorView; slice: Slice } | undefined;
  const text = createClipboardTextSerializer({ mdManager });
  const html = createClipboardHtmlSerializer({
    mdManager,
    resolveUserMentionName: deps.resolveUserMentionName,
    prepareLinks: linksForOtherApps,
    getProjectedCopySlice: (view) => (activeCopy?.view === view ? activeCopy.slice : undefined),
  });
  const { takePastedImageFiles, linkToOwnPage } = deps;
  const paste = createHandlePaste({ mdManager, takePastedImageFiles, linkToOwnPage });
  const copy = createCopyCutHandler({
    mdManager,
    resolveUserMentionName: deps.resolveUserMentionName,
    serializeComponentSelection: (view) => {
      const slice = projectComponentCopySlice(view.state.selection);
      if (!slice) return undefined;
      const previousCopy = activeCopy;
      activeCopy = { view, slice };
      try {
        const payload = view.serializeForClipboard(slice);
        const pasteHref = detectLoneTrustedUrl(payload.text);
        if (pasteHref && hasDifferentLinkTarget(payload.slice, pasteHref)) return undefined;
        return payload;
      } finally {
        activeCopy = previousCopy;
      }
    },
  });
  return {
    attach: (view) => html.setView(view),
    editorProps: {
      clipboardTextParser: (text, _context, _plain, { state }) =>
        new Slice(Fragment.from(state.schema.text(text)), 0, 0),
      clipboardTextSerializer: (copied, view) => {
        const slice = sliceAsMarked(copied);
        const { schema, selection } = view.state;
        const isHidden =
          standsInOmitted(selection.$from, selection.$to) ||
          sliceContainsClipboardOmitted(slice, schema);
        // UPSTREAM(prosemirror-view@1.44.3): an empty answer makes serializeForClipboard write the slice's raw text
        return text(slice, view) || (isHidden ? '\n' : '');
      },
      clipboardSerializer: html.serializer,
      transformCopied: (slice) =>
        withoutStoredWords(withoutTouchedHeadings(slice), (page) => mdManager.serialize(page)),
      handlePaste: renewingCaret(paste),
      handleDrop: renewingCaret(createHandleDrop({ mdManager, selectDropPoint })),
      handleDOMEvents: {
        copy: (view, event) => copy(view, event, false),
        cut: (view, event) => copy(view, event, true),
        drop: (view, event) => {
          if (
            view.dragging &&
            event.target instanceof Element &&
            event.target.closest('.tabs-strip')
          ) {
            event.preventDefault();
            return true;
          }
          if (view.dragging) {
            view.dragging = { ...view.dragging, slice: sliceAsMarked(view.dragging.slice) };
          }
          carryCodeAsWords(view, event);
          return false;
        },
      },
    },
  };
}
