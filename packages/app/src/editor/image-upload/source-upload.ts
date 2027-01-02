import { isolateHistory } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import {
  Annotation,
  countColumn,
  EditorSelection,
  type EditorState,
  type Text,
  type TransactionSpec,
} from '@codemirror/state';
import {
  Decoration,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { detectFmRegion } from '@inkeep/openknowledge-core/bridge';
import { buildAbsoluteMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import type { JSONContent } from '@tiptap/core';
import { mergeDeleteSets, type UndoManager } from 'yjs';
import { takesUndo } from '@/components/text-source-collab';
import { noteUploadedAssetLinks } from '@/lib/arriving-asset-links';
import { getEditorForDoc } from '../active-editor';
import { canEditDocument } from '../document-access';
import { editorTeardownCause } from '../editor-teardown';
import { documentLineageId } from '../extensions/doc-context';
import { dropTargetsSlideDeck, sidebarDropSourceText } from '../sidebar-drop-source';
import { getEditorContentMarkdownManager, getSharedMarkdownManager } from '../utils/md-singleton';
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

interface Stretch {
  from: number;
  to: number;
  gaps: number;
  readonly splitsLine: boolean;
}

interface Picture {
  pos: number;
  tag?: string;
  stretch?: Stretch;
  follows?: Picture;
  captionStays?: boolean;
  overtakenBy?: Picture;
  readonly widget: UploadWidget;
  readonly paste: Paste;
}

const endOf = ({ pos, tag = '' }: Picture) => pos + tag.length;

interface SourcePage {
  readonly documentPath: string;
  readonly undoManager: UndoManager;
  readonly singleFile: boolean;
  readonly provider: HocuspocusProvider;
}

const QUOTE_SIGNS = /^(?: {0,3}> ?)+/;
const IN_BRACKETS = String.raw`\((?:[^()\n]|\([^()\n]*\))*\)`;
const TARGET = String.raw`\((?:\\.|"(?:\\.|[^"\\\n])*"|[^()"\\\n]|${IN_BRACKETS})*\)`;
const IMAGE = String.raw`!\[(?:\\.|[^\]\\\n])*\]${TARGET}`;
const PICTURE = String.raw`(?:<img [^>]*\/>|${IMAGE}|\[${IMAGE}\]${TARGET})`;
const ANY_PICTURE = new RegExp(PICTURE, 'g');
const LONE_PICTURE = new RegExp(`^${PICTURE}$`);
const ITEM_START = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
const BOX = /\[[ xX]\][ \t]+$/;
const PICTURE_START = new RegExp(String.raw`^(?:${PICTURE}|!\[\[[^\]\n]+\]\])`);
const spaceBefore = (line: string) => /^[ \t]*/.exec(line)?.[0] ?? '';
const columns = (space: string) => countColumn(space, 4);

interface Gaps {
  readonly before: string;
  readonly after: string;
}

const NO_GAPS: Gaps = { before: '', after: '' };

export type PictureForm = (path: string) => string;

export interface WebPicture {
  readonly details?: PictureForm;
}

const NAMED_ADDRESS = /^(?:[ \t>]|(?:[-*+]|\d+[.)])[ \t])*\[[^\]\n]+\]:[ \t]*(?:\n[ \t>]*)?\S.*$/gm;

const wordsOf = ({ text, content }: JSONContent): string =>
  text ?? content?.map(wordsOf).join('') ?? '';

function shownAs(text: string) {
  const page = getEditorContentMarkdownManager().parseWithFallback(text);
  return { page, shown: JSON.stringify(page), letters: wordsOf(page).replace(/\s/g, '') };
}

type Shown = ReturnType<typeof shownAs>;

const asPageWrites = ({ page }: Shown) => getSharedMarkdownManager().serialize(page);

