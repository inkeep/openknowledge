import { Prec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

export const ignoreNonTextPaste = Prec.lowest(
  EditorView.domEventHandlers({
    paste: ({ clipboardData }) =>
      !clipboardData?.getData('text/plain') && !clipboardData?.getData('text/uri-list'),
  }),
);
