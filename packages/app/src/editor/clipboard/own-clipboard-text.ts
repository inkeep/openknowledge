import { type Schema, Slice } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { classifyError, logConversionFail } from './instrument.ts';
import { contentHtmlWouldChange } from './page-independent-content.ts';

interface LastCopy {
  markdown: string | null;
  slice?: unknown;
  copiedAt: number;
}

type CopyMessage = ({ kind: 'copied' } & LastCopy) | { kind: 'ask' };

// precedent #project-scope-as-one-unit app-wide: the content offered during the copy being dispatched
let offeredCopy: { readonly markdown: string; readonly slice: Slice | undefined } | undefined;
// precedent #project-scope-as-one-unit app-wide: mirrors the system clipboard, which keeps a copy across a brain switch
let lastCopy: LastCopy | undefined;
// precedent #project-scope-as-one-unit app-wide: one copy watcher per page
let copyChannel: BroadcastChannel | undefined;

function withUnixLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function offerCopiedMarkdown(markdown: string, slice: Slice, state: EditorState): string {
  offeredCopy = {
    markdown: withUnixLineEndings(markdown),
    slice: contentHtmlWouldChange(slice, state),
  };
  return markdown;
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
    written === offered?.markdown
      ? { markdown: written, slice: offered.slice?.toJSON(), copiedAt }
      : { markdown: null, copiedAt };
  tellOtherWindows({ kind: 'copied', ...lastCopy });
}

function hearOtherWindow({ data }: MessageEvent<CopyMessage>): void {
  if (data.kind === 'ask') {
    if (lastCopy) tellOtherWindows({ kind: 'copied', ...lastCopy });
    return;
  }
  if (lastCopy && data.copiedAt <= lastCopy.copiedAt) return;
  lastCopy = { markdown: data.markdown, slice: data.slice, copiedAt: data.copiedAt };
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

export function lastCopiedSlice(text: string, schema: Schema): Slice | undefined {
  if (!isLastCopiedMarkdown(text) || !lastCopy?.slice) return undefined;
  try {
    return Slice.fromJSON(schema, lastCopy.slice);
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
