import {
  AUDIO_EXTENSIONS,
  DEFAULT_DEDUP_UI,
  DEFAULT_EMIT_FORMAT,
  FILE_ATTACHMENT_EXTENSIONS,
  IMAGE_EXTENSIONS,
  VIDEO_EXTENSIONS,
  WIKI_EMBED_EXTENSIONS,
} from '@inkeep/openknowledge-core/constants/upload';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { onlySelectedLines } from '@inkeep/openknowledge-core/extensions/shared';
import { wikiLinkHoldsTarget } from '@inkeep/openknowledge-core/extensions/wiki-link';
import type { PropDefString } from '@inkeep/openknowledge-core/registry/types';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { encodeHrefPath } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { i18n } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import type { Editor, JSONContent } from '@tiptap/core';
import type { Mark, Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import {
  type EditorState,
  Plugin,
  PluginKey,
  type Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import { cellAround } from '@tiptap/pm/tables';
import { Mapping } from '@tiptap/pm/transform';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import {
  AbstractType,
  createAbsolutePositionFromRelativePosition,
  createID,
  type Doc,
  getItem,
  type Item,
  isDeleted,
  mergeDeleteSets,
  RelativePosition,
  type UndoManager,
} from 'yjs';
import { type AnchoredRange, anchorRange, moveAnchoredRange } from '@/comments/anchored-range';
import { renderFilePath } from '@/components/entity-name';
import { WAITING_TO_UPLOAD_MESSAGE } from '@/components/file-status-copy';
import { noteUploadedAssetLinks } from '@/lib/arriving-asset-links';
import { recordAssetLinkInserted } from '@/lib/asset-link-telemetry';
import { waitForCreated, waitForLinkTarget, waitForSettled } from '@/lib/asset-upload-status';
import type { ShownBrain } from '@/lib/brain-scope';
import { holdDaemonLinkLease } from '@/lib/daemon-link-lease';
import { daemonUploadRemovalPending, trackOwnDaemonLink } from '@/lib/daemon-upload-actions';
import { type DaemonWrite, writeThroughDaemon } from '@/lib/daemon-upload-path';
import { fileOpsWaitForSetup, getFileOpsCapabilities } from '@/lib/file-ops-capability-store';
import { isPagePath } from '@/lib/listed-entry';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { storageLimitRefusingAny, uploadActionOf } from '@/lib/storage-limit-capability';
import { toast } from '@/lib/toast';
import {
  type StorageRefusedLimit,
  showWorkspaceStorageRefusal,
} from '@/lib/workspace-storage-refusal';
import { type EditorTeardownCause, editorTeardownCause } from '../editor-teardown.ts';
import {
  autonomousFragmentEditAllowed,
  isLocalUserActivityOrigin,
} from '../extensions/autonomous-fragment-edit.ts';
import { getEditorPageId, getEditorPath } from '../extensions/doc-context.ts';
import { getEditorSingleFileMode } from '../extensions/editor-mode-context.ts';
import { hiddenNoteAround, switchedOnNote } from '../extensions/hidden-note.ts';
import { keepItemsBelow, mayHoldWordsOfOthers } from '../extensions/items-below-a-cut.ts';
import { isSomebodyElseIn } from '../others-on-page.ts';
import { holdPage } from '../page-holds.ts';
import { caretAfterBlock, caretOnLineBelow } from '../selection/place-caret.ts';
import { setNodeAttrsKeepingSelection } from '../set-node-attrs.ts';
import { runAsOwnUndoStep, undoManagerOf } from '../undo-isolation.ts';
import { mediaSrcOfAssetPath } from '../utils/media-src.ts';
import {
  isYSyncTransaction,
  toAbsolutePosition,
  toRelativePosition,
  type YSyncPositions,
  ySyncPositions,
} from '../ysync-positions.ts';
import {
  type CloudUploadResult,
  type CloudUploadTarget,
  cloudUploadQueue,
  type PastedUploadIntake,
} from './cloud-upload-queue.ts';
import { daemonWriteRefusalCopy } from './daemon-upload-failure.ts';
import {
  EDITOR_UPLOAD_START,
  type EditorUploadEffect,
  type EditorUploadEvent,
  transitionEditorUpload,
} from './editor-upload-state.ts';
import { pageLinkedAssetPaths } from './page-linked-asset-paths.ts';
import {
  singleFileUploadMessage,
  uploadsUnavailableMessage,
  uploadsWhileSettingUpMessage,
} from './upload-admission.ts';
import {
  type EditorUploadEntry,
  noteCloudUploadSettled,
  noteDaemonUploadSettled,
  noteUploadAttempt,
  noteUploadFailed,
  type UploadAttempt,
} from './upload-breadcrumbs.ts';
import { uploadCancelledMessage } from './upload-failure.ts';
import {
  messageCopy,
  toastLinkNotAdded,
  toastUploadFailure,
  type UploadFailureCopy,
} from './upload-refusal-copy.ts';

const uploadPluginKey = new PluginKey<UploadPluginState>('imageUpload');

interface OwnedUploadLink {
  readonly replacement?: AnchoredRange | null;
  readonly label: AnchoredRange;
  readonly wrapper: AnchoredRange | null;
  readonly insertedText: string;
}

type UndoStep = UndoManager['undoStack'][number];

interface PendingUpload {
  readonly beforeTyping: boolean;
  readonly replacement: AnchoredRange | null;
  readonly batch: symbol;
  readonly batchesBefore: ReadonlySet<symbol>;
  readonly stepsBefore: WeakSet<UndoStep>;
  readonly anchors: readonly RelativePosition[] | null;
  readonly isWriterWaiting: boolean;
  readonly isCaretBehind: boolean;
  readonly isAtCaret: boolean;
  readonly focusedAtStart: Element | null;
  readonly pos: number;
  readonly note: Mark | undefined;
  readonly widget: HTMLElement;
}

interface UploadPluginState {
  decorations: DecorationSet;
  uploads: Map<string, PendingUpload>;
  links: Map<string, OwnedUploadLink>;
}

const SKELETON_CLASS =
  'image-upload-skeleton w-full h-40 rounded-md bg-foreground/10 my-2 select-none';

function showSkeletonLoading(el: HTMLElement, name: string | undefined): void {
  el.className = `${SKELETON_CLASS} animate-pulse motion-reduce:animate-none`;
  el.setAttribute('data-upload-widget', 'loading');
  const fileName = name ? escapeNameForDisplay(name) : undefined;
  el.setAttribute('aria-label', fileName ? t`Uploading ${fileName}` : t`Uploading file`);
  el.textContent = '';
}

function showSkeletonWaiting(el: HTMLElement): void {
  el.className = `${SKELETON_CLASS} flex items-center justify-center text-sm text-foreground/70`;
  el.setAttribute('data-upload-widget', 'waiting');
  updateSkeletonWaitingLabel(el);
}

function updateSkeletonWaitingLabel(el: HTMLElement): void {
  const label = i18n._(WAITING_TO_UPLOAD_MESSAGE);
  if (el.textContent === label) return;
  el.setAttribute('aria-label', label);
  el.textContent = label;
}

function createSkeletonWidget(file?: File): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('role', 'status');
  showSkeletonLoading(el, file?.name);
  return el;
}

type UploadMeta =
  | {
      type: 'add';
      beforeTyping: boolean;
      replacement: AnchoredRange | null;
      batch: symbol;
      stepsBefore: WeakSet<UndoStep>;
      id: string;
      note: Mark | undefined;
      pos: number;
      widget: HTMLElement;
      isAtCaret: boolean;
      focusedAtStart: Element | null;
    }
  | { type: 'remove'; id: string }
  | { type: 'take-back'; batch: symbol }
  | { type: 'link'; id: string; owned: OwnedUploadLink }
  | { type: 'retarget' }
  | { type: 'unlink'; id: string };

function unanchored(from: number, to: number): AnchoredRange {
  return { from, to, relative: null };
}

function rangeAfter(
  range: AnchoredRange,
  tr: Transaction,
  oldState: EditorState,
): AnchoredRange | null {
  const anchorable =
    range.relative === null &&
    !isYSyncTransaction(tr) &&
    tr.getMeta('appendedTransaction') === undefined;
  return moveAnchoredRange(
    anchorable ? anchorRange(oldState, range.from, range.to) : range,
    tr,
    oldState,
  );
}

function droppedCopyOf(
  label: AnchoredRange,
  tr: Transaction,
  oldState: EditorState,
): AnchoredRange | null {
  if (tr.getMeta('uiEvent') !== 'drop') return null;
  const offset = offsetInDeletedRange(label, tr);
  if (offset === null) return null;
  const content = oldState.doc.slice(label.from, label.to).content;
  const size = label.to - label.from;
  let best: number | null = null;
  for (const inserted of insertedRanges(tr)) {
    const expected = inserted.from + offset;
    for (let at = inserted.from; at + size <= inserted.to; at++) {
      const closer = best === null || Math.abs(at - expected) < Math.abs(best - expected);
      if (closer && tr.doc.slice(at, at + size).content.eq(content)) best = at;
    }
  }
  return best === null ? null : unanchored(best, best + size);
}

function offsetInDeletedRange(label: AnchoredRange, tr: Transaction): number | null {
  let offset: number | null = null;
  tr.mapping.maps.forEach((stepMap, index) => {
    if (offset !== null) return;
    const before = tr.mapping.slice(0, index);
    const from = before.map(label.from, 1);
    const to = before.map(label.to, -1);
    stepMap.forEach((oldStart, oldEnd) => {
      if (offset === null && oldStart <= from && to <= oldEnd) offset = from - oldStart;
    });
  });
  return offset;
}

function unchangedRange(
  range: AnchoredRange | null,
  tr: Transaction,
  state: EditorState,
): AnchoredRange | null {
  if (!range) return null;
  const moved = rangeAfter(range, tr, state);
  if (!moved || !tr.docChanged) return moved;
  if (contentOf(tr.before, range) !== contentOf(tr.doc, moved)) return null;
  return isYSyncTransaction(tr) ? moved : unanchored(moved.from, moved.to);
}

function contentOf(doc: ProseMirrorNode, { from, to }: AnchoredRange): string {
  const $from = doc.resolve(from);
  const block = $from.node($from.sharedDepth(to)).type.name;
  return JSON.stringify([block, doc.slice(from, to)], (name, value) =>
    name === 'sourceDirty' ? undefined : value,
  );
}

function freeRange(state: EditorState, range: AnchoredRange | null): AnchoredRange | null {
  return range && !isSomebodyElseIn(state, range.from, range.to) ? range : null;
}

function ownedLinkAfter(
  owned: OwnedUploadLink,
  tr: Transaction,
  oldState: EditorState,
): OwnedUploadLink | null {
  const label = rangeAfter(owned.label, tr, oldState) ?? droppedCopyOf(owned.label, tr, oldState);
  if (label === null) return null;
  const wrapper = owned.wrapper === null ? null : rangeAfter(owned.wrapper, tr, oldState);
  return {
    label: withTextTypedAtItsEdges(label, tr, oldState),
    replacement: unchangedRange(owned.replacement ?? null, tr, oldState),
    wrapper,
    insertedText: owned.insertedText,
  };
}

function linkMarkOf(node: ProseMirrorNode | null | undefined): Mark | undefined {
  return node?.marks.find((mark) => mark.type.name === 'link');
}

function isTextCarrying(doc: ProseMirrorNode, from: number, to: number, link: Mark): boolean {
  if (from >= to || !doc.resolve(from).sameParent(doc.resolve(to))) return false;
  let carries = true;
  doc.nodesBetween(from, to, (node) => {
    if (node.isBlock) return true;
    carries &&= node.isText && link.isInSet(node.marks);
    return false;
  });
  return carries;
}

function remotelyInsertedRange(
  tr: Transaction,
  oldState: EditorState,
): { from: number; to: number }[] {
  const from = oldState.doc.content.findDiffStart(tr.doc.content);
  const end = oldState.doc.content.findDiffEnd(tr.doc.content);
  if (from === null || end === null) return [];
  return [{ from, to: end.a < from ? from + end.b - end.a : end.b }];
}

function withTextTypedAtItsEdges(
  label: AnchoredRange,
  tr: Transaction,
  oldState: EditorState,
): AnchoredRange {
  if (!tr.docChanged || tr.getMeta(uploadPluginKey) !== undefined) return label;
  let { from, to } = label;
  const typedRanges = isYSyncTransaction(tr)
    ? remotelyInsertedRange(tr, oldState)
    : insertedRanges(tr);
  for (const typed of typedRanges) {
    const atEnd = typed.from === to ? linkMarkOf(tr.doc.resolve(to).nodeBefore) : undefined;
    const atStart = typed.to === from ? linkMarkOf(tr.doc.resolve(from).nodeAfter) : undefined;
    if (atEnd !== undefined && isTextCarrying(tr.doc, typed.from, typed.to, atEnd)) to = typed.to;
    else if (atStart !== undefined && isTextCarrying(tr.doc, typed.from, typed.to, atStart))
      from = typed.from;
  }
  return from === label.from && to === label.to ? label : unanchored(from, to);
}

function holdsUnanchoredUpload(state: EditorState): boolean {
  const pending = uploadPluginKey.getState(state);
  if (!pending) return false;
  for (const { anchors } of pending.uploads.values()) {
    if (anchors === null) return true;
  }
  for (const { label, wrapper, replacement } of pending.links.values()) {
    if (label.relative === null || wrapper?.relative === null || replacement?.relative === null)
      return true;
  }
  return false;
}

function landingUploadOf(meta: UploadMeta | undefined): string | undefined {
  switch (meta?.type) {
    case 'remove':
    case 'link':
      return meta.id;
    case 'add':
    case 'take-back':
    case 'retarget':
    case 'unlink':
    case undefined:
      return undefined;
    default:
      return meta satisfies never;
  }
}

function itemsAround(parent: Item['parent']): Item[] {
  const around: Item[] = [];
  for (let at = parent; at instanceof AbstractType && at._item; at = at._item.parent)
    around.push(at._item);
  return around;
}

function placeAndItsEnclosingBlocks(sync: YSyncPositions, pos: number): RelativePosition[] {
  const place = toRelativePosition(sync, pos);
  const parent = createAbsolutePositionFromRelativePosition(place, sync.doc)?.type ?? null;
  return [place, ...itemsAround(parent).map(({ id }) => new RelativePosition(null, null, id))];
}

function innermostRemaining(
  sync: YSyncPositions,
  anchors: readonly RelativePosition[],
): number | null {
  for (const anchor of anchors) {
    const pos = toAbsolutePosition(sync, anchor);
    if (pos !== null) return pos;
  }
  return null;
}

function isStepOfWriter(tr: Transaction): boolean {
  const origin: Transaction = tr.getMeta('appendedTransaction') ?? tr;
  return (
    (tr.docChanged || tr.selectionSet) &&
    isLocalUserActivityOrigin(origin) &&
    origin.getMeta(uploadPluginKey) === undefined
  );
}

function pendingUploadsAfter(
  uploadsInPageOrder: ReadonlyMap<string, PendingUpload>,
  tr: Transaction,
  landing: string | undefined,
  oldState: EditorState,
): Map<string, PendingUpload> {
  const sync = ySyncPositions(oldState);
  const landingPos = landing === undefined ? undefined : uploadsInPageOrder.get(landing)?.pos;
  const [landed] = landingPos === undefined ? [] : insertedRanges(tr, -1);
  const isWriterBusy = isStepOfWriter(tr);
  const history = undoManagerOf(oldState);
  const undone = history?.undoing ? history.currStackItem : null;
  const mapped = new Map<string, PendingUpload>();
  let shownBeforeLanding = true;
  for (const [id, pending] of uploadsInPageOrder) {
    if (undone?.meta.has(pending.batch)) continue;
    const upload = {
      ...pending,
      replacement: unchangedRange(pending.replacement, tr, oldState),
      isWriterWaiting: pending.isWriterWaiting && !isWriterBusy,
      isCaretBehind: pending.isCaretBehind || (tr.docChanged && pending.pos === landingPos),
    };
    const { pos, anchors } = upload;
    if (!tr.docChanged) {
      const isShared = tr.getMeta('appendedTransaction') === undefined;
      mapped.set(
        id,
        sync && !anchors && isShared
          ? { ...upload, anchors: placeAndItsEnclosingBlocks(sync, pos) }
          : upload,
      );
      continue;
    }
    if (sync && anchors && isYSyncTransaction(tr)) {
      const moved = innermostRemaining(sync, anchors);
      if (moved !== null) {
        mapped.set(id, { ...upload, pos: moved });
        continue;
      }
    }
    if (id === landing) shownBeforeLanding = false;
    const after =
      landed === undefined || pos !== landingPos
        ? placeAfter(tr, pending, isWriterBusy)
        : shownBeforeLanding
          ? landed.from
          : landed.to;
    mapped.set(id, { ...upload, pos: after, anchors: null });
  }
  return mapped;
}

function placeAfter(
  tr: Transaction,
  { pos, beforeTyping, isWriterWaiting }: PendingUpload,
  isWriterBusy: boolean,
): number {
  const [inLine, behindInsert] = [tr.mapping.map(pos, -1), tr.mapping.map(pos, 1)];
  if (tr.before.childCount === 0 || isLeftAtEndOfLine(tr, pos)) return inLine;
  const isCaption =
    beforeTyping &&
    isWriterWaiting &&
    isWriterBusy &&
    tr.getMeta('composition') === undefined &&
    tr.doc.resolve(inLine).sameParent(tr.doc.resolve(behindInsert));
  return isCaption ? inLine : behindInsert;
}

function isLeftAtEndOfLine({ before, doc, mapping }: Transaction, pos: number): boolean {
  const $before = before.resolve(pos);
  if (!$before.parent.isTextblock || $before.parentOffset === 0 || pos !== $before.end())
    return false;
  const container = $before.node(-1);
  if (container.type.name === 'listItem' && container.childCount > 1) return false;
  const $inLine = doc.resolve(mapping.map(pos, -1));
  const opensNextLine = !$inLine.sameParent(doc.resolve(mapping.map(pos, 1)));
  return opensNextLine && $inLine.parent.eq($before.parent);
}

function inPageOrder(uploads: ReadonlyMap<string, PendingUpload>): Map<string, PendingUpload> {
  return new Map([...uploads].sort(([, a], [, b]) => a.pos - b.pos));
}

function skeletonsAt(
  doc: ProseMirrorNode,
  uploads: ReadonlyMap<string, PendingUpload>,
): DecorationSet {
  return DecorationSet.create(
    doc,
    Array.from(uploads, ([id, { pos, widget }]) =>
      Decoration.widget(pos, widget, { key: id, stopEvent: () => true }),
    ),
  );
}

export const uploadDecorationPlugin = new Plugin<UploadPluginState>({
  key: uploadPluginKey,

  view: () => ({
    update(view) {
      if (ySyncPositions(view.state) !== null && holdsUnanchoredUpload(view.state)) {
        view.dispatch(view.state.tr);
      }
    },
  }),

  state: {
    init() {
      return { decorations: DecorationSet.empty, uploads: new Map(), links: new Map() };
    },

    apply(tr, prev, oldState) {
      const meta = tr.getMeta(uploadPluginKey) as UploadMeta | undefined;
      const uploads = pendingUploadsAfter(prev.uploads, tr, landingUploadOf(meta), oldState);
      const links = new Map<string, OwnedUploadLink>();
      for (const [id, owned] of prev.links) {
        const moved = ownedLinkAfter(owned, tr, oldState);
        if (moved !== null) links.set(id, moved);
      }

      switch (meta?.type) {
        case 'add':
          uploads.set(meta.id, {
            beforeTyping: meta.beforeTyping,
            replacement: meta.replacement,
            batch: meta.batch,
            batchesBefore: new Set(
              Array.from(uploads.values(), ({ batch }) => batch).filter((b) => b !== meta.batch),
            ),
            stepsBefore: meta.stepsBefore,
            pos: tr.mapping.map(meta.pos),
            note: meta.note,
            widget: meta.widget,
            anchors: null,
            isWriterWaiting: true,
            isCaretBehind: false,
            isAtCaret: meta.isAtCaret,
            focusedAtStart: meta.focusedAtStart,
          });
          break;
        case 'link':
          links.set(meta.id, meta.owned);
          uploads.delete(meta.id);
          break;
        case 'remove':
          uploads.delete(meta.id);
          break;
        case 'take-back':
          for (const [id, { batch }] of uploads) if (batch === meta.batch) uploads.delete(id);
          break;
        case 'unlink':
          links.delete(meta.id);
          break;
        case 'retarget':
        case undefined:
          break;
        default:
          meta satisfies never;
      }

      const pending = inPageOrder(uploads);
      return { decorations: skeletonsAt(tr.doc, pending), uploads: pending, links };
    },
  },

  props: {
    decorations(state) {
      return uploadPluginKey.getState(state)?.decorations ?? DecorationSet.empty;
    },
  },
});

function placeInHistory(
  undoStack: readonly UndoStep[],
  { stepsBefore, batchesBefore }: PendingUpload,
): number {
  const start = undoStack.findLastIndex((step) => stepsBefore.has(step)) + 1;
  const place = undoStack.findIndex(
    ({ meta }, at) => at >= start && ![...batchesBefore].some((batch) => meta.has(batch)),
  );
  return place === -1 ? undoStack.length : place;
}

export function newestWaitingBatch(
  state: EditorState,
): { readonly batch: symbol; readonly place: number } | undefined {
  const waiting = [...(uploadPluginKey.getState(state)?.uploads.values() ?? [])];
  const newest = waiting.find(({ batch }) =>
    waiting.every((other) => !other.batchesBefore.has(batch)),
  );
  const undoStack = undoManagerOf(state)?.undoStack;
  if (!newest || !undoStack) return undefined;
  return { batch: newest.batch, place: placeInHistory(undoStack, newest) };
}

export function takeBackWaitingBatch(view: EditorView, batch: symbol): void {
  view.dispatch(view.state.tr.setMeta(uploadPluginKey, { type: 'take-back', batch }));
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

function basename(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}

export function wikiEmbedHoldsPath(path: string): boolean {
  return wikiLinkHoldsTarget(path) && resolveAssetBrainPath(path, '', { literal: true }) === path;
}

export function fileCardHoldsPath(path: string, pagePath: string): boolean {
  return wikiEmbedHoldsPath(path) && !resolvesFromPageFolder(path, pagePath);
}

export type WikiEmbedFileKind = NonNullable<PropDefString['wikiEmbedPicker']>;

const WIKI_EMBED_TARGET_SHAPES = {
  image: 'jsx-img',
  video: 'jsx-video',
  audio: 'jsx-audio',
  file: 'jsx-file',
} as const satisfies Record<WikiEmbedFileKind, InsertShape['kind']>;

export function wikiEmbedTargetHolds(
  fileKind: WikiEmbedFileKind,
  path: string,
  pagePath: string,
): boolean {
  return (
    pickInsertShape(path).kind === WIKI_EMBED_TARGET_SHAPES[fileKind] &&
    fileCardHoldsPath(path, pagePath)
  );
}

function resolvesFromPageFolder(path: string, pagePath: string): boolean {
  return !path.includes('/') && pagePath.includes('/');
}

function uploadedFileHref(path: string, parentPath: string): string {
  const relative = shortestImageRef(path, parentPath);
  return resolveAssetBrainPath(relative, parentPath, { literal: false }) === path
    ? relative
    : encodeHrefPath(relative);
}

function splitSegments(p: string): string[] {
  return p.split('/').filter((s) => s !== '');
}

export function shortestImageRef(assetPath: string, mdPath: string): string {
  const assetDir = parentDir(assetPath);
  const mdDir = parentDir(mdPath);
  const assetName = basename(assetPath);
  if (assetDir === mdDir) return assetName;

  const fromParts = splitSegments(mdDir);
  const toParts = splitSegments(assetDir);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const ups = fromParts.length - common;
  const downs = toParts.slice(common);
  if (ups === 0) {
    return `./${[...downs, assetName].join('/')}`;
  }
  return [...new Array(ups).fill('..'), ...downs, assetName].join('/');
}

function documentPathFromEditor(editor: Editor): string | null {
  return getEditorPath(editor);
}

interface InsertShape {
  kind:
    | 'wikiembed'
    | 'jsx-img'
    | 'jsx-video'
    | 'jsx-audio'
    | 'jsx-file'
    | 'markdown-link'
    | 'wiki-link';
  ext: string;
}

export function buildMediaJsxNodeData(
  kind: 'jsx-img' | 'jsx-video' | 'jsx-audio',
  resolvedSrc: string,
): {
  type: 'jsxComponent';
  attrs: {
    componentName: 'img' | 'video' | 'audio';
    kind: 'element';
    attributes: never[];
    sourceRaw: '';
    sourceDirty: true;
    props: Record<string, unknown>;
  };
} {
  const componentName = kind === 'jsx-img' ? 'img' : kind === 'jsx-video' ? 'video' : 'audio';
  return {
    type: 'jsxComponent',
    attrs: {
      componentName,
      kind: 'element',
      attributes: [],
      sourceRaw: '',
      sourceDirty: true,
      props: { src: resolvedSrc },
    },
  };
}

export function pickInsertShape(filename: string): InsertShape {
  const ext = extensionOf(filename);
  if (ext === 'md' || ext === 'mdx') {
    return { kind: 'wiki-link', ext };
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    return { kind: 'jsx-img', ext };
  }
  if (VIDEO_EXTENSIONS.has(ext)) {
    return { kind: 'jsx-video', ext };
  }
  if (AUDIO_EXTENSIONS.has(ext)) {
    return { kind: 'jsx-audio', ext };
  }
  if (FILE_ATTACHMENT_EXTENSIONS.has(ext)) {
    return { kind: 'jsx-file', ext };
  }
  if (WIKI_EMBED_EXTENSIONS.has(ext)) {
    if (DEFAULT_EMIT_FORMAT === 'wikiembed') return { kind: 'wikiembed', ext };
    return { kind: 'markdown-link', ext };
  }
  return { kind: 'markdown-link', ext };
}

export function insertShapeForUpload(assetContentPath: string, parentPath: string): InsertShape {
  const slash = assetContentPath.lastIndexOf('/');
  const shape = pickInsertShape(slash < 0 ? assetContentPath : assetContentPath.slice(slash + 1));
  if (shape.kind === 'jsx-file' && !fileCardHoldsPath(assetContentPath, parentPath))
    return { kind: 'markdown-link', ext: shape.ext };
  if (shape.kind === 'wikiembed' && !wikiEmbedHoldsPath(assetContentPath))
    return { kind: 'markdown-link', ext: shape.ext };
  return shape;
}

export function shapeAsLink(shape: InsertShape): InsertShape {
  return shape.kind.startsWith('jsx-') ? { ...shape, kind: 'markdown-link' } : shape;
}

export function shapeInCell(shape: InsertShape): InsertShape {
  return shape.kind === 'jsx-img' ? shape : shapeAsLink(shape);
}

export function pictureInLine(path: string): JSONContent {
  const name = basename(path);
  const alt = name.slice(0, name.lastIndexOf('.')) || name;
  return { type: 'image', attrs: { src: mediaSrcOfAssetPath(path), alt } };
}

type AssetUploadRefusal =
  | { readonly kind: 'not-editable' }
  | { readonly kind: 'single-file' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'storage-limit'; readonly limit: StorageRefusedLimit };

interface UploadAccess {
  readonly editable: boolean;
  readonly singleFile: boolean;
}

function uploadAccess(editor: Editor): UploadAccess {
  return { editable: editor.isEditable, singleFile: getEditorSingleFileMode(editor) };
}

function assetUploadRefusal(
  access: UploadAccess,
  files?: readonly File[],
): AssetUploadRefusal | null {
  if (!access.editable) return { kind: 'not-editable' };
  if (access.singleFile) return { kind: 'single-file' };
  if (!getFileOpsCapabilities().upload) return { kind: 'unavailable' };
  const limit = files === undefined ? null : storageLimitRefusingAny(files.map(uploadActionOf));
  return limit === null ? null : { kind: 'storage-limit', limit };
}

export function assetUploadAdmissible(editor: Editor, files: readonly File[]): boolean {
  return assetUploadRefusal(uploadAccess(editor), files) === null;
}

export function admitAssetUpload(editor: Editor, files?: readonly File[]): boolean {
  return admitPageUpload(uploadAccess(editor), files);
}

export function admitPageUpload(access: UploadAccess, files?: readonly File[]): boolean {
  const refusal = assetUploadRefusal(access, files);
  if (refusal === null) return true;
  switch (refusal.kind) {
    case 'not-editable':
      break;
    case 'single-file':
      toast.show({ title: singleFileUploadMessage(), tone: 'error' });
      break;
    case 'unavailable':
      toast.show({
        title: fileOpsWaitForSetup() ? uploadsWhileSettingUpMessage() : uploadsUnavailableMessage(),
        tone: 'error',
      });
      break;
    case 'storage-limit':
      showWorkspaceStorageRefusal(refusal.limit);
      break;
  }
  return false;
}

function aboveEmptyLine(state: EditorState, pos: number): number {
  const $pos = state.doc.resolve(pos);
  const { parent } = $pos;
  const uploads = uploadPluginKey.getState(state)?.uploads.values() ?? [];
  const isEmptyLine =
    parent.type.name === 'paragraph' &&
    parent.content.size === 0 &&
    Array.from(uploads).every((upload) => upload.pos !== pos);
  if (!isEmptyLine) return pos;
  const container = $pos.node(-1).type.name;
  const isFirstLineOfStep = container === 'listItem' && $pos.index(-1) === 0;
  if (isFirstLineOfStep || cellAround($pos)) return pos;
  return $pos.before();
}

function isOwnBlock(fileName: string): boolean {
  return pickInsertShape(fileName).kind.startsWith('jsx-');
}

interface UploadOrigin {
  readonly selectedTo?: number;
  readonly entry?: EditorUploadEntry;
  readonly batch?: symbol;
  readonly intake?: PastedUploadIntake;
}

interface UploadSite {
  readonly pageId: string | null;
  readonly isDestroyed: boolean;
  onDestroy(listener: () => void): () => void;
  teardownCause(): EditorTeardownCause;
  linkedAssetPaths(): readonly string[];
  insert(link: UploadedLink): void;
  retarget(from: string, to: string): void;
  remove(path: string, undoable: boolean): void;
  clear(): void;
  forget(completedPath?: string): void;
}

export async function uploadAndInsert(
  file: File,
  editor: Editor,
  insertPos: number,
  origin: UploadOrigin = {},
): Promise<void> {
  if (!admitAssetUpload(editor, [file])) return;
  const parentPath = documentPathFromEditor(editor);
  if (!parentPath) {
    toast.show({ title: t`Cannot upload: no document is open`, tone: 'error' });
    return;
  }
  return uploadAt(file, parentPath, origin, (id, widget) =>
    pageUploadSite(editor, parentPath, file, insertPos, origin, id, widget),
  );
}

function pictureReplacement(state: EditorState): AnchoredRange | null {
  const { selection } = state;
  if (selection.empty || selection.ranges.length !== 1) return null;
  const lines = onlySelectedLines(state)?.selection;
  if (!lines || lines.empty || [lines.$from, lines.$to].some(isInCellCodeOrNote)) return null;
  return freeRange(state, anchorRange(state, lines.from, lines.to));
}

function isInCellCodeOrNote($pos: ResolvedPos): boolean {
  if (hiddenNoteAround($pos, $pos)) return true;
  for (let depth = $pos.depth; depth > 0; depth--) {
    const { spec, name } = $pos.node(depth).type;
    if (spec.tableRole || spec.code || name === 'commentBlock') return true;
  }
  return false;
}

function pageUploadSite(
  editor: Editor,
  parentPath: string,
  file: File,
  insertPos: number,
  origin: UploadOrigin,
  uploadId: string,
  skeletonWidget: HTMLElement,
): UploadSite {
  const { selection } = editor.state;
  const { $from } = selection;
  const isBehindAllWords = !$from.parent.isTextblock || $from.nodeAfter === null;
  const isAtCaret = selection.empty && $from.pos === insertPos && isBehindAllWords;
  const place = isOwnBlock(file.name) ? aboveEmptyLine(editor.state, insertPos) : insertPos;

  const { doc } = editor.state;
  const $pos = doc.resolve(insertPos);
  const $selectedTo = doc.resolve(origin.selectedTo ?? insertPos);
  const note =
    hiddenNoteAround($pos, $pos) ??
    hiddenNoteAround($pos, $selectedTo) ??
    ($from.pos === insertPos ? switchedOnNote(editor.state) : undefined);
  const picture =
    origin.entry === 'paste' &&
    !note &&
    file.size > 0 &&
    pickInsertShape(file.name).kind === 'jsx-img';
  const history = undoManagerOf(editor.state);
  history?.stopCapturing();
  editor.view.dispatch(
    editor.state.tr.setMeta(uploadPluginKey, {
      type: 'add',
      beforeTyping:
        picture &&
        selection.empty &&
        $pos.parent.type.name === 'paragraph' &&
        $pos.parent.content.size > 0,
      replacement: picture ? pictureReplacement(editor.state) : null,
      batch: origin.batch ?? Symbol(),
      stepsBefore: new WeakSet(history?.undoStack),
      id: uploadId,
      pos: place,
      note,
      widget: skeletonWidget,
      isAtCaret,
      focusedAtStart: document.activeElement,
    }),
  );

  return {
    pageId: getEditorPageId(editor),
    get isDestroyed() {
      return editor.isDestroyed;
    },
    onDestroy(listener) {
      editor.on('destroy', listener);
      return () => editor.off('destroy', listener);
    },
    teardownCause: () => editorTeardownCause(editor),
    linkedAssetPaths: () => pageLinkedAssetPaths(editor),
    insert: (link) => insertUploadedLink(editor, uploadId, place, link),
    retarget: (from, to) => retargetOwnUploadLink(editor, uploadId, parentPath, from, to),
    remove: (path, undoable) =>
      removeOwnUploadLink(editor, uploadId, parentPath, path, { undoable }),
    clear: () => clearSkeleton(editor, uploadId),
    forget: (completed) => forgetOwnUploadLink(editor, uploadId, parentPath, completed),
  };
}

export async function uploadAt(
  file: File,
  parentPath: string,
  origin: UploadOrigin,
  start: (id: string, widget: HTMLElement) => UploadSite,
): Promise<void> {
  const attempt = noteUploadAttempt(file, origin.entry, { documentPath: parentPath });
  const skeletonWidget = createSkeletonWidget(file);
  const editor = start(attempt.id, skeletonWidget);
  const { pageId } = editor;
  const releasePage = holdPage(parentPath);
  let written: DaemonWrite;
  try {
    written = await writeThroughDaemon(
      file,
      {
        parentPath,
        linksPage: true,
        ...(pageId === null ? {} : { pageId }),
        ...(origin.intake === undefined ? {} : { intake: origin.intake }),
      },
      { linkedAssetPaths: editor.linkedAssetPaths },
    );
    if (written.kind !== 'not-active')
      await insertDaemonWrite(editor, attempt, file, parentPath, written);
  } finally {
    releasePage();
  }
  if (written.kind === 'not-active') {
    await uploadCloudAndInsert(
      file,
      editor,
      { parentPath, ...(origin.intake === undefined ? {} : { intake: origin.intake }) },
      attempt,
      skeletonWidget,
    );
  }
}

function announceDeduped(assetContentPath: string): void {
  if (DEFAULT_DEDUP_UI === 'silent') return;
  const path = renderFilePath(assetContentPath);
  toast.show({
    title: renderLocalizedMessage(msg({ message: 'Already at {assetContentPath} — reusing.' }), {
      assetContentPath: path,
    }),
    tone: 'info',
  });
}

interface EditorLifetime {
  readonly signal: AbortSignal;
  release(): void;
}

function editorLifetime(editor: UploadSite): EditorLifetime {
  const controller = new AbortController();
  const release = editor.onDestroy(() => controller.abort());
  return { signal: controller.signal, release };
}

function daemonFollowLifetime(
  editor: UploadSite,
  brainUrl: string,
  relPath: string,
  parentPath: string,
): EditorLifetime {
  const lifetime = editorLifetime(editor);
  const releaseLease = holdDaemonLinkLease(brainUrl, relPath, parentPath);
  return {
    signal: lifetime.signal,
    release: () => {
      lifetime.release();
      releaseLease();
    },
  };
}

async function insertDaemonWrite(
  editor: UploadSite,
  attempt: UploadAttempt,
  file: File,
  parentPath: string,
  written: Exclude<DaemonWrite, { readonly kind: 'not-active' }>,
): Promise<void> {
  noteDaemonUploadSettled(attempt, written);
  if (written.kind === 'refused') {
    const copy = daemonWriteRefusalCopy(written.refusal, file.name);
    if (!editor.isDestroyed) editor.clear();
    toastUploadFailure(copy);
    return;
  }
  if (editor.isDestroyed) {
    toastLinkNotAdded(written.path, parentPath, attempt.brain);
    return;
  }
  const linkTo = (path: string, track: boolean): UploadedLink => ({
    fileName: file.name,
    fileSize: file.size,
    brain: attempt.brain,
    parentPath,
    assetContentPath: path,
    pagePath: written.page ? pagePathOf(path) : undefined,
    shape: insertShapeForUpload(path, parentPath),
    track,
  });
  if (written.page) {
    editor.insert(linkTo(written.path, false));
    return;
  }
  if (written.deduped) {
    announceDeduped(written.path);
    editor.insert(linkTo(written.path, false));
    recordAssetLinkInserted('existing');
    return;
  }
  const lifetime = daemonFollowLifetime(editor, written.projectUrl, written.path, parentPath);
  const reserved = await waitForLinkTarget(written.path, CLOUD_ASSET_LINK_WAIT_MS, lifetime.signal);
  if (editor.isDestroyed) {
    lifetime.release();
    toastLinkNotAdded(written.path, parentPath, attempt.brain);
    return;
  }
  if (reserved?.deduped === true) {
    lifetime.release();
    announceDeduped(reserved.path);
    editor.insert(linkTo(reserved.path, false));
    recordAssetLinkInserted('reserved');
    return;
  }
  const linked = reserved?.path ?? written.path;
  const isSettled = reserved?.isSettled === true;
  editor.insert(linkTo(linked, !isSettled));
  recordAssetLinkInserted(reserved === null ? 'local' : 'reserved');
  if (isSettled) lifetime.release();
  else void followDaemonUpload(editor, written.path, linked, lifetime);
}

async function followDaemonUpload(
  editor: UploadSite,
  localPath: string,
  linkedPath: string,
  lifetime: EditorLifetime,
): Promise<void> {
  let linked = linkedPath;
  let completed: string | null = null;
  const untrack = trackOwnDaemonLink(localPath, {
    remove: () => {
      if (!editor.isDestroyed) editor.remove(linked, true);
    },
  });
  const follow = (path: string | null): void => {
    if (path === null || path === linked || editor.isDestroyed) return;
    editor.retarget(linked, path);
    linked = path;
  };
  try {
    const reserved = await waitForCreated(localPath, Number.POSITIVE_INFINITY, lifetime.signal);
    follow(reserved?.path ?? null);
    if (reserved === null) return;
    completed = reserved.isSettled
      ? reserved.path
      : await waitForSettled(localPath, lifetime.signal);
    follow(completed);
  } finally {
    untrack();
    lifetime.release();
    if (!editor.isDestroyed && !daemonUploadRemovalPending(localPath)) {
      editor.forget(completed ?? undefined);
    }
  }
}

async function uploadCloudAndInsert(
  file: File,
  editor: UploadSite,
  target: CloudUploadTarget,
  attempt: UploadAttempt,
  skeleton: HTMLElement,
): Promise<void> {
  const uploadId = attempt.id;
  const parentPath = target.parentPath;
  if (editor.isDestroyed) {
    noteUploadFailed(attempt, { route: 'cloud', reason: 'cancelled' });
    toast.show({
      title: uploadCancelledMessage(editor.teardownCause(), file.name),
      tone: 'warning',
    });
    return;
  }
  let upload = EDITOR_UPLOAD_START;
  const logFailure = (failed: Extract<CloudUploadResult, { readonly kind: 'failed' }>): void => {
    console.error('[uploadAndInsert] cloud upload failed', {
      uploadId,
      documentPath: parentPath,
      failure: failed.failure,
    });
  };
  const perform = (effect: EditorUploadEffect): void => {
    switch (effect.kind) {
      case 'none':
        return;
      case 'show-skeleton':
        if (effect.waiting) showSkeletonWaiting(skeleton);
        else showSkeletonLoading(skeleton, file.name);
        return;
      case 'insert-link': {
        const link = effect.link;
        if (link.deduped) announceDeduped(link.path);
        editor.insert({
          fileName: file.name,
          fileSize: file.size,
          brain: attempt.brain,
          parentPath,
          assetContentPath: link.path,
          pagePath: link.documentPath,
          shape: insertShapeForUpload(link.path, parentPath),
          track: !link.deduped,
        });
        return;
      }
      case 'retarget-link':
        editor.retarget(effect.from, effect.to);
        return;
      case 'clear-page':
        editor.clear();
        if (effect.linkPath !== undefined) editor.remove(effect.linkPath, true);
        return;
      case 'cancel-upload':
        handle.cancel();
        return;
      case 'release':
        editor.forget(effect.completedPath);
        editor.clear();
        return;
      case 'fail-in-page':
        logFailure(effect.failed);
        if (effect.linkPath !== undefined) editor.remove(effect.linkPath, false);
        editor.clear();
        toastUploadFailure(() => effect.failed.copy);
        return;
      case 'fail-off-page':
        logFailure(effect.failed);
        toastUploadFailure(() => effect.failed.copy);
        return;
      case 'tell-cancelled':
        toast.show({ title: uploadCancelledMessage(effect.cause, file.name), tone: 'warning' });
        return;
      default:
        effect satisfies never;
    }
  };
  const on = (event: EditorUploadEvent): void => {
    const next = transitionEditorUpload(upload, event);
    upload = next.state;
    perform(next.effect);
  };
  const handle = cloudUploadQueue().enqueue(file, target, {
    onLinkReady: (link) => on({ kind: 'link-ready', link }),
    onLinkMoved: (_from, to) => on({ kind: 'link-moved', path: to.path }),
    onWaiting: (waiting) => on({ kind: 'waiting', waiting }),
    onCancel: () => on({ kind: 'cancelled' }),
  });
  const unsubscribeDestroy = editor.onDestroy(() =>
    on({ kind: 'editor-destroyed', cause: editor.teardownCause() }),
  );
  const unsubscribeLocale = i18n.on('change', () => {
    if (upload.kind === 'skeleton' && upload.waiting) updateSkeletonWaitingLabel(skeleton);
  });
  const result = await handle.settled;
  unsubscribeLocale();
  unsubscribeDestroy();
  noteCloudUploadSettled(attempt, result);
  on({ kind: 'settled', result });
}

interface UploadedLink {
  readonly fileName: string;
  readonly fileSize: number;
  readonly brain: ShownBrain | null;
  readonly parentPath: string;
  readonly assetContentPath: string;
  readonly pagePath: string | undefined;
  readonly shape: InsertShape;
  readonly track: boolean;
}

function pagePathOf(path: string): string | undefined {
  return isPagePath(path) ? path : undefined;
}

function insertedRanges(tr: Transaction, endSide = 1): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = [];
  tr.mapping.maps.forEach((stepMap, index) => {
    const later = tr.mapping.slice(index + 1);
    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      ranges.push({ from: later.map(newStart, -1), to: later.map(newEnd, endSide) });
    });
  });
  return ranges;
}

