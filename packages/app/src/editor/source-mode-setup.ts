import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language';
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from '@codemirror/search';
import { EditorState, type Extension, Prec } from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { t } from '@lingui/core/macro';

const searchPhrases = EditorState.phrases.of({
  get Find() {
    return t`Find`;
  },
  get Replace() {
    return t`Replace`;
  },
  get next() {
    return t({ message: 'Next', context: 'find in text' });
  },
  get previous() {
    return t({ message: 'Previous', context: 'find in text' });
  },
  get all() {
    return t({ message: 'All', context: 'find in text' });
  },
  get 'match case'() {
    return t`Match case`;
  },
  get regexp() {
    return t`Regex`;
  },
  get 'by word'() {
    return t`Whole word`;
  },
  get replace() {
    return t`Replace`;
  },
  get 'replace all'() {
    return t({ message: 'Replace all', context: 'find in text' });
  },
  get close() {
    return t`Close`;
  },
  get 'current match'() {
    return t`Current match`;
  },
  get 'on line'() {
    return t`on line`;
  },
  get 'replaced match on line $'() {
    return t`Replaced match on line $`;
  },
  get 'replaced $ matches'() {
    return t`Replacements: $`;
  },
  get 'Go to line'() {
    return t`Go to line`;
  },
  get go() {
    return t`Go to line`;
  },
});

export const sourceModeSetup: Extension = [
  searchPhrases,
  Prec.lowest(
    EditorView.domEventHandlers({
      paste: ({ clipboardData }) =>
        !clipboardData?.getData('text/plain') && !clipboardData?.getData('text/uri-list'),
    }),
  ),
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  foldGutter(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  bracketMatching(),
  closeBrackets(),
  autocompletion(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([
    ...closeBracketsKeymap,
    ...defaultKeymap,
    ...searchKeymap,
    {
      win: 'Ctrl-h',
      linux: 'Ctrl-h',
      mac: 'Cmd-Alt-f',
      run: openSearchPanel,
      scope: 'editor search-panel',
    },
    ...foldKeymap,
    ...completionKeymap,
    indentWithTab,
  ]),
];