function blockShownWith(state: EditorState, pos: number, words: string): Shown {
  let block = innermostAt(state, pos, -1);
  while (block.parent?.parent) block = block.parent;
  const [from, to] = block.parent ? [state.doc.lineAt(block.from).from, block.to] : [pos, pos];
  const named = state.doc.toString().match(NAMED_ADDRESS) ?? [];
  const changed = state.sliceDoc(from, pos) + words + state.sliceDoc(pos, to);
  return shownAs([changed, ...named].join('\n\n'));
}

interface ArrivingPicture {
  readonly copied: PictureForm;
  readonly asFile: PictureForm;
  readonly mayStayInLine: boolean;
}

function placeForWebPicture(
  state: EditorState,
  pos: number,
  path: string,
  { copied, asFile, mayStayInLine }: ArrivingPicture,
  apart: Gaps,
) {
  const asked = `ok-new-picture/${path}`;
  const address = buildAbsoluteMarkdownHref(asked);
  const shownIn = ({ before, after }: Gaps, tag: string) =>
    blockShownWith(state, pos, before + tag + after);
  const formFor = (gaps: Gaps, instead: string): PictureForm | undefined => {
    const beside = shownIn(gaps, instead);
    const isRight = ({ shown, letters }: Shown) =>
      shown.includes(`"src":${JSON.stringify(address)}`) && letters === beside.letters;
    const next = shownIn(gaps, copied(asked));
    const written = asPageWrites(next);
    const own = written.match(ANY_PICTURE)?.find((tag) => tag.includes(address));
    if (!own || !isRight(next) || !isRight(shownAs(written))) return;
    if (shownIn(gaps, own).shown !== next.shown) return;
    if (written.replace(own, () => instead) !== asPageWrites(beside)) return;
    return (to) => own.replace(address, () => buildAbsoluteMarkdownHref(to));
  };
  const inLine = mayStayInLine ? formFor(NO_GAPS, '') : undefined;
  if (inLine) return { gaps: NO_GAPS, form: inLine };
  return { gaps: apart, form: formFor(apart, asFile(asked)) ?? asFile };
}

function gapsAround(state: EditorState, pos: number, top: number, staysInLine: boolean): Gaps {
  const { doc } = state;
  const line = doc.lineAt(pos);
  const typed = doc.sliceString(line.from, pos);
  const [quote = ''] = QUOTE_SIGNS.exec(typed) ?? [];
  const left = typed.slice(quote.length);
  const right = doc.sliceString(pos, line.to);
  const lineAt = (number: number) => {
    const text = number > 0 && number <= doc.lines ? doc.line(number).text : '';
    return text.startsWith(quote.trimEnd()) ? text.slice(quote.length) : text;
  };
  const isItem = (number: number, marker: string) => {
    const { to } = doc.line(number);
    const start = to - lineAt(number).length;
    return blockAround(state, start + marker.trimEnd().length, -1, 'ListItem') !== null;
  };
  const isIn = (block: string) =>
    (blockAround(state, pos, -1, block) ?? blockAround(state, pos, 1, block)) !== null;
  const isCode = isIn('CodeBlock');
  const keepsDepth = isCode || isIn('ComponentText');
  const [marker = ''] = (!isCode && ITEM_START.exec(left)) || [];
  const content = left.slice(marker.length);
  const [box = ''] = (marker && /^\[[ xX]\](?![^ \t])/.exec(content)) || [];
  const words = content.slice(box.length).trim();
  if (staysInLine && words && right.trim()) return NO_GAPS;
  const isEmptyTask = box && !words;
  const besideTheBox = isEmptyTask && content === box ? ' ' : '';
  const below = lineAt(line.number + 1);
  const ownIndent = marker ? marker.replace(/\S/g, ' ') : spaceBefore(left);
  const isEmptyLine = !left && !right;
  const mayBeInStep = !isCode || blockAround(state, pos, -1, 'ListItem') !== null;
  const step = mayBeInStep
    ? stepAround(isEmptyLine ? spaceBefore(below) : ownIndent, line.number, lineAt, isItem)
    : 0;
  const isAsDeepAsCode = !left.trim() && !right && columns(ownIndent) - step > 3;
  const indent =
    isEmptyLine || isCode || isAsDeepAsCode ? ' '.repeat(step) : marker || step ? ownIndent : '';
  const quoted = quote && `${quote.trimEnd()} `;
  const nextLine = `\n${quoted}${indent}`;
  const atEnd = pos === doc.length ? '\n' : '';
  const paragraph = isEmptyTask ? null : blockAround(state, pos, -1, 'Paragraph', 'Task');
  const isLonePicture = LONE_PICTURE.test(words) && paragraph && paragraph.from >= line.from;
  if (indent && paragraph && !isLonePicture)
    return { before: words && nextLine, after: right ? nextLine : atEnd };
  const blankLine = `\n${quote.trimEnd()}`;
  const above = marker || line.from <= top ? '' : lineAt(line.number - 1);
  const touchesAbove = above.trim() || (!marker && spaceBefore(left) !== indent);
  const touchesBelow = below.trim() && columns(spaceBefore(below)) >= columns(indent);
  const rest = `${blankLine}\n${quoted}${keepsDepth ? ownIndent : indent}`;
  return {
    before: words ? blankLine + nextLine : touchesAbove ? nextLine : besideTheBox,
    after: right ? rest : touchesBelow ? blankLine : atEnd,
  };
}