function insertedJsxNode(tr: Transaction, resolvedSrc: string): OwnedUploadLink | undefined {
  let found: OwnedUploadLink | undefined;
  for (const { from, to } of insertedRanges(tr)) {
    tr.doc.nodesBetween(from, to, (node, pos) => {
      if (found !== undefined) return false;
      if (pos < from || node.type.name !== 'jsxComponent') return true;
      const props = node.attrs.props as Record<string, unknown> | null | undefined;
      if (props?.src !== resolvedSrc) return true;
      found = { label: unanchored(pos, pos + node.nodeSize), wrapper: null, insertedText: '' };
      return false;
    });
  }
  return found;
}

function insertedContent(tr: Transaction): OwnedUploadLink | undefined {
  const [created] = insertedRanges(tr);
  if (created === undefined) return undefined;
  const { from, to } = created;
  const node = tr.doc.nodeAt(from);
  if (node?.isTextblock && node.content.size > 0 && from + node.nodeSize === to) {
    return {
      label: unanchored(from + 1, to - 1),
      wrapper: unanchored(from, to),
      insertedText: tr.doc.textBetween(from + 1, to - 1),
    };
  }
  return { label: unanchored(from, to), wrapper: null, insertedText: tr.doc.textBetween(from, to) };
}

function reportPendingSelection(view: EditorView): void {
  if (view.hasFocus() && !view.composing)
    view.dom.ownerDocument.dispatchEvent(new Event('selectionchange'));
}

