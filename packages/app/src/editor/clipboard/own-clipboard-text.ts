interface LastCopy {
  markdown: string | null;
  copiedAt: number;
}

type CopyMessage = ({ kind: 'copied' } & LastCopy) | { kind: 'ask' };

// precedent #project-scope-as-one-unit app-wide: the Markdown offered during the copy being dispatched
let offeredMarkdown: string | undefined;
// precedent #project-scope-as-one-unit app-wide: mirrors the system clipboard, which keeps a copy across a brain switch
let lastCopy: LastCopy | undefined;
// precedent #project-scope-as-one-unit app-wide: one copy watcher per page
let copyChannel: BroadcastChannel | undefined;

function withUnixLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function offerCopiedMarkdown(markdown: string): string {
  offeredMarkdown = withUnixLineEndings(markdown);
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
  offeredMarkdown = undefined;
}

function tellOtherWindows(message: CopyMessage): void {
  copyChannel?.postMessage(message);
}

function settleCopy(event: ClipboardEvent): void {
  const offered = offeredMarkdown;
  withdrawOffer();
  if (copiesNothing(event)) return;
  const written = withUnixLineEndings(event.clipboardData?.getData('text/plain') ?? '');
  lastCopy = {
    markdown: written === offered ? written : null,
    copiedAt: Math.max(Date.now(), (lastCopy?.copiedAt ?? 0) + 1),
  };
  tellOtherWindows({ kind: 'copied', ...lastCopy });
}

function hearOtherWindow({ data }: MessageEvent<CopyMessage>): void {
  if (data.kind === 'ask') {
    if (lastCopy) tellOtherWindows({ kind: 'copied', ...lastCopy });
    return;
  }
  if (lastCopy && data.copiedAt <= lastCopy.copiedAt) return;
  lastCopy = { markdown: data.markdown, copiedAt: data.copiedAt };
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
