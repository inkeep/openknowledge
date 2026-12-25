type OkDesktopClipboard = { writeText: (text: string) => Promise<void> };

interface OkDesktopHost {
  okDesktop?: { clipboard?: OkDesktopClipboard };
}

interface NavClipboardHost {
  navigator?: {
    clipboard?: { writeText?: (text: string) => Promise<void> };
  };
}

const SCRATCH_STYLE =
  'position: fixed; top: 0; clip: rect(0, 0, 0, 0); user-select: text; -webkit-user-select: text;';

function editingHostOf(node: Node): HTMLElement | null {
  let host = node instanceof HTMLElement ? node : node.parentElement;
  if (host === null || !host.isContentEditable) return null;
  while (host.parentElement?.isContentEditable) host = host.parentElement;
  return host;
}

function pageSelectionRestorer(selection: Selection): () => void {
  const focused = document.activeElement;
  const restorable = Array.from({ length: selection.rangeCount }, (_, index) =>
    selection.getRangeAt(index).cloneRange(),
  ).filter((range) => {
    const host = editingHostOf(range.startContainer);
    return host === null || host === focused;
  });
  return () => {
    selection.removeAllRanges();
    for (const range of restorable) selection.addRange(range);
  };
}

function fieldSelectionRestorer(): () => void {
  const field = document.activeElement;
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return () => {};
  const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = field;
  if (start === null || end === null) return () => {};
  return () => field.setSelectionRange(start, end, direction ?? undefined);
}

type ClipboardFormats = Readonly<Record<string, string> & { 'text/plain': string }>;

export function tryExecCommandCopy(formats: ClipboardFormats): boolean {
  if (typeof document === 'undefined') return false;
  const selection = document.getSelection();
  if (selection === null) return false;
  const restorePageSelection = pageSelectionRestorer(selection);
  const restoreFieldSelection = fieldSelectionRestorer();
  const scratch = document.createElement('span');
  scratch.textContent = formats['text/plain'];
  scratch.setAttribute('aria-hidden', 'true');
  scratch.style.cssText = SCRATCH_STYLE;
  let written = false;
  const writeFormats = (event: ClipboardEvent) => {
    if (event.clipboardData === null) return;
    for (const [format, data] of Object.entries(formats)) event.clipboardData.setData(format, data);
    event.preventDefault();
    event.stopImmediatePropagation();
    written = true;
  };
  document.addEventListener('copy', writeFormats, true);
  document.body.append(scratch);
  try {
    const range = document.createRange();
    range.selectNodeContents(scratch);
    selection.removeAllRanges();
    selection.addRange(range);
    // oxlint-disable-next-line typescript/no-deprecated -- once the async Clipboard API refuses, execCommand is the only copy a page has left
    if (!document.execCommand('copy')) return false;
    if (!written)
      console.warn('[clipboard] the execCommand fallback reported a copy without writing the text');
    return written;
  } catch (error) {
    console.warn('[clipboard] the execCommand fallback threw:', error);
    return false;
  } finally {
    document.removeEventListener('copy', writeFormats, true);
    scratch.remove();
    restorePageSelection();
    restoreFieldSelection();
  }
}

export async function scheduleClipboardWrite(text: string): Promise<void> {
  const okClipboard = (globalThis as OkDesktopHost).okDesktop?.clipboard;
  if (okClipboard && typeof okClipboard.writeText === 'function') {
    await okClipboard.writeText(text);
    return;
  }

  const navClipboard = (globalThis as NavClipboardHost).navigator?.clipboard;
  if (navClipboard && typeof navClipboard.writeText === 'function') {
    try {
      await navClipboard.writeText(text);
      return;
    } catch (error) {
      if (tryExecCommandCopy({ 'text/plain': text })) return;
      throw error;
    }
  }

  if (tryExecCommandCopy({ 'text/plain': text })) return;
  throw new Error('clipboard API unavailable');
}