function isKeyboardElsewhere({ dom }: EditorView, focusedAtStart: Element | null): boolean {
  const { activeElement, body } = dom.ownerDocument;
  if (activeElement === null || activeElement === body || activeElement === dom) return false;
  if (activeElement !== focusedAtStart) return true;
  const isField = activeElement.matches('input, textarea, select');
  return isField || (activeElement instanceof HTMLElement && activeElement.isContentEditable);
}

function selectionBeside(selection: Selection, { doc, mapping }: Transaction): Selection | null {
  if (!(selection instanceof TextSelection)) return selection.map(doc, mapping);
  const { from, to, anchor, head } = selection;
  if (from === to && mapping.mapResult(from).deletedAcross) return null;
  const end = mapping.map(to, -1);
  const start = from === to ? end : mapping.map(from, 1);
  const [$start, $end] = [doc.resolve(start), doc.resolve(end)];
  return anchor <= head ? TextSelection.between($start, $end) : TextSelection.between($end, $start);
}

function caretBehind({ doc }: Transaction, end: number): Selection | null {
  return caretAfterBlock(doc.resolve(end));
}

function splitsOrStandsIn(newer: UndoStep, landing: UndoStep, { store }: Doc): boolean {
  if (landing.deletions.clients.size > 0) return true;
  return Array.from(landing.insertions.clients).some(([client, runs]) =>
    runs.some(({ clock, len }) => {
      for (let at = clock; at < clock + len; ) {
        const item = getItem(store, createID(client, at));
        if (itemsAround(item.parent).some(({ id }) => isDeleted(newer.insertions, id))) return true;
        for (let gone = item.right; gone?.deleted; gone = gone.right)
          if (isDeleted(newer.deletions, gone.id)) return true;
        at = item.id.clock + item.length;
      }
      return false;
    }),
  );
}

