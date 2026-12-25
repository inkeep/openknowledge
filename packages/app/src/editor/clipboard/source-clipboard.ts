/**
 * Source-view clipboard extension — `EditorView.domEventHandlers` for copy, cut, and paste per
 * precedent #mdast-canonical-clipboard(source-dom-event-handlers).
 */

import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { projectToLf } from '@inkeep/openknowledge-core/bridge';
import { LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { htmlToMdast, mdastToMarkdown } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import {
  ChunkedInsertError,
  chunkedYTextInsert,
} from '@inkeep/openknowledge-core/utils/chunked-insert';
import { t } from '@lingui/core/macro';
import * as Y from 'yjs';
import { toast } from '@/lib/toast';
import { requestPreviewTabPromotion } from '../preview-tab-promotion.ts';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub.ts';
import { type ClipboardSource, detectSource } from './detect-source.ts';
import { htmlSayingMoreThanPlainText } from './html-flavor.ts';
import {
  classifyError,
  logChunkedInsertFail,
  logConversionFail,
  logIfSlow,
  logSerializeFail,
  logSourceDetected,
} from './instrument.ts';
import { isMarkdown } from './is-markdown.ts';
import { isPageText } from './is-page-text.ts';
import { refuseLocalRenderUrls, transferCarriesLocalRenderUrl } from './local-render-transfer.ts';
import { installShiftTracker, pasteShiftHeld } from './shift-tracker.ts';

const REDO_MESSAGE_OVERHEAD = 64 * 1024;

const SOURCE_PASTE_ORIGIN = Object.freeze({
  source: 'local' as const,
  skipStoreHooks: false,
  context: Object.freeze({ origin: 'source-paste' as const }),
});

export interface SourceClipboardDeps {
  ydoc: Y.Doc;
  ytext: Y.Text;
  documentPath: string;
  undoManager?: Y.UndoManager;
}

export function createSourceClipboardExtension(deps: SourceClipboardDeps): Extension {
  installShiftTracker();
  return EditorView.domEventHandlers({
    copy: (event: ClipboardEvent, view: EditorView) => handleCopyOrCut(event, view, 'copy'),
    cut: (event: ClipboardEvent, view: EditorView) => handleCopyOrCut(event, view, 'cut'),
    paste: (event: ClipboardEvent, view: EditorView) => handlePaste(event, view, deps),
    drop: (event: DragEvent) => handleDrop(event),
  });
}

export function buildSourceModeHtml(markdown: string): string {
  const pre = document.createElement('pre');
  pre.className = 'mdx-component';
  const code = document.createElement('code');
  code.textContent = markdown;
  pre.appendChild(code);
  return pre.outerHTML;
}

export function handleCopyOrCut(
  event: ClipboardEvent,
  view: EditorView,
  kind: 'copy' | 'cut',
): boolean {
  const { from, to } = view.state.selection.main;
  if (from === to) {
    event.preventDefault();
    return true;
  }

  const dt = event.clipboardData;
  if (!dt) return false;

  const start = performance.now();
  try {
    const markdown = view.state.sliceDoc(from, to);
    dt.setData('text/plain', markdown);
    try {
      dt.setData('text/html', buildSourceModeHtml(markdown));
    } catch (err) {
      logSerializeFail({
        view: 'source',
        kind: 'html',
        reason: (err as Error)?.message ?? 'unknown',
      });
    }
    event.preventDefault();
    if (kind === 'cut') {
      view.dispatch({ changes: { from, to, insert: '' }, userEvent: 'delete.cut' });
    }
    logIfSlow(start, { op: kind, view: 'source', branch: 'serialize', source: 'local' });
    return true;
  } catch (err) {
    logSerializeFail({
      view: 'source',
      kind: 'text',
      reason: (err as Error)?.message ?? 'unknown',
    });
    return false;
  }
}

export function handlePaste(
  event: ClipboardEvent,
  view: EditorView,
  deps: SourceClipboardDeps,
): boolean {
  const dt = event.clipboardData;
  if (!dt || dt.types.length === 0) return false;
  if (refusedForLocalRenderUrl(event, dt)) return true;

  const start = performance.now();
  const source = detectSource(dt);
  const plain = dt.getData('text/plain');
  const html = htmlSayingMoreThanPlainText(dt);
  const vscodeData = dt.getData('vscode-editor-data');

  if (pasteShiftHeld(event)) {
    logSourceDetected({ view: 'source', branch: 'shift', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'shift', source });
    return false;
  }

  const internal = dt.getData(OK_INTERNAL_CLIPBOARD_MIME);
  if (internal) {
    event.preventDefault();
    insertMarkdown(view, internal, html, deps, source);
    logSourceDetected({ view: 'source', branch: 'internal', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'internal', source });
    return true;
  }

  if (vscodeData && plain) {
    logSourceDetected({ view: 'source', branch: 'A', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'A', source });
    return false;
  }

  if (plain && html && isSourceModeHtmlWrapper(html)) {
    logSourceDetected({ view: 'source', branch: 'B-wrapper', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'B-wrapper', source });
    return false;
  }

  if (plain && html && isMarkdown(plain, source) && !isPageText(plain, html, 'source', source)) {
    logSourceDetected({ view: 'source', branch: 'B', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'B', source });
    return false;
  }

  if (html && /data-pm-slice/i.test(html)) {
    logSourceDetected({
      view: 'source',
      branch: 'C',
      source,
    });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'C', source });
    return false;
  }

  if (html) {
    const handled = tryBranchDHtml(view, html, deps, source);
    if (handled) {
      event.preventDefault();
      logSourceDetected({
        view: 'source',
        branch: 'D',
        source,
      });
      logIfSlow(start, {
        op: 'paste',
        view: 'source',
        branch: 'D',
        source,
        htmlBytes: html.length,
      });
      return true;
    }
  }

  logSourceDetected({ view: 'source', branch: 'E', source });
  logIfSlow(start, { op: 'paste', view: 'source', branch: 'E', source });
  return false;
}

