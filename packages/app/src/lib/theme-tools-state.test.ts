import { expect, test } from 'vitest';
import {
  INITIAL_THEME_TOOLS,
  type ThemeToolsEvent,
  type ThemeToolsState,
  themeToolsReducer,
} from './theme-tools-state';

function run(...events: readonly ThemeToolsEvent[]): ThemeToolsState {
  return events.reduce(themeToolsReducer, INITIAL_THEME_TOOLS);
}

const EDIT: ThemeToolsEvent = { type: 'edit', id: 'saved-harbor' };

test('editing a theme opens the panel and its editor, and asks for it to be shown again on every edit', () => {
  expect(run()).toMatchObject({ expanded: false, editorOpen: false });
  const editing = run(EDIT);
  expect(editing).toMatchObject({
    expanded: true,
    editingThemeId: 'saved-harbor',
    editorOpen: true,
  });
  expect(run(EDIT, EDIT).editorOpenNonce).not.toBe(editing.editorOpenNonce);
});

test.for<{
  name: string;
  events: readonly ThemeToolsEvent[];
  expanded: boolean;
  editorOpen: boolean;
}>([
  {
    name: 'closing the editor keeps the panel open',
    events: [EDIT, { type: 'close-editor' }],
    expanded: true,
    editorOpen: false,
  },
  {
    name: 'collapsing the panel closes its editor',
    events: [EDIT, { type: 'collapse' }],
    expanded: false,
    editorOpen: false,
  },
  {
    name: 'leaving the page mid-edit closes nothing',
    events: [EDIT, { type: 'surface-left' }],
    expanded: true,
    editorOpen: true,
  },
  {
    name: 'opening the panel opens no editor',
    events: [{ type: 'expand' }],
    expanded: true,
    editorOpen: false,
  },
  {
    name: 'leaving the page folds an idle panel',
    events: [{ type: 'expand' }, { type: 'surface-left' }],
    expanded: false,
    editorOpen: false,
  },
])('$name', ({ events, expanded, editorOpen }) => {
  expect(run(...events)).toMatchObject({ expanded, editorOpen });
});