function replacesWorkOf(newer: UndoStep, rename: UndoStep): boolean {
  return Array.from(rename.deletions.clients).some(([client, gone]) => {
    const added = newer.insertions.clients.get(client) ?? [];
    return gone.some(({ clock, len }) =>
      added.some((run) => run.clock < clock + len && clock < run.clock + run.len),
    );
  });
}

function keepingRedo(history: UndoManager | undefined, change: () => void): void {
  if (!history) {
    change();
    return;
  }
  const { redoStack } = history;
  history.redoStack = [];
  try {
    change();
  } finally {
    history.redoStack = redoStack;
  }
}

function recordUpload(
  state: EditorState,
  uploadId: string,
  pending: PendingUpload | undefined,
  change: () => void,
): void {
  const history = undoManagerOf(state);
  const newest = history?.undoStack.at(-1);
  runAsOwnUndoStep(history, () => keepingRedo(history, change));
  const step = history?.undoStack.at(-1);
  if (!history || !step || step === newest) return;
  const { undoStack } = history;
  undoStack.pop();
  const joinable =
    undoStack.findLast(({ meta }) => meta.has(uploadId)) ??
    undoStack.findLast(({ meta }) => pending && meta.has(pending.batch));
  const madeAt = pending ? placeInHistory(undoStack, pending) : undoStack.length;
  const place = joinable ? undoStack.indexOf(joinable) + 1 : madeAt;
  const staysNewest = undoStack
    .slice(place)
    .some((newer) =>
      pending ? splitsOrStandsIn(newer, step, history.doc) : replacesWorkOf(newer, step),
    );
  if (joinable && !staysNewest) {
    joinable.meta.set(uploadId, true);
    joinable.insertions = mergeDeleteSets([joinable.insertions, step.insertions]);
    joinable.deletions = mergeDeleteSets([joinable.deletions, step.deletions]);
    return;
  }
  step.meta.set(uploadId, true);
  if (pending) step.meta.set(pending.batch, true);
  undoStack.splice(staysNewest ? undoStack.length : place, 0, step);
}

