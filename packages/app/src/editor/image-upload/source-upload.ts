import { isolateHistory } from '@codemirror/commands';
import { Annotation, type ChangeSpec, type Text, type TransactionSpec } from '@codemirror/state';
import {
  Decoration,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { detectFmRegion } from '@inkeep/openknowledge-core/bridge';
import { mergeDeleteSets, type UndoManager } from 'yjs';
import { takesUndo } from '@/components/text-source-collab';
import { noteUploadedAssetLinks } from '@/lib/arriving-asset-links';
import { getEditorForDoc } from '../active-editor';
import { canEditDocument } from '../document-access';
import { editorTeardownCause } from '../editor-teardown';
import { documentLineageId } from '../extensions/doc-context';
import { dropTargetsSlideDeck, sidebarDropSourceText } from '../sidebar-drop-source';
import { admitPageUpload, pickInsertShape, uploadAt } from './index';
import { markdownLinkedAssetPaths, pageLinkedAssetPaths } from './page-linked-asset-paths';
import { toastLinkNotAdded } from './upload-refusal-copy';

class UploadWidget extends WidgetType {
  readonly element: HTMLElement;
  constructor(element: HTMLElement) {
    super();
    this.element = element;
  }

  toDOM() {
    return this.element;
  }
}

type UndoStep = UndoManager['undoStack'][number];

interface Paste {
  after: UndoStep | undefined;
  step?: UndoStep;
}

interface Picture {
  pos: number;
  readonly widget: UploadWidget;
  readonly paste: Paste;
  link?: { tag: string; from: number; to: number; readonly splitsLine: boolean };
}

interface SourcePage {
  readonly documentPath: string;
  readonly undoManager: UndoManager;
  readonly singleFile: boolean;
  readonly provider: HocuspocusProvider;
}

const PICTURE_START = /^ *(?:(?:[-*+]|\d+[.)])\s+)?(?=<img |!\[)/;
const pictureIndent = (line: string) => ' '.repeat(PICTURE_START.exec(line)?.[0].length ?? 0);

function pictureText(doc: Text, pos: number, image: string, cell: boolean, first: boolean): string {
  if (cell) return image;
  const line = doc.lineAt(pos);
  const left = doc.sliceString(line.from, pos);
  const right = doc.sliceString(pos, line.to);
  const [marker = ''] = /^\s*(?:[-*+]|\d+[.)])\s+/.exec(left) ?? [];
  if (!first) {
    const indent = pictureIndent(left);
    if (indent) return `\n${indent}${image}`;
    const mayFollow = left ? !left.trim() : !right || pictureIndent(right);
    const indentAbove =
      mayFollow && line.number > 1 ? pictureIndent(doc.line(line.number - 1).text) : '';
    if (indentAbove) return `${indentAbove.slice(left.length)}${image}\n${left}`;
  }
  const gap = marker ? `\n${' '.repeat(marker.length)}` : '\n\n';
  const before = left.length > marker.length ? gap : '';
  if (right) return before + image + gap;
  if (!left)
    return (
      (line.number > 1 && doc.line(line.number - 1).length ? '\n' : '') +
      image +
      (pos === doc.length ? '\n\n' : '\n')
    );
  const following = doc.sliceString(pos, pos + 3);
  const after =
    !following || (first && !marker && following.startsWith('\n\n') && following.length > 2)
      ? '\n'
      : '';
  return before + image + after;
}

const changingPicture = Annotation.define<Picture>();

function dispatchKeepingRedo(
  view: EditorView,
  undoManager: UndoManager,
  change: TransactionSpec,
): UndoStep | undefined {
  const steps = undoManager.undoStack.length;
  undoManager.redoing = true;
  try {
    view.dispatch(change);
  } finally {
    undoManager.redoing = false;
  }
  return undoManager.undoStack[steps];
}

