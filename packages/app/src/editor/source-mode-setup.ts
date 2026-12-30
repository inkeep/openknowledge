import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  foldService,
  indentOnInput,
} from '@codemirror/language';
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from '@codemirror/search';
import { EditorState, type Extension } from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  type KeyBinding,
  keymap,
  lineNumbers,
  rectangularSelection,
  ViewPlugin,
} from '@codemirror/view';
import { t } from '@lingui/core/macro';
import { ignoreNonTextPaste } from './code-mirror-paste';

export const searchPhrases = EditorState.phrases.of({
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

export const sourceSearchKeymap: readonly KeyBinding[] = [
  ...searchKeymap,
  {
    win: 'Ctrl-h',
    linux: 'Ctrl-h',
    mac: 'Cmd-Alt-f',
    run: openSearchPanel,
    scope: 'editor search-panel',
  },
];

// UPSTREAM(@codemirror/view@6.44.3): a scroll that comes before the browser reports the editor in sight is dropped, and the lines there stay undrawn
const drawWhenInSight = ViewPlugin.define((view) => {
  const sight = new IntersectionObserver((entries) => {
    if (entries.at(-1)?.isIntersecting) view.requestMeasure();
  });
  sight.observe(view.contentDOM);
  return { destroy: () => sight.disconnect() };
});

export const sourceModeSetup: Extension = [
  drawWhenInSight,
  searchPhrases,
  ignoreNonTextPaste,
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  foldGutter({
    foldingChanged: ({ startState, state }) =>
      startState.facet(foldService) !== state.facet(foldService),
  }),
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
    ...sourceSearchKeymap,
    ...foldKeymap,
    ...completionKeymap,
    indentWithTab,
  ]),
];

export const markdownSourceModeSetup: Extension = [
  sourceModeSetup,
  autocompletion({ interactionDelay: 0 }),
];