function insertUploadedLink(
  editor: Editor,
  uploadId: string,
  insertPos: number,
  link: UploadedLink,
): void {
  const { fileName, fileSize, parentPath, assetContentPath } = link;
  noteUploadedAssetLinks([assetContentPath]);
  reportPendingSelection(editor.view);
  const { state } = editor;
  const uploads = uploadPluginKey.getState(state)?.uploads;
  const pending = uploads?.get(uploadId);
  if (uploads && !pending) return;
  const mappedPos = pending?.pos ?? insertPos;
  const isWriterWaiting = pending?.isWriterWaiting ?? true;
  const isAtCaret = pending?.isAtCaret ?? false;
  const focusedAtStart = pending?.focusedAtStart ?? null;
  const $place = state.doc.resolve(mappedPos);
  const cell = cellAround($place);
  const shapeInPlace = cell ? shapeInCell(link.shape) : link.shape;
  const shape = pending?.note ? shapeAsLink(link.shape) : shapeInPlace;

  const tr = state.tr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId });

  const relPath = uploadedFileHref(assetContentPath, parentPath);

  const resolvedSrc = `/${assetContentPath}`;
  const mediaSrc = mediaSrcOfAssetPath(assetContentPath);

  const track = (target: Transaction, owned: OwnedUploadLink | undefined) => {
    if (link.track && owned !== undefined) {
      target.setMeta(uploadPluginKey, { type: 'link', id: uploadId, owned });
    }
  };

  const insertBlock = (content: JSONContent, src: string) => {
    const landing = editor.chain().command(({ tr: chainTr }) => {
      chainTr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId });
      return true;
    });
    if (isWriterWaiting && !isKeyboardElsewhere(editor.view, focusedAtStart)) landing.focus();
    landing.insertContentAt(mappedPos, content).command(({ tr: chainTr, dispatch }) => {
      if (!dispatch) return true;
      const owned = insertedJsxNode(chainTr, src);
      const isCaretFurtherDown = isAtCaret && state.selection.from > mappedPos;
      const staysPut = !isWriterWaiting || isCaretFurtherDown;
      const kept = staysPut ? selectionBeside(state.selection, chainTr) : null;
      const place = isAtCaret ? caretOnLineBelow : caretBehind;
      const selection = kept ?? (owned && place(chainTr, owned.label.to));
      if (selection) chainTr.setSelection(selection);
      const marked = freeRange(state, pending?.replacement ?? null);
      if (owned && shape.kind === 'jsx-img' && marked && autonomousFragmentEditAllowed(editor)) {
        const replacement = unchangedRange(marked, chainTr, state);
        if (link.track) track(chainTr, { ...owned, replacement });
        else if (replacement) replaceWithPicture(chainTr, state, replacement, owned.label.to);
      } else track(chainTr, owned);
      return true;
    });
    recordUpload(state, uploadId, pending, () => landing.run());
    if (editor.state.doc !== state.doc) return;
    clearSkeleton(editor, uploadId);
    toastLinkNotAdded(assetContentPath, parentPath, link.brain);
  };

  if (shape.kind === 'jsx-file') {
    const jsxNode = state.schema.nodes.jsxComponent;
    if (!jsxNode) {
      console.error('[uploadAndInsert] jsxComponent node missing from schema');
      showError(editor, uploadId);
      return;
    }
    const fileNodeData = {
      type: 'jsxComponent' as const,
      attrs: {
        componentName: 'WikiEmbedFile',
        kind: 'element' as const,
        attributes: [],
        sourceRaw: '',
        sourceDirty: true,
        props: {
          src: resolvedSrc,
          target: assetContentPath,
          alias: null,
          anchor: null,
          size: formatFileSize(fileSize),
        },
      },
    };
    insertBlock(fileNodeData, resolvedSrc);
    return;
  }

  if (
    !cell &&
    (shape.kind === 'jsx-img' || shape.kind === 'jsx-video' || shape.kind === 'jsx-audio')
  ) {
    const jsxNode = state.schema.nodes.jsxComponent;
    if (!jsxNode) {
      console.error('[uploadAndInsert] jsxComponent node missing from schema');
      showError(editor, uploadId);
      return;
    }
    const childData = buildMediaJsxNodeData(shape.kind, mediaSrc);

    insertBlock(childData, mediaSrc);
    return;
  }

  if ($place.parent.type.spec.code) {
    clearSkeleton(editor, uploadId);
    toastLinkNotAdded(assetContentPath, parentPath, link.brain);
    return;
  }

  if (shape.kind === 'jsx-img') {
    tr.insert(mappedPos, state.schema.nodeFromJSON(pictureInLine(assetContentPath)));
  } else if (shape.kind === 'wikiembed') {
    const node = state.schema.nodes.wikiLinkEmbed;
    if (!node) {
      console.error('[uploadAndInsert] wikiLinkEmbed node missing from schema');
      showError(editor, uploadId);
      return;
    }
    tr.insert(
      mappedPos,
      node.create({
        target: assetContentPath,
        alias: null,
        anchor: null,
        resolvedSrc,
      }),
    );
  } else if (shape.kind === 'wiki-link' && link.pagePath !== undefined) {
    const wikiLinkNode = state.schema.nodes.wikiLink;
    if (!wikiLinkNode) {
      console.error('[uploadAndInsert] wikiLink node missing from schema');
      showError(editor, uploadId);
      return;
    }
    tr.insert(
      mappedPos,
      wikiLinkNode.create({
        target: link.pagePath,
        alias: null,
        anchor: null,
      }),
    );
  } else {
    const linkMark = state.schema.marks.link;
    if (linkMark) {
      const text = state.schema.text(escapeNameForDisplay(fileName), [
        linkMark.create({ href: relPath }),
      ]);
      tr.insert(mappedPos, text);
    } else {
      tr.insert(mappedPos, state.schema.text(escapeNameForDisplay(fileName)));
    }
  }
  const owned = insertedContent(tr);
  if (pending?.note && owned) tr.addMark(owned.label.from, owned.label.to, pending.note);
  track(tr, owned);
  const staysBehind = pending?.isCaretBehind && state.selection.from > mappedPos;
  const behind =
    cell && owned && !staysBehind ? TextSelection.create(tr.doc, owned.label.to) : null;
  const selection = isWriterWaiting ? behind : selectionBeside(state.selection, tr);
  if (selection) tr.setSelection(selection);

  recordUpload(state, uploadId, pending, () => editor.view.dispatch(tr));
  if (cell && isWriterWaiting && !isKeyboardElsewhere(editor.view, focusedAtStart))
    editor.view.focus();
}