const hasTextOnBothSides = (doc: Text, from: number, to: number) =>
  Boolean(
    doc.sliceString(doc.lineAt(from).from, from).trim() &&
      doc.sliceString(to, doc.lineAt(to).to).trim(),
  );

function stepAround(
  indent: string,
  from: number,
  lineAt: (number: number) => string,
  isItem: (number: number, marker: string) => boolean,
): number {
  for (let number = from - 1; indent && number > 0; number--) {
    const text = lineAt(number);
    const [marker = ''] = ITEM_START.exec(text) ?? [];
    const step = columns(marker);
    if (step && step <= columns(indent) && isItem(number, marker)) return step;
    if (/^\S/.test(text)) return 0;
  }
  return 0;
}

const innermostAt = (state: EditorState, pos: number, side: -1 | 1) =>
  (ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state)).resolveInner(pos, side);

function blockAround(state: EditorState, pos: number, side: -1 | 1, ...blocks: string[]) {
  let node = innermostAt(state, pos, side);
  while (node.parent && !blocks.includes(node.name)) node = node.parent;
  return node.parent && node;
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
  const isWaiting = ({ tag }: Picture) => tag === undefined;
  const stretches = () =>
    new Set(
      Array.from(pictures, ({ stretch }) => stretch).filter((stretch) => stretch !== undefined),
    );
  const placeOf = ({ pos, follows }: Picture) =>
    follows?.tag || follows?.captionStays ? view.state.doc.lineAt(pos).to : pos;
  const withItsGap = (picture: Picture, { from, to, gaps, splitsLine }: Stretch) => {
    const { doc } = view.state;
    const { pos } = picture;
    const end = endOf(picture);
    const lead = doc.sliceString(doc.lineAt(pos).from, pos).replace('\uFEFF', '');
    const plain = (text: string) => (QUOTE_SIGNS.test(lead) ? text.replaceAll('>', ' ') : text);
    const above = plain(doc.sliceString(from, pos));
    const below = plain(doc.sliceString(end, to));
    const isUntouched = !(above + below).trim() && to - from - (end - pos) <= gaps;
    if (isUntouched && (splitsLine || !hasTextOnBothSides(doc, from, to))) return { from, to };
    if (!below.trim()) {
      const [gap = ''] = /(?:\n[ \t]*)+$/.exec(above) ?? [];
      return { from: pos - gap.length, to: end };
    }
    const indent = plain(lead).replace(BOX, '').replace(/\S/g, ' ');
    const [blankLines = ''] = /^(?:[ \t]*\n)+/.exec(below) ?? [];
    const next = end + blankLines.length + indent.length;
    const isIndented = plain(doc.sliceString(next - indent.length, next)) === indent;
    const movesUp =
      isIndented && (!BOX.test(lead) || PICTURE_START.test(doc.sliceString(next, to)));
    return { from: pos, to: blankLines && movesUp ? next : end };
  };
  const leaveOut = (paste: Paste) => {
    for (const picture of pictures)
      if (isWaiting(picture) && picture.paste === paste) pictures.delete(picture);
    view.dispatch({});
  };
  const undoWhileWaiting = () => {
    const newest = Array.from(pictures).findLast(isWaiting);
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
      (picture) => isWaiting(picture) && picture.paste.step === stackItem,
    );
    if (type === 'undo' && waiting) leaveOut(waiting.paste);
  };
  undoManager.on('stack-item-popped', keepAwayAfterUndo);
  function take(
    data: DataTransfer,
    entry: 'paste' | 'drop',
    pos: number,
    cell: boolean,
    web?: WebPicture,
  ) {
    const files = Array.from(data.files);
    if (!files.length || !files.every((file) => pickInsertShape(file.name).kind === 'jsx-img'))
      return false;
    if (!admitPageUpload({ editable: editable(), singleFile }, files)) return true;
    undoManager.stopCapturing();
    const paste: Paste = { after: undoManager.undoStack.at(-1) };
    const { doc, selection } = view.state;
    const line = doc.lineAt(Math.max(pos, endOfProperties()));
    const [head = ''] = /^\uFEFF?[ \t]*/.exec(line.text) ?? [];
    const place = Math.max(pos, line.from + head.length);
    const cursors = selection.ranges.filter((range) => range.empty && range !== selection.main);
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(place), ...cursors]),
    });
    let linkedPaths: readonly string[] | undefined;
    const asFile: PictureForm = (path) =>
      sidebarDropSourceText({ kind: 'file', path }, documentPath, {
        slideDeck: view.state.field(dropTargetsSlideDeck),
      });
    for (const file of files) {
      const origin =
        entry === 'paste' ? ({ entry, intake: 'clipboard_paste' } as const) : { entry };
      void uploadAt(file, documentPath, origin, (_, element) => {
        const widget = new UploadWidget(element);
        const picture: Picture = { pos: place, widget, paste };
        let inline = false;
        let imageOf = asFile;
        pictures.add(picture);
        view.dispatch({});
        const forget = () => {
          if (pictures.delete(picture) && isWaiting(picture)) view.dispatch({});
        };
        const replace = (path: string | null, undoable: boolean) => {
          const { pos, tag, stretch } = picture;
          if (!pictures.has(picture) || !tag || !stretch || !editable()) return;
          const end = endOf(picture);
          if (view.state.sliceDoc(pos, end) !== tag) return;
          const { from, to } =
            path === null && !inline ? withItsGap(picture, stretch) : { from: pos, to: end };
          const insert = path === null ? '' : imageOf(path);
          picture.captionStays =
            path === null && /^[ \t]*\S/.test(view.state.sliceDoc(end, stretch.to));
          Object.assign(picture, { pos: from, tag: insert });
          edit(picture, { changes: { from, to, insert } }, undoable);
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
          insert({ assetContentPath, brain, track }) {
            if (!pictures.has(picture)) return;
            if (!editable()) {
              forget();
              toastLinkNotAdded(assetContentPath, documentPath, brain);
              return;
            }
            noteUploadedAssetLinks([assetContentPath]);
            const { doc, selection } = view.state;
            const cursor = picture.pos;
            const top = endOfProperties();
            for (const each of pictures) if (isWaiting(each)) each.pos = Math.max(each.pos, top);
            const from = placeOf(picture);
            const waitingHere = Array.from(pictures).filter(
              (each) => isWaiting(each) && (each.pos === picture.pos || each.pos === from),
            );
            const apart = cell ? NO_GAPS : gapsAround(view.state, from, top, false);
            const isAlone = waitingHere.length === 1;
            const mayStayInLine = isAlone && gapsAround(view.state, from, top, true) === NO_GAPS;
            const isFromWeb = web && !view.state.field(dropTargetsSlideDeck);
            const { gaps, form } = isFromWeb
              ? placeForWebPicture(
                  view.state,
                  from,
                  assetContentPath,
                  { copied: web.details ?? asFile, asFile, mayStayInLine },
                  apart,
                )
              : { gaps: apart, form: asFile };
            const { before, after } = gaps;
            inline = gaps === NO_GAPS;
            imageOf = form;
            const tag = form(assetContentPath);
            const changes = view.state.changes({ from, insert: before + tag + after });
            const around = Array.from(stretches()).find(
              (each) => each.from <= from && from <= each.to,
            );
            const isOvertaken = Boolean(picture.overtakenBy?.tag);
            Object.assign(picture, { pos: from + before.length, tag });
            edit(
              picture,
              {
                changes,
                selection: EditorSelection.create(
                  selection.ranges.map((range) =>
                    !isOvertaken && range.empty && range.from === cursor
                      ? EditorSelection.cursor(endOf(picture))
                      : range.map(changes, -1),
                  ),
                  selection.mainIndex,
                ),
                userEvent: entry === 'paste' ? 'input.paste' : 'input.drop',
              },
              true,
            );
            picture.pos = from + view.state.sliceDoc(from, endOf(picture)).indexOf(tag);
            const to = from + view.state.doc.length - doc.length;
            const splitsLine = hasTextOnBothSides(doc, from, from);
            const stretch = around ?? { from, to, gaps: 0, splitsLine };
            stretch.from = Math.min(stretch.from, from);
            stretch.to = Math.max(stretch.to, to);
            stretch.gaps += to - from - tag.length;
            picture.stretch = stretch;
            const own = waitingHere.indexOf(picture);
            for (const each of waitingHere.slice(0, own)) each.overtakenBy = picture;
            for (const each of waitingHere.slice(own + 1))
              Object.assign(each, { pos: endOf(picture), follows: cell ? undefined : picture });
            if (!track) forget();
            view.dispatch({});
          },
          retarget: (_from, to) => replace(to, false),
          remove(_path, undoable) {
            replace(null, undoable);
            forget();
          },
          clear() {
            if (isWaiting(picture)) forget();
          },
          forget,
        };
      });
    }
    return true;
  }
  return {
    waiting: () =>
      Array.from(pictures)
        .filter(isWaiting)
        .map((picture) => ({ widget: picture.widget, at: placeOf(picture) })),
    undoWhileWaiting,
    destroy() {
      undoManager.off('stack-item-popped', keepAwayAfterUndo);
      lifetime.abort();
    },
    update({ changes, transactions }: ViewUpdate) {
      if (changes.empty) return;
      const landing = transactions[0]?.annotation(changingPicture);
      for (const stretch of stretches()) {
        stretch.from = changes.mapPos(stretch.from, -1);
        stretch.to = changes.mapPos(stretch.to, 1);
      }
      for (const picture of pictures) {
        if (picture === landing) continue;
        const end = changes.mapPos(endOf(picture), -1);
        picture.pos = changes.mapPos(picture.pos, picture.tag ? 1 : -1);
        if (!picture.tag || end === endOf(picture)) continue;
        picture.tag = '';
        pictures.delete(picture);
      }
    },
    take,
  };
}

export const sourceUploads = ViewPlugin.define(sourceUploadPlugin, {
  decorations: ({ waiting }) =>
    Decoration.set(
      waiting().map(({ widget, at }) => Decoration.widget({ widget, side: 1 }).range(at)),
      true,
    ),
  provide: (plugin) => takesUndo.of((view) => view.plugin(plugin)?.undoWhileWaiting() ?? false),
});
