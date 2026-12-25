import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { describe, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { textPosition } from './editor-rig.test-helper';
import { sharedExtensions } from './extensions/shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

function openPage(source: string): Editor {
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({
    element: host,
    extensions: sharedExtensions,
    content: markdown.parse(source),
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  return editor;
}

type Caret = { readonly before: string } | { readonly after: string };

function caretPosition(editor: Editor, caret: Caret): number {
  return 'before' in caret
    ? textPosition(editor, caret.before)
    : textPosition(editor, caret.after) + caret.after.length;
}

function selectBetween(editor: Editor, start: Caret, end = start): void {
  editor.view.dispatch(
    editor.state.tr.setSelection(
      TextSelection.create(
        editor.state.doc,
        caretPosition(editor, start),
        caretPosition(editor, end),
      ),
    ),
  );
}

function saved(editor: Editor): string {
  return markdown.serialize(editor.getJSON());
}

function paragraphs(editor: Editor): string[] {
  const texts: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isTextblock) texts.push(node.textContent);
  });
  return texts;
}

const BACKSPACE = '{Backspace}';
const DELETE = '{Delete}';
const MOD_BACKSPACE = '{ControlOrMeta>}{Backspace}{/ControlOrMeta}';
const MOD_DELETE = '{ControlOrMeta>}{Delete}{/ControlOrMeta}';

const TASK_AFTER_NESTED = '- [ ] top\n  - [ ] child\n- [ ] next';
const TASK_AFTER_TICKED = '- [ ] a\n  - [ ] b\n  - [x] c\n- [ ] d';
const FLAT_TASKS = '- [ ] alpha\n- [ ] bravo\n- [x] charlie';

describe('joining list items', () => {
  test.each<{ name: string; page: string; caret: Caret; keys: string; becomes: string }>([
    {
      name: 'Backspace joins a task to the nested task above it, still a task at that depth',
      page: TASK_AFTER_NESTED,
      caret: { before: 'next' },
      keys: BACKSPACE,
      becomes: '- [ ] top\n  - [ ] childnext\n',
    },
    {
      name: 'Cmd or Ctrl Backspace does the same',
      page: TASK_AFTER_NESTED,
      caret: { before: 'next' },
      keys: MOD_BACKSPACE,
      becomes: '- [ ] top\n  - [ ] childnext\n',
    },
    {
      name: 'Backspace joins a numbered item to the nested one above it',
      page: '1. top\n   1. child\n2. next',
      caret: { before: 'next' },
      keys: BACKSPACE,
      becomes: '1. top\n   1. childnext\n',
    },
    {
      name: 'Backspace joins an item to one nested two deep',
      page: '- a\n  - b\n    - c\n- d',
      caret: { before: 'd' },
      keys: BACKSPACE,
      becomes: '- a\n  - b\n    - cd\n',
    },
    {
      name: 'Backspace joins an item to the code that ends the item above it',
      page: '- top\n  - child\n\n    ```\n    fence\n    ```\n- next',
      caret: { before: 'next' },
      keys: BACKSPACE,
      becomes: '- top\n  - child\n\n    ```\n    fencenext\n    ```\n',
    },
    {
      name: 'Delete pulls the next task into a ticked nested one, which keeps its depth and tick',
      page: TASK_AFTER_TICKED,
      caret: { after: 'c' },
      keys: DELETE,
      becomes: '- [ ] a\n  - [ ] b\n  - [x] cd\n',
    },
    {
      name: 'Cmd or Ctrl Delete does the same',
      page: TASK_AFTER_TICKED,
      caret: { after: 'c' },
      keys: MOD_DELETE,
      becomes: '- [ ] a\n  - [ ] b\n  - [x] cd\n',
    },
    {
      name: 'Delete pulls the next item into one nested two deep',
      page: '- a\n  - b\n    - c\n  - d',
      caret: { after: 'c' },
      keys: DELETE,
      becomes: '- a\n  - b\n    - cd\n',
    },
    {
      name: 'Backspace joins two tasks side by side',
      page: FLAT_TASKS,
      caret: { before: 'charlie' },
      keys: BACKSPACE,
      becomes: '- [ ] alpha\n- [ ] bravocharlie\n',
    },
    {
      name: 'Delete joins two tasks side by side',
      page: FLAT_TASKS,
      caret: { after: 'bravo' },
      keys: DELETE,
      becomes: '- [ ] alpha\n- [ ] bravocharlie\n',
    },
    {
      name: 'Backspace takes the first item out of its list, without joining the paragraph above',
      page: 'above\n\n- alpha\n- bravo',
      caret: { before: 'alpha' },
      keys: BACKSPACE,
      becomes: 'above\n\nalpha\n\n- bravo\n',
    },
    {
      name: 'Backspace after leaving a list goes back into it, with no stray bullet',
      page: '- item one',
      caret: { after: 'item one' },
      keys: `{Enter}{Enter}${BACKSPACE}`,
      becomes: '- item one\n',
    },
    {
      name: 'Backspace removes a nested item just added',
      page: '- top\n  - sub',
      caret: { after: 'sub' },
      keys: `{Enter}${BACKSPACE}`,
      becomes: '- top\n  - sub\n',
    },
    {
      name: 'Backspace removes an emptied item below a nested one',
      page: '- top\n  - child\n- next',
      caret: { before: 'next' },
      keys: `{Shift>}{End}{/Shift}${DELETE}${BACKSPACE}`,
      becomes: '- top\n  - child\n',
    },
  ])('$name', async ({ page, caret, keys, becomes }) => {
    const editor = openPage(page);
    selectBetween(editor, caret);

    await userEvent.keyboard(keys);

    expect(saved(editor)).toBe(becomes);
  });

  test('Backspace over a selection that ends at the next item leaves that item in the list', async () => {
    const editor = openPage(TASK_AFTER_NESTED);
    selectBetween(editor, { before: 'child' }, { before: 'next' });

    await userEvent.keyboard(BACKSPACE);

    expect(saved(editor)).toBe('- [ ] top\n- [ ] next\n');
  });

  test.each([BACKSPACE, DELETE, MOD_DELETE])(
    '%s takes out an item selected from the end of the one above it',
    async (keys) => {
      const editor = openPage('- one\n- two\n- three');
      selectBetween(editor, { after: 'one' }, { after: 'two' });

      await userEvent.keyboard(keys);

      expect(saved(editor)).toBe('- one\n- three\n');
    },
  );

  test.each<{ keys: string; page: string; caret: Caret; keeps: string[] }>([
    {
      keys: BACKSPACE,
      page: '- top\n  - child\n- next\n\n  second para',
      caret: { before: 'next' },
      keeps: ['top', 'childnext', 'second para'],
    },
    {
      keys: DELETE,
      page: '- a\n  - b\n- d\n\n  d two',
      caret: { after: 'b' },
      keeps: ['a', 'bd', 'd two'],
    },
  ])(
    '$keys keeps the second paragraph of the item it joins',
    async ({ keys, page, caret, keeps }) => {
      const editor = openPage(page);
      selectBetween(editor, caret);

      await userEvent.keyboard(keys);

      expect(paragraphs(editor)).toEqual(keeps);
    },
  );
});