type OwnUploadLinkHit =
  | { readonly kind: 'linkedText'; readonly mark: Mark }
  | {
      readonly kind: 'jsxComponent' | 'wikiLinkEmbed' | 'image';
      readonly node: ProseMirrorNode;
      readonly pos: number;
    };

function ownUploadLinkAt(
  node: ProseMirrorNode,
  pos: number,
  path: string,
  relPath: string,
): OwnUploadLinkHit | undefined {
  if (node.type.name === 'jsxComponent') {
    const props = node.attrs.props as Record<string, unknown> | null | undefined;
    return props?.src === `/${path}` || props?.src === mediaSrcOfAssetPath(path)
      ? { kind: 'jsxComponent', node, pos }
      : undefined;
  }
  if (node.type.name === 'wikiLinkEmbed')
    return node.attrs.resolvedSrc === `/${path}` ? { kind: 'wikiLinkEmbed', node, pos } : undefined;
  if (node.type.name === 'image')
    return node.attrs.src === mediaSrcOfAssetPath(path) ? { kind: 'image', node, pos } : undefined;
  if (!node.isText) return undefined;
  const mark = node.marks.find(
    (candidate) => candidate.type.name === 'link' && candidate.attrs.href === relPath,
  );
  return mark === undefined ? undefined : { kind: 'linkedText', mark };
}