export function handleDrop(event: DragEvent): boolean {
  return event.dataTransfer !== null && refusedForLocalRenderUrl(event, event.dataTransfer);
}

function refusedForLocalRenderUrl(event: Event, transfer: DataTransfer): boolean {
  if (!transferCarriesLocalRenderUrl(transfer)) return false;
  event.preventDefault();
  refuseLocalRenderUrls();
  return true;
}

const SOURCE_MODE_HTML_WRAPPER_RE =
  /<pre\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bmdx-component\b[^"']*["'])[^>]*>\s*<code\b/i;

function isSourceModeHtmlWrapper(html: string): boolean {
  return SOURCE_MODE_HTML_WRAPPER_RE.test(html);
}

function tryBranchDHtml(
  view: EditorView,
  html: string,
  deps: SourceClipboardDeps,
  source: ClipboardSource,
): boolean {
  let mdast: ReturnType<typeof htmlToMdast>;
  try {
    mdast = htmlToMdast(html, { dropComments: true });
  } catch (err) {
    logConversionFail({
      view: 'source',
      stage: 'htmlToMdast',
      source,
      branch: 'D',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
    return false;
  }
  let markdown: string;
  try {
    markdown = mdastToMarkdown(mdast);
  } catch (err) {
    logConversionFail({
      view: 'source',
      stage: 'mdastToMarkdown',
      source,
      branch: 'D',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
    return false;
  }
  insertMarkdown(view, markdown, html, deps, source);
  return true;
}

function insertMarkdown(
  view: EditorView,
  pasted: string,
  html: string,
  deps: SourceClipboardDeps,
  source: ClipboardSource,
): void {
  const markdown = pasted.replace(/\r\n?/g, '\n');
  if (byteLength(markdown) <= 500 * 1024) {
    view.dispatch(view.state.replaceSelection(markdown), {
      userEvent: 'input.paste',
      scrollIntoView: true,
    });
    return;
  }

  const { from, to } = view.state.selection.main;
  void pasteChunkedIntoSource({
    view,
    deps,
    from,
    to,
    markdown,
    html,
    source,
    onPieceWritten: (rawIndex, length) => moveCaretPastPiece(view, deps.ytext, rawIndex, length),
  });
}

function moveCaretPastPiece(
  view: EditorView,
  ytext: Y.Text,
  rawIndex: number,
  length: number,
): void {
  const { empty, head } = view.state.selection.main;
  if (!empty || head !== projectToLf(ytext.toString().slice(0, rawIndex)).text.length) return;
  view.dispatch({ selection: { anchor: Math.min(head + length, view.state.doc.length) } });
}

export interface SourcePasteView {
  readonly state: {
    readonly doc: { readonly length: number };
    sliceDoc(from?: number, to?: number): string;
  };
  dispatch(spec: {
    changes: { from: number; to: number; insert: string };
    userEvent?: string;
  }): void;
}

export interface ChunkedSourcePasteChunking {
  thresholdBytes?: number;
  chunkSizeBytes?: number;
  yieldFn?: () => Promise<void>;
}

export interface ChunkedSourcePaste {
  view: SourcePasteView;
  deps: SourceClipboardDeps;
  from: number;
  to: number;
  markdown: string;
  html: string;
  source: ClipboardSource;
  chunking?: ChunkedSourcePasteChunking;
  onPieceWritten?: (rawIndex: number, length: number) => void;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

type UndoStep = Y.UndoManager['undoStack'][number];

function keepOutOfRedo(undoManager: Y.UndoManager, step: UndoStep): void {
  const clearRedo = ({ stackItem }: { stackItem: UndoStep }) => {
    if (stackItem !== step) return;
    undoManager.off('stack-item-popped', clearRedo);
    undoManager.clear(false, true);
  };
  undoManager.on('stack-item-popped', clearRedo);
}

export function pasteChunkedIntoSource(paste: ChunkedSourcePaste): Promise<void> {
  const { view, deps, from, to, markdown, html, source, chunking, onPieceWritten } = paste;
  const { ydoc, ytext, undoManager } = deps;
  undoManager?.addTrackedOrigin(SOURCE_PASTE_ORIGIN);
  undoManager?.stopCapturing();
  const raw = ytext.toString();
  const projection = projectToLf(raw);
  const rawStart = projection.toRawOffset(from);
  const restoreRaw = from === to ? '' : raw.slice(rawStart, projection.toRawOffset(to));
  if (from !== to) {
    view.dispatch({ changes: { from, to, insert: '' }, userEvent: 'input.paste' });
  }
  requestPreviewTabPromotion(deps.documentPath);
  const start = Y.createRelativePositionFromTypeIndex(ytext, rawStart, -1);
  const runs: WrittenRun[] = [];
  let clock = 0;
  let undoStep: UndoStep | undefined;
  const isTooLargeForRedo =
    byteLength(markdown) > LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT - REDO_MESSAGE_OVERHEAD;

  const resolveOffset = (): number => {
    const last = runs.at(-1);
    if (undoManager && undoManager.undoStack.at(-1) === undoStep)
      undoManager.lastChange = Date.now();
    clock = Y.getState(ydoc.store, ydoc.clientID);
    const after = last
      ? new Y.RelativePosition(
          null,
          null,
          Y.createID(last.client, last.clock + last.length - 1),
          -1,
        )
      : start;
    return resolvePasteIndex(after, ydoc);
  };

  return chunkedYTextInsert(ydoc, ytext, rawStart, markdown, {
    ...chunking,
    resolveOffset,
    onChunkWritten: (index, length) => {
      runs.push({ client: ydoc.clientID, clock, length });
      const step = undoManager?.undoStack.at(-1);
      if (undoManager && step && step !== undoStep && isTooLargeForRedo)
        keepOutOfRedo(undoManager, step);
      undoStep = step;
      onPieceWritten?.(index, length);
    },
    origin: SOURCE_PASTE_ORIGIN,
  })
    .catch((err) => {
      const landed = Y.getState(ydoc.store, ydoc.clientID) - clock;
      if (err instanceof ChunkedInsertError && landed > 0)
        runs.push({ client: ydoc.clientID, clock, length: landed });
      const writes = { ydoc, ytext, start, runs, restoreRaw };
      handleChunkedInsertFailure({ source, html, writes, err });
    })
    .finally(() => undoManager?.stopCapturing());
}

interface WrittenRun {
  readonly client: number;
  readonly clock: number;
  readonly length: number;
}

interface ChunkedPasteWrites {
  readonly ydoc: Y.Doc;
  readonly ytext: Y.Text;
  readonly start: Y.RelativePosition;
  readonly runs: readonly WrittenRun[];
  readonly restoreRaw: string;
}

interface ChunkedInsertFailureContext {
  source: ClipboardSource;
  html: string;
  writes: ChunkedPasteWrites;
  err: unknown;
}

interface RawRange {
  from: number;
  to: number;
}

function survivingRawRanges(writes: ChunkedPasteWrites): RawRange[] {
  const ranges: RawRange[] = [];
  let index = 0;
  for (let item = writes.ytext._start; item !== null; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const { client, clock } = item.id;
    for (const run of writes.runs) {
      if (run.client !== client) continue;
      const lo = Math.max(clock, run.clock);
      const hi = Math.min(clock + item.length, run.clock + run.length);
      if (lo >= hi) continue;
      const from = index + lo - clock;
      const to = index + hi - clock;
      const previous = ranges.at(-1);
      if (previous && previous.to === from) previous.to = to;
      else ranges.push({ from, to });
    }
    index += item.length;
  }
  return ranges;
}

function resolvePasteIndex(position: Y.RelativePosition, ydoc: Y.Doc): number {
  const abs = Y.createAbsolutePositionFromRelativePosition(position, ydoc);
  if (abs == null) throw new Error('chunked paste lost its write position');
  return abs.index;
}

function rollBackWrites(writes: ChunkedPasteWrites): void {
  const { ydoc, ytext, start, restoreRaw } = writes;
  const pasted = survivingRawRanges(writes).reverse();
  ydoc.transact(() => {
    for (const range of pasted) ytext.delete(range.from, range.to - range.from);
    if (restoreRaw.length > 0) ytext.insert(resolvePasteIndex(start, ydoc), restoreRaw);
  }, SOURCE_PASTE_ORIGIN);
}

function handleChunkedInsertFailure(ctx: ChunkedInsertFailureContext): void {
  const { source, html, writes, err } = ctx;

  let rolledBack = true;
  try {
    rollBackWrites(writes);
  } catch (rollbackErr) {
    console.warn('[clipboard] chunked paste rollback failed', rollbackErr);
    rolledBack = false;
  }

  const restoreSuffix =
    writes.restoreRaw.length === 0
      ? ''
      : rolledBack
        ? t` Your selection has been restored.`
        : t` Your selection could not be restored.`;

  if (err instanceof ChunkedInsertError) {
    logChunkedInsertFail({
      view: 'source',
      chunksCompleted: err.chunksCompleted,
      totalChunks: err.totalChunks,
      bytesWritten: err.bytesWritten,
      bytesRemaining: err.bytesRemaining,
      reason: err.message,
    });
    if (survivingRawRanges(writes).length > 0) {
      const chunksCompleted = err.chunksCompleted;
      const totalChunks = err.totalChunks;
      toast.show({
        title: t`Paste was incomplete — ${chunksCompleted} of ${totalChunks} chunks landed.${restoreSuffix}`,
        tone: 'error',
      });
      return;
    }
  } else {
    logConversionFail({
      view: 'source',
      stage: 'chunkedYTextInsert',
      source,
      branch: 'D',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
  }
  toast.show({ title: t`Paste failed.${restoreSuffix}`, tone: 'error' });
}
