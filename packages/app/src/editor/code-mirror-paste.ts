import { Prec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { readsHiddenSource } from './clipboard/hidden-source';

export const ignoreNonTextPaste = Prec.lowest([
  readsHiddenSource,
  EditorView.domEventHandlers({
    paste: ({ clipboardData }) =>
      !clipboardData?.getData('text/plain') && !clipboardData?.getData('text/uri-list'),
  }),
]);