function ownUploadLinkIn(
  doc: ProseMirrorNode,
  label: AnchoredRange,
  path: string,
  relPath: string,
): OwnUploadLinkHit | undefined {
  let hit: OwnUploadLinkHit | undefined;
  doc.nodesBetween(label.from, label.to, (node, pos) => {
    if (hit !== undefined) return false;
    hit = ownUploadLinkAt(node, pos, path, relPath);
    return hit === undefined;
  });
  return hit;
}

function onlyShortens(text: string, original: string): boolean {
  const kept = [...text];
  let next = 0;
  for (const char of original) if (kept[next] === char) next += 1;
  return next === kept.length;
}

function removeOwnLabel(tr: Transaction, owned: OwnedUploadLink, hit: OwnUploadLinkHit): void {
  if (hit.kind !== 'linkedText') {
    tr.delete(hit.pos, hit.pos + hit.node.nodeSize);
    return;
  }
  const { from, to } = owned.label;
  if (onlyShortens(tr.doc.textBetween(from, to), owned.insertedText)) tr.delete(from, to);
  else tr.removeMark(from, to, hit.mark);
}

function removeEmptyWrapper(tr: Transaction, wrapper: AnchoredRange | null): void {
  if (wrapper === null) return;
  const from = tr.mapping.map(wrapper.from, 1);
  const node = tr.doc.nodeAt(from);
  if (node?.isTextblock && node.content.size === 0) tr.delete(from, from + node.nodeSize);
}

