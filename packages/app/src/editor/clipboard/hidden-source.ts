import { EditorView } from '@codemirror/view';
import { OK_INTERNAL_TEXT_MIME } from './comment-scrub.ts';
import { privateWordsOf } from './hidden-fields.ts';

function readAgainAsText(
  view: EditorView,
  words: string,
  eventWith: (text: DataTransfer) => Event,
): boolean {
  if (!words) return false;
  const text = new DataTransfer();
  text.setData('text/plain', words);
  view.contentDOM.dispatchEvent(eventWith(text));
  return true;
}

export const readsHiddenSource = EditorView.domEventHandlers({
  dragover: (event) => {
    if (event.dataTransfer?.types.includes(OK_INTERNAL_TEXT_MIME)) event.preventDefault();
    return false;
  },
  paste: (event, view) =>
    readAgainAsText(
      view,
      privateWordsOf(event),
      (clipboardData) => new ClipboardEvent('paste', { clipboardData, cancelable: true }),
    ),
  drop: (event, view) =>
    readAgainAsText(view, privateWordsOf(event), (dataTransfer) => {
      const { clientX, clientY, altKey, ctrlKey } = event;
      const place = { clientX, clientY, altKey, ctrlKey };
      return new DragEvent('drop', { ...place, dataTransfer, cancelable: true });
    }),
});