function sourceUploadPlugin(view: EditorView, page: SourcePage) {
  const { documentPath, undoManager, singleFile } = page;
  const pictures = new Set<Picture>();
  const lifetime = new AbortController();
  const editable = () => !view.state.readOnly && canEditDocument(page.provider);
  const endOfProperties = () => detectFmRegion(view.state.doc.toString()).fenced.length;
  const placeInHistory = ({ after, step }: Paste) => {
    const { undoStack } = undoManager;
    const own = undoStack.findIndex((each) => each === step);
    return own === -1 ? undoStack.findIndex((each) => each === after) + 1 : own;
  };
  const edit = (picture: Picture, change: TransactionSpec, undoable: boolean) => {
    const step = dispatchKeepingRedo(view, undoManager, {
      ...change,
      annotations: [isolateHistory.of('full'), changingPicture.of(picture)],
    });
    if (!step) return;
    const { undoStack } = undoManager;
    const { paste } = picture;
    undoStack.pop();
    if (paste.step && undoStack.includes(paste.step)) {
      paste.step.insertions = mergeDeleteSets([paste.step.insertions, step.insertions]);
      paste.step.deletions = mergeDeleteSets([paste.step.deletions, step.deletions]);
      return;
    }
    if (!undoable) return;
    undoStack.splice(placeInHistory(paste), 0, step);
    const pastes = Array.from(pictures, (each) => each.paste);
    for (const later of pastes.slice(pastes.lastIndexOf(paste) + 1))
      if (later.after === paste.after) later.after = step;
    paste.step = step;
  };
  const leaveOut = (paste: Paste) => {
    for (const picture of pictures)
      if (!picture.link && picture.paste === paste) pictures.delete(picture);
    view.dispatch({});
  };
  const undoWhileWaiting = () => {
    const newest = Array.from(pictures).findLast(({ link }) => !link);
    if (!newest) return false;
    const { undoStack } = undoManager;
    const older = undoStack.splice(0, placeInHistory(newest.paste));
    let stepped = false;
    try {
      stepped = undoManager.undo() !== null;
    } finally {
      undoStack.unshift(...older);
      undoManager.stopCapturing();
    }
    if (!stepped) leaveOut(newest.paste);
    return true;
  };
  const keepAwayAfterUndo = ({ stackItem, type }: { stackItem: UndoStep; type: string }) => {
    const waiting = Array.from(pictures).find(
      ({ link, paste }) => !link && paste.step === stackItem,
    );
    if (type === 'undo' && waiting) leaveOut(waiting.paste);
  };
  undoManager.on('stack-item-popped', keepAwayAfterUndo);
  function take(data: DataTransfer, entry: 'paste' | 'drop', pos: number, cell: boolean) {
    const files = Array.from(data.files);
    if (!files.length || !files.every((file) => pickInsertShape(file.name).kind === 'jsx-img'))
      return false;
    if (!admitPageUpload({ editable: editable(), singleFile }, files)) return true;
    undoManager.stopCapturing();
    const paste: Paste = { after: undoManager.undoStack.at(-1) };
    const place = Math.max(pos, endOfProperties());
    let first = true;
    let linkedPaths: readonly string[] | undefined;
    const imageOf = (path: string) =>
      sidebarDropSourceText({ kind: 'file', path }, documentPath, {
        slideDeck: view.state.field(dropTargetsSlideDeck),
      });
    for (const file of files) {
      const origin =
        entry === 'paste' ? ({ entry, intake: 'clipboard_paste' } as const) : { entry };
      void uploadAt(file, documentPath, origin, (_, element) => {
        const picture: Picture = { pos: place, widget: new UploadWidget(element), paste };
        pictures.add(picture);
        view.dispatch({});
        const forget = () => {
          if (pictures.delete(picture) && !picture.link) view.dispatch({});
        };
        const replace = (path: string | null, undoable: boolean) => {
          const { pos, link } = picture;
          if (!pictures.has(picture) || !link || !editable()) return;
          const end = pos + link.tag.length;
          const { doc } = view.state;
          if (doc.sliceString(pos, end) !== link.tag) return;
          const isAlone =
            !`${doc.sliceString(link.from, pos)}${doc.sliceString(end, link.to)}`.trim();
          const joinsLines =
            !link.splitsLine &&
            doc.lineAt(link.from).from < link.from &&
            doc.lineAt(link.to).to > link.to;
          const { from, to } =
            path === null && isAlone && !joinsLines ? link : { from: pos, to: end };
          link.tag = path === null ? '' : imageOf(path);
          edit(picture, { changes: { from, to, insert: link.tag } }, undoable);
        };
        return {
          pageId: documentLineageId(undoManager.doc),
          get isDestroyed() {
            return lifetime.signal.aborted;
          },
          teardownCause: () => editorTeardownCause(view),
          onDestroy(listener) {
            lifetime.signal.addEventListener('abort', listener);
            return () => lifetime.signal.removeEventListener('abort', listener);
          },
          linkedAssetPaths: () => {
            const pageEditor = getEditorForDoc(documentPath);
            linkedPaths ??= pageEditor
              ? pageLinkedAssetPaths(pageEditor)
              : markdownLinkedAssetPaths(view.state.doc.toString(), documentPath);
            return linkedPaths;
          },
          insert({ assetContentPath, track }) {
            if (!pictures.has(picture)) return;
            if (!editable()) {
              forget();
              toastLinkNotAdded(assetContentPath, documentPath);
              return;
            }
            noteUploadedAssetLinks([assetContentPath]);
            const top = endOfProperties();
            for (const each of pictures) if (!each.link) each.pos = Math.max(each.pos, top);
            const { doc, selection } = view.state;
            const from = picture.pos;
            const tag = imageOf(assetContentPath);
            const changes: ChangeSpec = { from, insert: pictureText(doc, from, tag, cell, first) };
            first = false;
            const line = doc.lineAt(from);
            const splitsLine = line.from < from && from < line.to;
            picture.link = { tag, from, to: from, splitsLine };
            const isCaretHere = selection.ranges.some(
              (range) => range.empty && range.from === from,
            );
            edit(
              picture,
              {
                changes,
                ...(isCaretHere
                  ? { selection: selection.map(view.state.changes(changes), 1) }
                  : {}),
                userEvent: entry === 'paste' ? 'input.paste' : 'input.drop',
              },
              true,
            );
            if (!track) forget();
          },
          retarget: (_from, to) => replace(to, false),
          remove(_path, undoable) {
            replace(null, undoable);
            forget();
          },
          clear() {
            if (!picture.link) forget();
          },
          forget,
        };
      });
    }
    return true;
  }
  return {
    pictures,
    undoWhileWaiting,
    destroy() {
      undoManager.off('stack-item-popped', keepAwayAfterUndo);
      lifetime.abort();
    },
    update({ changes, state, transactions }: ViewUpdate) {
      if (changes.empty) return;
      const landing = transactions[0]?.annotation(changingPicture);
      let after = false;
      for (const picture of pictures) {
        const { pos, link } = picture;
        if (picture === landing && link) {
          after = true;
          link.from = changes.mapPos(link.from, -1);
          link.to = changes.mapPos(link.to, 1);
          picture.pos = link.from + state.sliceDoc(link.from, link.to).indexOf(link.tag);
          continue;
        }
        picture.pos = changes.mapPos(pos, link || after ? 1 : -1);
        if (!link) continue;
        link.from = changes.mapPos(link.from, 1);
        link.to = changes.mapPos(link.to, -1);
        const { length } = link.tag;
        if (changes.mapPos(pos + length, -1) !== picture.pos + length) pictures.delete(picture);
      }
    },
    take,
  };
}

export const sourceUploads = ViewPlugin.define(sourceUploadPlugin, {
  decorations: ({ pictures }) =>
    Decoration.set(
      Array.from(pictures).flatMap(({ widget, pos, link }) =>
        link ? [] : [Decoration.widget({ widget, side: 1 }).range(pos)],
      ),
      true,
    ),
  provide: (plugin) => takesUndo.of((view) => view.plugin(plugin)?.undoWhileWaiting() ?? false),
});