describe('nesting list items with Tab', () => {
  test.each<{ name: string; page: string; item: string; becomes: string }>([
    {
      name: 'a numbered item stays numbered',
      page: '1. one\n2. two\n3. three',
      item: 'two',
      becomes: '1. one\n   1. two\n3. three\n',
    },
    {
      name: 'an item keeps the marker its list is written with',
      page: '* one\n* two',
      item: 'two',
      becomes: '* one\n  * two\n',
    },
    {
      name: 'an item joins the list already nested there, whatever its kind',
      page: '1. one\n   - in\n2. two',
      item: 'two',
      becomes: '1. one\n   - in\n   - two\n',
    },
    {
      name: 'an item is numbered on from the ones already nested there',
      page: '1. one\n   1. in\n5. two',
      item: 'two',
      becomes: '1. one\n   1. in\n   2. two\n',
    },
    {
      name: 'the items already nested there keep their numbers',
      page: '1. one\n   1. in\n   1. too\n2. two',
      item: 'two',
      becomes: '1. one\n   1. in\n   1. too\n   1. two\n',
    },
    {
      name: 'an item keeps the bracket its list is numbered with',
      page: '1) one\n2) two',
      item: 'two',
      becomes: '1) one\n   1) two\n',
    },
  ])('$name', async ({ page, item, becomes }) => {
    const editor = openPage(page);
    selectBetween(editor, { after: item });

    await userEvent.keyboard('{Tab}');

    expect(saved(editor)).toBe(becomes);
  });

  test('a selection that crosses levels nests every item it touches', async () => {
    const editor = openPage('1. one\n2. two\n   - in\n3. three');
    selectBetween(editor, { before: 'in' }, { after: 'three' });

    await userEvent.keyboard('{Tab}');

    expect(saved(editor)).toBe('1. one\n   1. two\n      - in\n   2. three\n');
  });
});

test.each([
  ['an empty page', 'x'],
  ['a line below a nested list', '- top\n  - child\n\nx'],
])(
  'Backspace right after "- " made a list on %s gives the typed text back',
  async (_where, page) => {
    const editor = openPage(page);
    selectBetween(editor, { after: 'x' });
    await userEvent.keyboard(`${BACKSPACE}- `);
    expect(editor.state.selection.$from.node(-1).type.name).toBe('listItem');

    await userEvent.keyboard(BACKSPACE);

    expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
    expect(editor.state.doc.lastChild?.textContent).toBe('- ');
  },
);
