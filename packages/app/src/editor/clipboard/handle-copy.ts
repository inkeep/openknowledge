import type { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Fragment, type Schema, Slice } from '@tiptap/pm/model';
import { NodeSelection, type Selection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { caretInFirstClearedCell } from '../table-cell-context.ts';
import {
  OK_INTERNAL_CLIPBOARD_MIME,
  OK_INTERNAL_TEXT_MIME,
  sliceContainsClipboardOmitted,
  standsInOmitted,
} from './comment-scrub.ts';
import { logSerializeFail } from './instrument.ts';
import { partAtLineEnds } from './line-ends.ts';
import {
  createClipboardTextSerializer,
  numberedAsOnPage,
  sliceToDocJson,
  sliceToMarkdown,
  stripEnclosingMarkerWrappers,
  wrapAsTableFragment,
} from './serialize.ts';
import { withoutTouchedHeadings } from './touched-headings.ts';
import {
  sliceContainsUserMention,
  type UserMentionNameResolver,
} from './user-mention-clipboard.ts';
import { visibleBlocks } from './visible-text.ts';

interface CopyCutHandlerDeps {
  mdManager: MarkdownManager;
  resolveUserMentionName?: UserMentionNameResolver;
  serializeComponentSelection?: (
    view: EditorView,
  ) => ReturnType<EditorView['serializeForClipboard']> | undefined;
}

function standingAlone({ $from }: Selection, slice: Slice, schema: Schema): Slice {
  switch (slice.content.firstChild?.type.name) {
    case 'listItem':
      return new Slice(
        Fragment.from(numberedAsOnPage($from.parent.copy(slice.content), $from.index())),
        0,
        0,
      );
    case 'tableRow':
      return new Slice(wrapAsTableFragment(slice.content, schema), 0, 0);
    default:
      return slice;
  }
}

export function createCopyCutHandler(deps: CopyCutHandlerDeps) {
  const serializeText = createClipboardTextSerializer(deps);
  return (view: EditorView, event: ClipboardEvent, isCut: boolean): boolean => {
    try {
      const { selection, schema } = view.state;
      if (selection.empty) return false;
      const data = event.clipboardData;
      if (!data) return false;
      const isWholeItem =
        view.editable &&
        selection instanceof NodeSelection &&
        selection.node.type.name === 'listItem';
      const selected = withoutTouchedHeadings(selection.content());
      const slice = isWholeItem ? standingAlone(selection, selected, schema) : selected;
      const carriesUserMention =
        deps.resolveUserMentionName !== undefined && sliceContainsUserMention(slice);
      const isOutOfNote = standsInOmitted(selection.$from, selection.$to);
      const carriesInternal =
        carriesUserMention || isOutOfNote || sliceContainsClipboardOmitted(slice, schema);
      const projected =
        !carriesInternal && view.editable ? deps.serializeComponentSelection?.(view) : undefined;
      const cutsCells = isCut && view.editable && selection instanceof CellSelection;
      if (!carriesInternal && !projected && !isWholeItem && !cutsCells) return false;

      const { dom, text: nativeText } = projected ?? view.serializeForClipboard(slice);
      const text = carriesInternal ? serializeText(slice, view) : nativeText;

      event.preventDefault();
      data.clearData();
      data.setData('text/html', dom.innerHTML);
      data.setData('text/plain', text);

      if (isOutOfNote || (carriesInternal && !(selection instanceof CellSelection))) {
        const internalSlice = stripEnclosingMarkerWrappers(
          standingAlone(selection, slice, schema),
          view.state,
        );
        const { piece, ends } = partAtLineEnds(internalSlice);
        const markdown = sliceToMarkdown(piece, schema, deps.mdManager);
        data.setData(
          OK_INTERNAL_CLIPBOARD_MIME,
          isOutOfNote ? ends.before + markdown + ends.behind : markdown,
        );
        if (isOutOfNote && !sliceContainsClipboardOmitted(internalSlice, schema)) {
          const copied = sliceToDocJson(internalSlice, schema);
          data.setData(
            OK_INTERNAL_TEXT_MIME,
            visibleBlocks(schema.nodeFromJSON(copied))
              .map((block) => (typeof block === 'string' ? block : block.join('\t')))
              .join(selection instanceof CellSelection ? '\n' : '\n\n'),
          );
        }
      }

      if (isCut && view.editable) {
        const transaction = view.state.tr.deleteSelection().scrollIntoView();
        if (cutsCells) transaction.setSelection(caretInFirstClearedCell(selection, transaction, 0));
        if (!carriesInternal) transaction.setMeta('uiEvent', 'cut');
        view.dispatch(transaction);
      }
      return true;
    } catch (err) {
      logSerializeFail({
        view: 'wysiwyg',
        kind: 'html',
        reason: `copy-intercept:${(err as Error)?.message ?? 'unknown'}`,
      });
      return false;
    }
  };
}
