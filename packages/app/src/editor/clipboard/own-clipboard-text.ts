import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { type Schema, Slice } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { documentLineageId } from '../extensions/doc-context';
import { getPageListCache } from '../page-list-cache';
import { ySyncPositions } from '../ysync-positions';
import { classifyError, logConversionFail } from './instrument.ts';
import { contentHtmlWouldChange } from './page-independent-content.ts';

export interface CopyPage {
  scope: string;
  id: string;
  path: string;
}

function copyPage(state: EditorState): CopyPage | undefined {
  const cache = getPageListCache();
  const sync = ySyncPositions(state);
  const id = sync && documentLineageId(sync.doc);
  const path = id && cache?.pagesByDocId?.get(id);
  if (cache?.confirmed && cache.scope && id && path) return { scope: cache.scope, id, path };
}

interface LastCopy {
  markdown: string | null;
  cells?: string;
  slice?: unknown;
  page?: CopyPage;
  copiedAt: number;
}

interface OfferedCopy extends Pick<LastCopy, 'markdown' | 'cells' | 'page'> {
  readonly slice: Slice | undefined;
}

type CopyMessage = ({ kind: 'copied' } & LastCopy) | { kind: 'ask' };

// precedent #project-scope-as-one-unit app-wide: the content offered during the copy being dispatched
let offeredCopy: OfferedCopy | undefined;
// precedent #project-scope-as-one-unit app-wide: mirrors the system clipboard, which keeps a copy across a brain switch
let lastCopy: LastCopy | undefined;
// precedent #project-scope-as-one-unit app-wide: one copy watcher per page
let copyChannel: BroadcastChannel | undefined;

export function withUnixLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function offerCopiedMarkdown(markdown: string, slice: Slice, state: EditorState): string {
  offeredCopy = {
    page: copyPage(state),
    markdown: withUnixLineEndings(markdown),
    slice: contentHtmlWouldChange(slice, state),
  };
  return markdown;
}

export const COPIED_CELLS_ATTRIBUTE = 'data-ok-copied-cells';
const COPIED_CELLS_RE = new RegExp(`<table\\b[^>]*\\s${COPIED_CELLS_ATTRIBUTE}="([^"]+)"`);

export function offerCopiedCells(table: Element, slice: Slice, state: EditorState): void {
  const cells = randomUUID();
  table.setAttribute(COPIED_CELLS_ATTRIBUTE, cells);
  offeredCopy = {
    markdown: null,
    cells,
    page: copyPage(state),
    slice: contentHtmlWouldChange(slice, state),
  };
}

function copiesNothing(event: ClipboardEvent): boolean {
  if (event.defaultPrevented) return event.clipboardData?.types.length === 0;
  const field = document.activeElement;
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    return field.selectionStart === field.selectionEnd;
  }
  return document.getSelection()?.isCollapsed !== false;
}

function withdrawOffer(): void {
  offeredCopy = undefined;
}

function tellOtherWindows(message: CopyMessage): void {
  copyChannel?.postMessage(message);
}

function settleCopy(event: ClipboardEvent): void {
  const offered = offeredCopy;
  withdrawOffer();
  if (copiesNothing(event)) return;
  const written = withUnixLineEndings(event.clipboardData?.getData('text/plain') ?? '');
  const copiedAt = Math.max(Date.now(), (lastCopy?.copiedAt ?? 0) + 1);
  lastCopy =
    offered && (offered.cells !== undefined || written === offered.markdown)
      ? { ...offered, slice: offered.slice?.toJSON(), copiedAt }
      : { markdown: null, copiedAt };
  tellOtherWindows({ kind: 'copied', ...lastCopy });
}

function hearOtherWindow({ data }: MessageEvent<CopyMessage>): void {
  if (data.kind === 'ask') {
    if (lastCopy) tellOtherWindows({ kind: 'copied', ...lastCopy });
    return;
  }
  const { markdown, cells, slice, page, copiedAt } = data;
  const known = lastCopy?.copiedAt ?? 0;
  if (copiedAt < known || (copiedAt === known && cells === undefined)) return;
  lastCopy = { markdown, cells, slice, page, copiedAt };
}

export function watchClipboardCopies(): void {
  if (copyChannel || typeof window === 'undefined') return;
  copyChannel = new BroadcastChannel('ok-visual-editor-copy');
  copyChannel.onmessage = hearOtherWindow;
  window.addEventListener('copy', settleCopy);
  window.addEventListener('cut', settleCopy);
  window.addEventListener('dragstart', withdrawOffer);
  tellOtherWindows({ kind: 'ask' });
}

export function isLastCopiedMarkdown(text: string): boolean {
  return text !== '' && withUnixLineEndings(text) === lastCopy?.markdown;
}

export function lastEditorCopy(text: string, html: string, schema: Schema) {
  const cells = COPIED_CELLS_RE.exec(html)?.[1];
  const isLastCopy = cells === undefined ? isLastCopiedMarkdown(text) : cells === lastCopy?.cells;
  if (!isLastCopy || !lastCopy) return undefined;
  return {
    slice: readSlice(schema, lastCopy.slice),
    page: lastCopy.page,
  };
}

function readSlice(schema: Schema, slice: unknown): Slice | undefined {
  if (!slice) return undefined;
  try {
    return Slice.fromJSON(schema, slice);
  } catch (err) {
    logConversionFail({
      view: 'wysiwyg',
      stage: 'applyJsonSlice',
      source: 'pm-origin',
      branch: 'C',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
    });
    return undefined;
  }
}