function removeOwnUploadLink(
  editor: Editor,
  uploadId: string,
  parentPath: string,
  path: string,
  { undoable = true }: { readonly undoable?: boolean } = {},
): void {
  const { state } = editor;
  const owned = uploadPluginKey.getState(state)?.links.get(uploadId);
  const tr = state.tr.setMeta(uploadPluginKey, { type: 'unlink', id: uploadId });
  const hit =
    owned === undefined
      ? undefined
      : ownUploadLinkIn(state.doc, owned.label, path, uploadedFileHref(path, parentPath));
  if (owned !== undefined && hit !== undefined) {
    removeOwnLabel(tr, owned, hit);
    removeEmptyWrapper(tr, owned.wrapper);
  }
  if (!undoable) tr.setMeta('addToHistory', false);
  editor.view.dispatch(tr);
}

function retargetOwnUploadLink(
  editor: Editor,
  uploadId: string,
  parentPath: string,
  fromPath: string,
  toPath: string,
): void {
  const { state } = editor;
  const owned = uploadPluginKey.getState(state)?.links.get(uploadId);
  if (owned === undefined) return;
  const hit = ownUploadLinkIn(
    state.doc,
    owned.label,
    fromPath,
    uploadedFileHref(fromPath, parentPath),
  );
  if (hit === undefined) return;
  const tr = state.tr.setMeta(uploadPluginKey, { type: 'retarget' });
  switch (hit.kind) {
    case 'linkedText': {
      const { from, to } = owned.label;
      tr.removeMark(from, to, hit.mark).addMark(
        from,
        to,
        hit.mark.type.create({ ...hit.mark.attrs, href: uploadedFileHref(toPath, parentPath) }),
      );
      break;
    }
    case 'jsxComponent': {
      const { node, pos } = hit;
      const props: Record<string, unknown> = {
        ...(node.attrs.props as Record<string, unknown>),
        src: mediaSrcOfAssetPath(toPath),
      };
      if (node.attrs.componentName === 'WikiEmbedFile') {
        props.src = `/${toPath}`;
        props.target = toPath;
      }
      setNodeAttrsKeepingSelection(tr, pos, { ...node.attrs, props, sourceDirty: true });
      break;
    }
    case 'wikiLinkEmbed':
      setNodeAttrsKeepingSelection(tr, hit.pos, {
        ...hit.node.attrs,
        target: toPath,
        resolvedSrc: `/${toPath}`,
      });
      break;
    case 'image':
      setNodeAttrsKeepingSelection(tr, hit.pos, {
        ...hit.node.attrs,
        src: mediaSrcOfAssetPath(toPath),
      });
      break;
    default:
      hit satisfies never;
  }
  recordUpload(state, uploadId, undefined, () => editor.view.dispatch(tr));
}

function replaceWithPicture(
  tr: Transaction,
  state: EditorState,
  { from, to }: AnchoredRange,
  end: number,
): void {
  if (from < end) return;
  if (from === end && to === tr.doc.content.size) {
    tr.replaceWith(from, to, tr.doc.type.schema.nodes.paragraph.create());
    return;
  }
  const atPicture = tr.selection.empty && tr.selection.from === end;
  const [$from, $to] = [tr.doc.resolve(from), tr.doc.resolve(to)];
  const stepsBefore = tr.mapping.maps.length;
  const $end = state.doc.resolve(tr.mapping.slice(0, stepsBefore).invert().map(to));
  tr.delete(from, to);
  const cut = new Mapping(tr.mapping.maps.slice(stepsBefore));
  keepItemsBelow(tr, cut, $from, $to, (depth) => mayHoldWordsOfOthers(state, $end, depth));
  const $gap = tr.doc.resolve(from);
  if ($gap.parent.type.name === 'heading' && $gap.parent.content.size === 0)
    tr.setNodeMarkup($gap.before(), tr.doc.type.schema.nodes.paragraph);
  if (atPicture) {
    const caret = caretOnLineBelow(tr, end);
    if (caret) tr.setSelection(caret);
  }
}

function forgetOwnUploadLink(
  editor: Editor,
  uploadId: string,
  parentPath: string,
  completed?: string,
): void {
  const { state } = editor;
  const owned = uploadPluginKey.getState(state)?.links.get(uploadId);
  if (!owned) return;
  const tr = state.tr.setMeta(uploadPluginKey, { type: 'unlink', id: uploadId });
  const marked = freeRange(state, owned.replacement ?? null);
  if (
    completed &&
    marked &&
    marked.from >= owned.label.to &&
    editor.isEditable &&
    autonomousFragmentEditAllowed(editor) &&
    ownUploadLinkIn(state.doc, owned.label, completed, uploadedFileHref(completed, parentPath))
      ?.kind === 'jsxComponent'
  ) {
    const lines = linesAboveLastOne(state.doc, marked);
    replaceWithPicture(tr, state, lines ?? marked, owned.label.to);
    recordUpload(state, uploadId, undefined, () => {
      editor.view.dispatch(tr);
      if (!lines) return;
      const [$to, last] = [state.doc.resolve(marked.to), tr.mapping.map(lines.to)];
      const words = last - lines.to + $to.start();
      editor.view.dispatch(editor.state.tr.delete(words, words + $to.parentOffset));
    });
  } else editor.view.dispatch(tr);
}

function linesAboveLastOne(
  doc: ProseMirrorNode,
  { from, to }: AnchoredRange,
): AnchoredRange | null {
  const [$from, $to] = [doc.resolve(from), doc.resolve(to)];
  const depth = $from.sharedDepth(to) + 1;
  if ($from.depth < depth || $from.parentOffset > 0 || to === $to.end()) return null;
  for (let inside = depth; inside < $to.depth; inside++) if ($to.index(inside) > 0) return null;
  return unanchored($from.depth === depth ? $from.before() : from, $to.before(depth));
}

function clearSkeleton(editor: Editor, uploadId: string): void {
  if (!uploadPluginKey.getState(editor.state)?.uploads.has(uploadId)) return;
  editor.view.dispatch(editor.state.tr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId }));
}

function showError(
  editor: Editor,
  uploadId: string,
  copy?: UploadFailureCopy | (() => UploadFailureCopy),
): void {
  editor.view.dispatch(editor.state.tr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId }));
  toastUploadFailure(copy ?? messageCopy(t`Upload failed`));
}
