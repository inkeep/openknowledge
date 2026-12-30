import { OK_INTERNAL_TEXT_MIME } from './comment-scrub.ts';

type TransferEvent = ClipboardEvent | DragEvent;

function transferOf(event: TransferEvent): DataTransfer | null {
  return 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
}

export function privateWordsOf(event: TransferEvent): string {
  const transfer = transferOf(event);
  if (!transfer || transfer.getData('text/plain')) return '';
  return transfer.getData(OK_INTERNAL_TEXT_MIME);
}

function editPlainField(command: 'delete' | 'insertText', words?: string): void {
  // oxlint-disable-next-line typescript/no-deprecated -- execCommand is the only way to edit a plain field that keeps the browser's undo history
  document.execCommand(command, false, words);
}

function takePrivately(event: ClipboardEvent, words: string): void {
  if (!words || event.defaultPrevented) return;
  event.preventDefault();
  editPlainField('insertText', words);
}

// precedent #project-scope-as-one-unit app-wide: the window's one paste listener for the app's own fields.
let watching = false;

export function takeHiddenWordsInFields(): void {
  if (watching || typeof document === 'undefined') return;
  watching = true;
  document.addEventListener('paste', (event) => {
    const { target, clipboardData } = event;
    const isField = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    if (!isField || clipboardData?.getData('text/plain')) return;
    takePrivately(event, clipboardData?.getData(OK_INTERNAL_TEXT_MIME) ?? '');
  });
}

export function keepHiddenWordsInApp(field: HTMLElement): () => void {
  const leaving = new AbortController();
  const { signal } = leaving;
  const carryPrivately = (event: TransferEvent) => {
    const transfer = transferOf(event);
    if (!transfer || !field.closest('[data-comment-block]')) return;
    const isLeftToBrowser = !event.defaultPrevented && event.type !== 'dragstart';
    const words = isLeftToBrowser
      ? document.getSelection()?.toString()
      : transfer.getData('text/plain');
    if (!words) return;
    if (isLeftToBrowser) {
      event.preventDefault();
      if (event.type === 'cut') editPlainField('delete');
    }
    transfer.clearData();
    transfer.setData(OK_INTERNAL_TEXT_MIME, words);
  };
  field.addEventListener('copy', carryPrivately, { signal });
  field.addEventListener('cut', carryPrivately, { signal });
  field.addEventListener('dragstart', carryPrivately, { signal });
  field.addEventListener('paste', (event) => takePrivately(event, privateWordsOf(event)), {
    signal,
  });
  return () => leaving.abort();
}
