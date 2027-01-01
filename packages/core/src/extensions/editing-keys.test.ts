import { Editor, isMacOS, type JSONContent } from '@tiptap/core';
import { NodeSelection, type Plugin, TextSelection } from '@tiptap/pm/state';
import { assert, describe, expect, onTestFinished, test } from 'vitest';
import { MarkdownManager } from '../markdown/index.ts';
import { selectedListKind, setTaskBranchChecked } from './list.ts';
import { sharedExtensions } from './shared.ts';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

const CARET = '^';

function openPage(source: string): Editor {
  const editor = new Editor({
    element: null,
    extensions: sharedExtensions,
    content: markdown.parseWithFallback(source),
  });
  onTestFinished(() => editor.destroy());
  const { state, extensionManager } = editor;
  const carets: number[] = [];
  state.doc.descendants((node, pos) => {
    for (const { index } of node.text?.matchAll(/\^/g) ?? []) carets.push(pos + index);
  });
  const [start, end = start] = carets;
  assert(start !== undefined);
  const { tr } = state;
  if (end !== start) tr.delete(end, end + 1);
  tr.delete(start, start + 1);
  tr.setSelection(TextSelection.create(tr.doc, start, end === start ? start : end - 1));
  editor.view.updateState(state.apply(tr).reconfigure({ plugins: extensionManager.plugins }));
  return editor;
}

function shown({ state }: Editor): string {
  const { empty, from, to } = state.selection;
  const tr = state.tr.insertText(CARET, to);
  if (!empty) tr.insertText(CARET, from);
  return markdown.serialize(tr.doc.toJSON());
}

type Content = JSONContent['content'];

function blocks(editor: Editor): Content {
  return editor.getJSON().content?.map(({ type, content }) => ({ type, content }));
}

function asTyped(text: string): Content {
  return [{ type: 'paragraph', content: [{ type: 'text', text }] }];
}

function firstToHandle(editor: Editor, handle: (plugin: Plugin) => unknown): boolean {
  return editor.state.plugins.some((plugin) => handle(plugin) === true);
}

function handles(editor: Editor, chord: string): boolean {
  const [key, ...held] = chord.split('-').reverse();
  const event = {
    key,
    altKey: held.includes('Alt'),
    ctrlKey: held.includes('Mod') && !isMacOS(),
    metaKey: held.includes('Mod') && isMacOS(),
    shiftKey: held.includes('Shift'),
  } as KeyboardEvent;
  return firstToHandle(editor, (plugin) =>
    plugin.props.handleKeyDown?.call(plugin, editor.view, event),
  );
}

function insert(editor: Editor, text: string): void {
  const { from, to } = editor.state.selection;
  const plainly = () => editor.state.tr.insertText(text, from, to);
  const handled = firstToHandle(editor, (plugin) =>
    plugin.props.handleTextInput?.call(plugin, editor.view, from, to, text, plainly),
  );
  if (!handled) editor.view.dispatch(plainly());
}

function type(editor: Editor, keys: string): void {
  for (const [key, chord] of keys.matchAll(/\{(.+?)\}|./g)) {
    if (chord) expect(handles(editor, chord), `${chord} is left to the browser`).toBe(true);
    else insert(editor, key);
  }
}

interface Edit {
  readonly name: string;
  readonly page: string;
  readonly keys: string;
  readonly becomes: string;
}

function expectEdit({ page, keys, becomes }: Edit): void {
  const editor = openPage(page);
  type(editor, keys);
  expect(shown(editor)).toBe(becomes);
}

const TASK_AFTER_NESTED = '- [ ] top\n  - [ ] child\n- [ ] ^next';
const TASK_AFTER_TICKED = '- [ ] a\n  - [ ] b\n  - [x] c^\n- [ ] d';

describe('Backspace and Delete in a list', () => {
  test.each<Edit>([
    {
      name: 'Backspace joins a task to the nested task above it, still a task at that depth',
      page: TASK_AFTER_NESTED,
      keys: '{Backspace}',
      becomes: '- [ ] top\n  - [ ] child^next\n',
    },
    {
      name: 'Cmd or Ctrl Backspace does the same',
      page: TASK_AFTER_NESTED,
      keys: '{Mod-Backspace}',
      becomes: '- [ ] top\n  - [ ] child^next\n',
    },
    {
      name: 'Backspace joins a numbered item to the nested one above it',
      page: '1. top\n   1. child\n2. ^next',
      keys: '{Backspace}',
      becomes: '1. top\n   1. child^next\n',
    },
    {
      name: 'Backspace joins an item to one nested two deep',
      page: '- a\n  - b\n    - c\n- ^d',
      keys: '{Backspace}',
      becomes: '- a\n  - b\n    - c^d\n',
    },
    {
      name: 'Backspace joins an item to the code that ends the item above it',
      page: '- top\n  - child\n\n    ```\n    fence\n    ```\n- ^next',
      keys: '{Backspace}',
      becomes: '- top\n  - child\n\n    ```\n    fence^next\n    ```\n',
    },
    {
      name: 'Backspace moves a line into the quote that ends the list above it',
      page: '- top\n\n  > said\n\n^next',
      keys: '{Backspace}',
      becomes: '- top\n\n  > said\n  >\n  > ^next\n',
    },
    {
      name: 'Backspace keeps the second paragraph of the item it joins',
      page: '- top\n  - child\n- ^next\n\n  second para',
      keys: '{Backspace}',
      becomes: '- top\n  - child^next\n\n  second para\n',
    },
    {
      name: 'Backspace joins two tasks side by side',
      page: '- [ ] alpha\n- [ ] bravo\n- [x] ^charlie',
      keys: '{Backspace}',
      becomes: '- [ ] alpha\n- [ ] bravo^charlie\n',
    },
    {
      name: 'Backspace takes the first item out of its list, without joining the paragraph above',
      page: 'above\n\n- ^alpha\n- bravo',
      keys: '{Backspace}',
      becomes: 'above\n\n^alpha\n\n- bravo\n',
    },
    {
      name: 'Backspace takes an empty first item out of its list and leaves the link below it',
      page: 'above\n\n- ^\n- [a](b)',
      keys: '{Backspace}',
      becomes: 'above\n\n^\n\n- [a](b)\n',
    },
    {
      name: 'Backspace after leaving a list goes back into it, with no stray bullet',
      page: '- item one^',
      keys: '{Enter}{Enter}{Backspace}',
      becomes: '- item one^\n',
    },
    {
      name: 'Backspace removes a nested item just added',
      page: '- top\n  - sub^',
      keys: '{Enter}{Backspace}',
      becomes: '- top\n  - sub^\n',
    },
    {
      name: 'Backspace removes an emptied item below a nested one',
      page: '- top\n  - child\n- ^next^',
      keys: '{Delete}{Backspace}',
      becomes: '- top\n  - child^\n',
    },
    {
      name: 'Backspace over a selection that ends at the next item leaves that item in the list',
      page: '- [ ] top\n  - [ ] ^child\n- [ ] ^next',
      keys: '{Backspace}',
      becomes: '- [ ] top\n- [ ] ^next\n',
    },
    {
      name: 'Delete pulls the next task into a ticked nested one, which keeps its depth and tick',
      page: TASK_AFTER_TICKED,
      keys: '{Delete}',
      becomes: '- [ ] a\n  - [ ] b\n  - [x] c^d\n',
    },
    {
      name: 'Cmd or Ctrl Delete does the same',
      page: TASK_AFTER_TICKED,
      keys: '{Mod-Delete}',
      becomes: '- [ ] a\n  - [ ] b\n  - [x] c^d\n',
    },
    {
      name: 'Delete pulls the next item into one nested two deep',
      page: '- a\n  - b\n    - c^\n  - d',
      keys: '{Delete}',
      becomes: '- a\n  - b\n    - c^d\n',
    },
    {
      name: 'Delete at the end of a list pulls up the words below it',
      page: '- one\n- two^\n\nnext',
      keys: '{Delete}',
      becomes: '- one\n- two^next\n',
    },
    {
      name: 'Delete at the end of a nested item pulls up a whole heading',
      page: '- one\n  - two^\n\n## next',
      keys: '{Delete}',
      becomes: '- one\n  - two^next\n',
    },
    {
      name: 'Delete at the end of a list pulls up code with its line breaks',
      page: '- one\n- two^\n\n```\nnext\nmore\n```',
      keys: '{Delete}',
      becomes: '- one\n- two^next\\\n  more\n',
    },
    {
      name: 'Delete at the end of a list pulls up one number and leaves the others numbered',
      page: '- one\n- two^\n\n1. next\n2. more\n3. last',
      keys: '{Delete}',
      becomes: '- one\n- two^next\n\n1. more\n2. last\n',
    },
    {
      name: 'Delete at the end of a list takes out the empty line below it',
      page: '- one\n- two^\n\n\n\nnext',
      keys: '{Delete}{Delete}{Delete}',
      becomes: '- one\n- two^next\n',
    },
    {
      name: 'Delete in an empty bullet takes it out and keeps the heading below it',
      page: '- one\n- ^\n\n## next',
      keys: '{Delete}',
      becomes: '- one\n\n## ^next\n',
    },
    {
      name: 'Delete in an empty bullet takes out the empty line below it',
      page: '- one\n- ^\n\n\n\nnext',
      keys: '{Delete}',
      becomes: '- one\n- ^\n\n\nnext\n',
    },
    {
      name: 'Delete on an empty line in a nested item leaves the next item an item',
      page: '- a\n  - b\n\n    ^\n- [ ] d',
      keys: '{Delete}',
      becomes: '- a\n  - b\n- [ ] ^d\n',
    },
    {
      name: 'Delete behind code pulls the words below into it',
      page: '- one\n\n  ```\n  run^\n  ```\n\nnext',
      keys: '{Delete}',
      becomes: '- one\n\n  ```\n  run^next\n  ```\n',
    },
    {
      name: 'Delete behind code joins the code below it, which keeps its lines',
      page: '- one\n\n  ```\n  run^\n  ```\n\n```\nnext\nmore\n```',
      keys: '{Delete}',
      becomes: '- one\n\n  ```\n  run^next\n  more\n  ```\n',
    },
    {
      name: 'Delete behind code brings the next item with a formula in below the code',
      page: '- one\n\n  ```\n  run^\n  ```\n- see $x$ here',
      keys: '{Delete}',
      becomes: '- one\n\n  ```\n  run^\n  ```\n\n  see $x$ here\n',
    },
    {
      name: 'Delete behind code in a quote keeps the formula in the quote below',
      page: '> - step\n>\n>   ```\n>   run^\n>   ```\n\n> Area is $a$ here',
      keys: '{Delete}',
      becomes: '> - step\n>\n>   ```\n>   run^\n>   ```\n>\n> Area is $a$ here\n',
    },
    {
      name: 'Delete on an empty line in an item keeps the heading below it',
      page: '- one\n\n  ^\n\n  ## next',
      keys: '{Delete}',
      becomes: '- one\n\n  ## ^next\n',
    },
    {
      name: 'Delete keeps the second paragraph of the item it joins',
      page: '- a\n  - b^\n- d\n\n  d two',
      keys: '{Delete}',
      becomes: '- a\n  - b^d\n\n  d two\n',
    },
    {
      name: 'Delete takes out an item selected from the end of the one above it',
      page: '- one^\n- two^\n- three',
      keys: '{Delete}',
      becomes: '- one^\n- three\n',
    },
    {
      name: 'Cmd or Ctrl Delete takes it out too',
      page: '- one^\n- two^\n- three',
      keys: '{Mod-Delete}',
      becomes: '- one^\n- three\n',
    },
    {
      name: 'Delete joins two tasks side by side',
      page: '- [ ] alpha\n- [ ] bravo^\n- [x] charlie',
      keys: '{Delete}',
      becomes: '- [ ] alpha\n- [ ] bravo^charlie\n',
    },
    {
      name: 'Delete in an empty task takes it out, and the next one keeps its box',
      page: '- [x] ^\n- [ ] next',
      keys: '{Delete}',
      becomes: '- [ ] ^next\n',
    },
    {
      name: 'Delete in an empty open task leaves a done one done',
      page: '- [ ] ^\n- [x] next',
      keys: '{Delete}',
      becomes: '- [x] ^next\n',
    },
    {
      name: 'Delete in an empty task at the end of the page leaves it there',
      page: '- [ ] first\n- [x] ^',
      keys: '{Delete}',
      becomes: '- [ ] first\n- [x] ^\n',
    },
    {
      name: 'Backspace below an empty task takes it out too',
      page: '- [x]\n- [ ] ^next',
      keys: '{Backspace}',
      becomes: '- [ ] ^next\n',
    },
    {
      name: 'Delete in an empty nested task leaves the next one at its depth',
      page: '- [ ] top\n  - [x] ^\n- [ ] next',
      keys: '{Delete}',
      becomes: '- [ ] top\n- [ ] ^next\n',
    },
    {
      name: 'Backspace below an empty nested task does the same',
      page: '- [ ] top\n  - [x]\n- [ ] ^next',
      keys: '{Backspace}',
      becomes: '- [ ] top\n- [ ] ^next\n',
    },
    {
      name: 'Delete in an empty task above a heading keeps the heading',
      page: '- [ ] first\n- [x] ^\n\n## next',
      keys: '{Delete}',
      becomes: '- [ ] first\n\n## ^next\n',
    },
    {
      name: 'Backspace in a heading below an empty task does the same',
      page: '- [ ] first\n- [x]\n\n## ^next',
      keys: '{Backspace}',
      becomes: '- [ ] first\n\n## ^next\n',
    },
    {
      name: 'Delete in a table cell that holds only an empty task leaves the row as it is',
      page: '| a | b | c |\n| - | - | - |\n| one | ^ | three |',
      keys: '{Mod-Shift-9}{Delete}',
      becomes: '| a | b | c |\n| - | - | - |\n| one | - | ^three |\n',
    },
    {
      name: 'Delete in the only task of a footnote keeps the footnote',
      page: 'text[^1]\n\n[^1]: - [x] ^\n\nnext',
      keys: '{Delete}',
      becomes: 'text[^1]\n\n[^1]: - [x] \n\n^next\n',
    },
    {
      name: 'Delete in an empty task keeps the tasks nested in it',
      page: '- [x] ^\n  - [ ] child\n- [ ] next',
      keys: '{Delete}',
      becomes: '- [x] \n\n  - [ ] ^child\n- [ ] next\n',
    },
    {
      name: 'Backspace below the tasks nested in an empty one keeps them',
      page: '- [x]\n  - [ ] child\n- [ ] ^next',
      keys: '{Backspace}',
      becomes: '- [x]\n  - [ ] child^next\n',
    },
    {
      name: 'Delete in an empty task takes out the empty line below it',
      page: '- [x] ^\n- [ ]\n- [ ] last',
      keys: '{Delete}',
      becomes: '- [x] ^\n- [ ] last\n',
    },
    {
      name: 'Backspace below an empty bullet goes up into it',
      page: '- one\n-\n\n^next',
      keys: '{Backspace}',
      becomes: '- one\n- ^next\n',
    },
    {
      name: 'Backspace on an empty line goes up into the empty task',
      page: '- [x]\n\n^',
      keys: '{Backspace}',
      becomes: '- [x] ^\n',
    },
  ])('$name', expectEdit);

  test.each([
    { below: 'an item with one nested under it', page: '- one^\n  - next\n    - more\n' },
    { below: 'broken source', page: '- one^\n\n<A>\nnext\n</B>\n' },
    { below: 'a divider', page: '- one^\n\n---\n' },
  ])('Delete above $below selects it and changes nothing', ({ page }) => {
    const editor = openPage(page);
    type(editor, '{Delete}');
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(markdown.serialize(editor.getJSON())).toBe(page.replace(CARET, ''));
  });
});

describe('a line pulled up into the code above it keeps what is written in it', () => {
  const CODE = '```js\npack()';
  test.each<Edit>([
    {
      name: 'a page link, with Backspace at its start',
      page: `${CODE}\n\`\`\`\n\n^Trip [[guide]] end`,
      keys: '{Backspace}',
      becomes: `${CODE}^Trip [[guide]] end\n\`\`\`\n`,
    },
    {
      name: 'a tag, a formula, a component and a picture, with Delete at the end of the code',
      page: `${CODE}^\n\`\`\`\n\nTrip #topic $a+b$ <Badge>new</Badge> ![Shot](shot.png)`,
      keys: '{Delete}',
      becomes: `${CODE}^Trip #topic $a+b$ <Badge>new</Badge> ![Shot](shot.png)\n\`\`\`\n`,
    },
    {
      name: 'a tag, when the two lines below it hold the same one',
      page: `${CODE}^\n\`\`\`\n\n#topic\n\n#topic\n\n#topic`,
      keys: '{Delete}',
      becomes: `${CODE}^#topic\n\`\`\`\n\n#topic\n\n#topic\n`,
    },
    {
      name: 'a page link in the next item of a list, whose nested item comes along',
      page: '- ```js\n  pack()\n  ```\n- ^Trip [[guide]] end\n  - below',
      keys: '{Backspace}',
      becomes: '- ```js\n  pack()^Trip [[guide]] end\n  ```\n  - below\n',
    },
    {
      name: 'a tag at the start of the next item of a list',
      page: '- ```js\n  pack()\n  ```\n- ^#topic\n- last',
      keys: '{Backspace}',
      becomes: '- ```js\n  pack()^#topic\n  ```\n- last\n',
    },
    {
      name: 'a page link in the same item',
      page: '- One\n\n  ```js\n  pack()\n  ```\n\n  ^Trip [[guide]] end',
      keys: '{Backspace}',
      becomes: '- One\n\n  ```js\n  pack()^Trip [[guide]] end\n  ```\n',
    },
    {
      name: 'a page link below a list whose nested item ends in code',
      page: '- One\n  - ```js\n    pack()\n    ```\n\n^Trip [[guide]] end',
      keys: '{Backspace}',
      becomes: '- One\n  - ```js\n    pack()^Trip [[guide]] end\n    ```\n',
    },
    {
      name: 'a page link beside bold words and a line break, whose words stay',
      page: `${CODE}^\n\`\`\`\n\nTrip **[[guide]]** **today**\\\nand on`,
      keys: '{Delete}',
      becomes: `${CODE}^Trip [[guide]] today\nand on\n\`\`\`\n`,
    },
  ])('$name', expectEdit);
});

describe('Enter, Tab and Shift+Tab in a list', () => {
  test.each<Edit>([
    {
      name: 'Enter starts another bullet',
      page: '- one^',
      keys: '{Enter}two',
      becomes: '- one\n- two^\n',
    },
    {
      name: 'Enter starts the next number',
      page: '1. one^',
      keys: '{Enter}two',
      becomes: '1. one\n2. two^\n',
    },
    {
      name: 'Enter repeats the number in a list numbered 1, 1',
      page: '1. one\n1. two^',
      keys: '{Enter}three',
      becomes: '1. one\n1. two\n1. three^\n',
    },
    {
      name: 'Enter after an open task starts an open one',
      page: '- [ ] one^',
      keys: '{Enter}two',
      becomes: '- [ ] one\n- [ ] two^\n',
    },
    {
      name: 'Enter after a ticked task starts an open one',
      page: '- [x] one^',
      keys: '{Enter}two',
      becomes: '- [x] one\n- [ ] two^\n',
    },
    {
      name: 'Enter inside a ticked task leaves both halves ticked',
      page: '- [x] one^two',
      keys: '{Enter}',
      becomes: '- [x] one\n- [x] ^two\n',
    },
    {
      name: 'Tab nests an item under the one above it',
      page: '- one\n- two^',
      keys: '{Tab}',
      becomes: '- one\n  - two^\n',
    },
    {
      name: 'Tab nests a numbered item and closes the gap in the outer list',
      page: '1. one\n2. two^\n3. three',
      keys: '{Tab}',
      becomes: '1. one\n   1. two^\n2. three\n',
    },
    {
      name: 'Tab numbers an item on from the ones already nested there',
      page: '1. one\n   1. in\n5. two^',
      keys: '{Tab}',
      becomes: '1. one\n   1. in\n   2. two^\n',
    },
    {
      name: 'Tab leaves the numbers of the items already nested there',
      page: '1. one\n   1. in\n   1. too\n2. two^',
      keys: '{Tab}',
      becomes: '1. one\n   1. in\n   1. too\n   1. two^\n',
    },
    {
      name: 'Tab nests an item with the bracket its list is numbered with',
      page: '1) one\n2) two^',
      keys: '{Tab}',
      becomes: '1) one\n   1) two^\n',
    },
    {
      name: 'Tab nests an item with the marker its list is written with',
      page: '* one\n* two^',
      keys: '{Tab}',
      becomes: '* one\n  * two^\n',
    },
    {
      name: 'Tab adds an item to the list already nested there, whatever its kind',
      page: '1. one\n   - in\n2. two^',
      keys: '{Tab}',
      becomes: '1. one\n   - in\n   - two^\n',
    },
    {
      name: 'Tab over a selection that crosses levels nests every item it touches',
      page: '1. one\n2. two\n   - ^in\n3. three^',
      keys: '{Tab}',
      becomes: '1. one\n   1. two\n      - ^in\n   2. three^\n',
    },
    {
      name: 'Shift+Tab only lifts the selected line between two tasks',
      page: '- [x] Paint^\n- Frame\n- [x] ^Hang',
      keys: '{Shift-Tab}',
      becomes: '- [x] Paint^\n\nFrame\n\n- [x] ^Hang\n',
    },
    {
      name: 'Shift+Tab selects the previous cell inside a checked item',
      page: '- [x] Count\n\n  | Fruit | Grams |\n  | - | - |\n  | Fig | ^80 |',
      keys: '{Shift-Tab}',
      becomes: '- [x] Count\n\n  | Fruit | Grams |\n  | - | - |\n  | ^Fig^ | 80 |\n',
    },
    {
      name: 'Shift+Tab takes out both items when the selection runs from a cell into the next one',
      page: '- Pack\n\n  | Fruit | Grams |\n  | - | - |\n  | Fig | ^80 |\n- Wei^gh',
      keys: '{Shift-Tab}',
      becomes: 'Pack\n\n| Fruit | Grams |\n| - | - |\n| Fig | ^80 |\n\nWei^gh\n',
    },
    {
      name: 'Shift+Tab keeps the task when only a cell is marked, up to the start of the next one',
      page: '- [x] Pack\n\n  | Fruit | Grams |\n  | - | - |\n  | Fig | ^80 |\n- [x] ^Weigh',
      keys: '{Shift-Tab}',
      becomes: '- [x] Pack\n\n  | Fruit | Grams |\n  | - | - |\n  | ^Fig^ | 80 |\n- [x] Weigh\n',
    },
    {
      name: 'Shift+Tab takes a nested item out again',
      page: '- one\n  - two^',
      keys: '{Shift-Tab}',
      becomes: '- one\n- two^\n',
    },
  ])('$name', expectEdit);
});

describe('a kind of block chosen for several lines', () => {
  test.each<Edit>([
    {
      name: 'only the selected tasks become plain bullets',
      page: '- [x] one\n- [ ] ^two\n- [X] three^\n- [ ] four',
      keys: '{Mod-Shift-8}',
      becomes: '- [x] one\n- ^two\n- three^\n- [ ] four\n',
    },
    {
      name: 'Bullet List takes a plain bullet out from among tasks, which stay checked',
      page: '- [x] one\n- ^two\n- [X] three',
      keys: '{Mod-Shift-8}',
      becomes: '- [x] one\n\n^two\n\n- [X] three\n',
    },
    {
      name: 'Bullet List leaves a task alone that the selection only touches',
      page: '- [x] ^one\n- [x] ^two',
      keys: '{Mod-Shift-8}',
      becomes: '- ^one\n- [x] ^two\n',
    },
    {
      name: 'Ordered List leaves the box of a task that the selection only touches',
      page: '- [x] ^one\n- [x] ^two',
      keys: '{Mod-Shift-7}',
      becomes: '1. ^one\n2. [x] ^two\n',
    },
    {
      name: 'Bullet List leaves a task alone when the selection starts behind its text',
      page: '- [x] one^\n- [x] two^',
      keys: '{Mod-Shift-8}',
      becomes: '- [x] one^\n- two^\n',
    },
    {
      name: 'Bullet List leaves a bullet in the list that the selection only touches',
      page: '- ^one\n- ^two',
      keys: '{Mod-Shift-8}',
      becomes: '^one\n\n- ^two\n',
    },
    {
      name: 'a paragraph that the selection only touches does not become a bullet',
      page: '^one\n\n^two',
      keys: '{Mod-Shift-8}',
      becomes: '- ^one\n\n^two\n',
    },
    {
      name: 'Bullet List over nothing but the break between two paragraphs takes the first',
      page: 'one^\n\n^two',
      keys: '{Mod-Shift-8}',
      becomes: '- one^\n\n^two\n',
    },
    {
      name: 'a task that the selection only touches stays when the lines above it leave the list',
      page: '- [x] ^one\n- [x] two\n- [x] ^three',
      keys: '{Mod-Shift-9}',
      becomes: '^one\n\ntwo\n\n- [x] ^three\n',
    },
    {
      name: 'a selected task without text yet loses its box with the others',
      page: '- [x] ^one\n- [ ] ^',
      keys: '{Mod-Shift-8}',
      becomes: '- ^one\n- ^\n',
    },
    {
      name: 'numbering one task numbers its list and takes only its box',
      page: '- [x] one\n- [ ] ^two\n- [ ] three',
      keys: '{Mod-Shift-7}',
      becomes: '1. [x] one\n2. ^two\n3. [ ] three\n',
    },
    {
      name: 'Ordered List on a numbered task takes only its box',
      page: '1. [x] one\n2. [ ] ^two\n3. [x] three',
      keys: '{Mod-Shift-7}',
      becomes: '1. [x] one\n2. ^two\n3. [x] three\n',
    },
    {
      name: 'making one numbered task a bullet turns its list into bullets and takes only its box',
      page: '4. [ ] one\n5. [x] ^two\n6. [x] three',
      keys: '{Mod-Shift-8}',
      becomes: '- [ ] one\n- ^two\n- [x] three\n',
    },
    {
      name: 'Bullet List over a nested task and the next outer one changes the nested list, up to its end',
      page: '- [x] one\n  - [x] in\n  - [x] ^too\n- [x] two^',
      keys: '{Mod-Shift-8}',
      becomes: '- [x] one\n  - [x] in\n  - ^too\n- [x] two^\n',
    },
    {
      name: 'Bullet List over a nested plain bullet and the next outer task takes out the nested one',
      page: '- [x] one\n  - [x] in\n  - ^too\n- [x] two^',
      keys: '{Mod-Shift-8}',
      becomes: '- [x] one\n  - [x] in\n- ^too\n- [x] two^\n',
    },
    {
      name: 'Bullet List over a task and the text below its list changes the task',
      page: '- [x] one\n- [x] ^two\n\nbelow^',
      keys: '{Mod-Shift-8}',
      becomes: '- [x] one\n- ^two\n\nbelow^\n',
    },
    {
      name: 'Ordered List numbers the whole plain bullet list',
      page: '- one\n- ^two\n- three',
      keys: '{Mod-Shift-7}',
      becomes: '1. one\n2. ^two\n3. three\n',
    },
    {
      name: 'Bullet List changes the whole numbered list without boxes',
      page: '4. one\n5. ^two\n6. three^\n7. four',
      keys: '{Mod-Shift-8}',
      becomes: '- one\n- ^two\n- three^\n- four\n',
    },
    {
      name: 'Task List adds boxes to the whole plain bullet list',
      page: '- one\n- ^two\n- three',
      keys: '{Mod-Shift-9}',
      becomes: '- [ ] one\n- [ ] ^two\n- [ ] three\n',
    },
    {
      name: 'Task List adds the first boxes only to bullets with selected words',
      page: '* one\n* start ^two\n* three^ end\n* four',
      keys: '{Mod-Shift-9}',
      becomes: '* one\n* [ ] start ^two\n* [ ] three^ end\n* four\n',
    },
    {
      name: 'Task List adds a box to one selected bullet without words',
      page: '- one\n- ^\n- ^three',
      keys: '{Mod-Shift-9}',
      becomes: '- one\n- [ ] ^\n- ^three\n',
    },
    {
      name: 'Task List keeps the numbers and skips a line the selection only touches',
      page: '5) one\n6) ^two\n7) ^three',
      keys: '{Mod-Shift-9}',
      becomes: '5) one\n6) [ ] ^two\n7) ^three\n',
    },
    {
      name: 'Task List changes only the selected child when the selection ends in the parent list',
      page: '- [x] one\n  - first\n  - ^last\n- [ ] two^',
      keys: '{Mod-Shift-9}',
      becomes: '- [x] one\n  - first\n  - [ ] ^last\n- [ ] two^\n',
    },
    {
      name: 'choosing Task List again takes the selected numbered item out of the list',
      page: '- one\n- ^two^\n- three',
      keys: '{Mod-Shift-7}{Mod-Shift-9}{Mod-Shift-9}',
      becomes: '1. one\n\n^two^\n\n2. three\n',
    },
    {
      name: 'choosing Task List again lifts the child when the selection ends in the parent list',
      page: '- one\n  - first\n  - ^last\n- two^',
      keys: '{Mod-Shift-9}{Mod-Shift-9}',
      becomes: '- one\n  - first\n- [ ] ^last\n- two^\n',
    },
    {
      name: 'Task List adds a box beside a ticked one and leaves the paragraph after the list',
      page: '- [x] done\n- ^next\n\nfollow up^',
      keys: '{Mod-Shift-9}',
      becomes: '- [x] done\n- [ ] ^next\n\nfollow up^\n',
    },
    {
      name: 'each line made into a to-do gets a box',
      page: '^one\n\ntwo\n\nthree^',
      keys: '{Mod-Shift-9}',
      becomes: '- [ ] ^one\n- [ ] two\n- [ ] three^\n',
    },
    {
      name: 'a bullet between to-dos gets a box and stays in the list',
      page: '- [ ] one\n- ^two\n- three',
      keys: '{Mod-Shift-9}',
      becomes: '- [ ] one\n- [ ] ^two\n- three\n',
    },
    {
      name: 'a bullet selected with a ticked to-do gets a box, and the tick stays',
      page: '- [x] ^one\n- two^',
      keys: '{Mod-Shift-9}',
      becomes: '- [x] ^one\n- [ ] two^\n',
    },
    {
      name: 'to-dos made into to-dos again leave the list',
      page: '- [x] ^one\n- [ ] two^\n- three\n- [x] four',
      keys: '{Mod-Shift-9}',
      becomes: '^one\n\ntwo^\n\n- three\n- [x] four\n',
    },
    {
      name: 'a list made into to-dos leaves the list below one of its lines as it is',
      page: '- ^one\n  - kid\n  - [x] done\n- two^',
      keys: '{Mod-Shift-9}',
      becomes: '- [ ] ^one\n  - kid\n  - [x] done\n- [ ] two^\n',
    },
    {
      name: 'a list below the first line stays as it is when both are made into to-dos',
      page: '^one\n\n- two\n- [x] three^',
      keys: '{Mod-Shift-9}',
      becomes: '- [ ] ^one\n  - two\n  - [x] three^\n',
    },
    {
      name: 'a line below a ticked one gets its box, and the tick above it stays',
      page: '- [x] one\n  - ^kid\n- [ ] two^',
      keys: '{Mod-Shift-9}',
      becomes: '- [x] one\n  - [ ] ^kid\n- [ ] two^\n',
    },
    {
      name: 'a list without a box becomes a to-do list as a whole',
      page: '1. one\n2. ^two',
      keys: '{Mod-Shift-9}',
      becomes: '- [ ] one\n- [ ] ^two\n',
    },
    {
      name: 'a numbered list with one box becomes a to-do list as a whole',
      page: '1. [x] one\n2. ^two\n3. three',
      keys: '{Mod-Shift-9}',
      becomes: '- [x] one\n- [ ] ^two\n- [ ] three\n',
    },
    {
      name: 'lines typed one by one become one code block',
      page: '^npm install\n\nnpm test^',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^npm install\nnpm test^\n```\n',
    },
    {
      name: 'code keeps a shell condition and a directive even outside the selected words',
      page: 'if [[ -d build ]]; ^then deploy; fi\n\n#include <math.h>^',
      keys: '{Mod-Alt-c}',
      becomes: '```\nif [[ -d build ]]; ^then deploy; fi\n#include <math.h>^\n```\n',
    },
    {
      name: 'code keeps page links, tags, and formulas but only the words of formatted text',
      page: '^[[Guide#Setup|Steps]] #docs $a+b$ **run** [help](https://example.org)^',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^[[Guide#Setup|Steps]] #docs $a+b$ run help^\n```\n',
    },
    {
      name: 'code keeps pictures and inline components as Markdown',
      page: '^See ![map](map.png "Old town") and ![[plan.png]] in <Badge>beta</Badge>^',
      keys: '{Mod-Alt-c}',
      becomes:
        '```\n^See ![map](map.png "Old town") and ![[plan.png]] in <Badge>beta</Badge>^\n```\n',
    },
    {
      name: 'words selected before a picture and a link stay the only selected ones in code',
      page: '^See ^![map](map.png)[[Guide]] now',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^See ^![map](map.png)[[Guide]] now\n```\n',
    },
    {
      name: 'words selected up to the middle of a component stay the only selected ones in code',
      page: '^In <Badge>be^ta</Badge> now',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^In <Badge>be^ta</Badge> now\n```\n',
    },
    {
      name: 'a line broken inside a paragraph is broken in code as well',
      page: '^npm ci\\\nnpm test #later^',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^npm ci\nnpm test #later^\n```\n',
    },
    {
      name: 'a paragraph that the selection only touches does not become a heading',
      page: '^one\n\n^two',
      keys: '{Mod-Alt-2}',
      becomes: '## ^one\n\n^two\n',
    },
    {
      name: 'Heading 2 leaves a task alone that the selection only touches',
      page: '- [ ] ^one\n- [x] ^two',
      keys: '{Mod-Alt-2}',
      becomes: '## ^one\n\n- [x] ^two\n',
    },
    {
      name: 'Heading 2 takes a heading back whose line is marked up to the next one',
      page: '## ^one\n\n^two',
      keys: '{Mod-Alt-2}',
      becomes: '^one\n\n^two\n',
    },
    {
      name: 'Text leaves a heading alone that the selection only touches',
      page: '## ^one\n\n## ^two',
      keys: '{Mod-Alt-0}',
      becomes: '^one\n\n## ^two\n',
    },
    {
      name: 'Quote leaves a list outside that the selection only touches',
      page: '^one\n\n- ^two',
      keys: '{Mod-Shift-b}',
      becomes: '> ^one\n\n- ^two\n',
    },
    {
      name: 'Quote leaves a line outside when the selection starts behind its text',
      page: 'one^\n\ntwo^',
      keys: '{Mod-Shift-b}',
      becomes: 'one^\n\n> two^\n',
    },
    {
      name: 'Heading 2 leaves an empty line alone that the selection ends on',
      page: '^one\n\n^',
      keys: '{Mod-Alt-2}',
      becomes: '## ^one\n\n^\n',
    },
    {
      name: 'Quote takes the list of a task out of its quote, each task as done as before',
      page: '> - [ ] one\n> - [x] ^two\n\n^three',
      keys: '{Mod-Shift-b}',
      becomes: '- [ ] one\n- [x] ^two\n\n^three\n',
    },
    {
      name: 'Quote puts the list of a task into a quote',
      page: '- [ ] one\n- [x] two^\n\nthree',
      keys: '{Mod-Shift-b}',
      becomes: '> - [ ] one\n> - [x] two^\n\nthree\n',
    },
    {
      name: 'Quote on a nested item quotes the whole list',
      page: '- one\n  - two^\n- three',
      keys: '{Mod-Shift-b}',
      becomes: '> - one\n>   - two^\n> - three\n',
    },
    {
      name: 'Quote leaves two quotes alone that are marked together',
      page: '> ^one\n\n> two^',
      keys: '{Mod-Shift-b}',
      becomes: '> ^one\n\n> two^\n',
    },
    {
      name: 'a paragraph that the selection only touches does not become code',
      page: '^one\n\n^two',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^one\n```\n\n^two\n',
    },
    {
      name: 'code keeps the ID of a formula that can be linked to',
      page: 'Check ^<InlineMath formula="x^2" id="area" /> here',
      keys: '{Mod-Alt-c}',
      becomes: '```\nCheck ^<InlineMath formula="x^2" id="area" /> here\n```\n',
    },
    {
      name: 'only the paragraph that becomes code gets its tag as text',
      page: '^Check #one\n\n- Keep #two^',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^Check #one\n```\n\n- Keep #two^\n',
    },
    {
      name: 'code pasted as text keeps its empty lines in one code block',
      page: '^import a\nimport b\n\nrun(a)\n\nrun(b)^',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^import a\nimport b\n\nrun(a)\n\nrun(b)^\n```\n',
    },
    {
      name: 'the items of a list become one code block',
      page: '- one\n- ^two\n- three^\n- four',
      keys: '{Mod-Alt-c}',
      becomes: '- one\n\n```\n^two\nthree^\n```\n\n- four\n',
    },
    {
      name: 'a picture between the lines stays a picture',
      page: '^one\n\ntwo\n\n![map](map.png)\n\nthree^',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^one\ntwo\n```\n\n![map](map.png)\n\n```\nthree^\n```\n',
    },
    {
      name: 'a code block above the selected lines stays as it is',
      page: '```js\nabove\n```\n\n^one\n\ntwo^',
      keys: '{Mod-Alt-c}',
      becomes: '```js\nabove\n```\n\n```\n^one\ntwo^\n```\n',
    },
    {
      name: 'a code block that the selection only touches stays a block of its own',
      page: '^one\n\ntwo\n\n```\n^below\n```',
      keys: '{Mod-Alt-c}',
      becomes: '```\n^one\ntwo\n```\n\n```\n^below\n```\n',
    },
  ])('$name', expectEdit);

  test.each([
    ['lines', false],
    ['lists', true],
  ])(
    'code keeps the tags in selected cells with %s and leaves every other cell alone',
    (_with, hasLists) => {
      const editor = openPage(
        '| A | B |\n|---|---|\n| ^x #one #two #three | #keep |\n| y #four^ | #too |',
      );
      const { $from, $to } = editor.state.selection;
      const cells = { anchorCell: $to.before(-1), headCell: $from.before(-1) };
      if (hasLists)
        for (const cell of [cells.anchorCell, cells.headCell])
          editor
            .chain()
            .setTextSelection(cell + 2)
            .toggleBulletList()
            .run();
      const lower = hasLists ? cells.anchorCell + 4 : cells.anchorCell;
      const table = () => editor.state.doc.child(0);
      const others = () => [table().child(1).child(1), table().child(2).child(1)];
      const before = others();
      editor.commands.setCellSelection({ anchorCell: lower, headCell: cells.headCell });
      type(editor, '{Mod-Alt-c}');
      expect(others().every((cell, row) => cell.eq(before[row]))).toBe(true);
      expect(
        [table().child(1).child(0), table().child(2).child(0)].map((cell) => [
          cell.firstChild?.type.name,
          cell.textContent,
        ]),
      ).toEqual([
        ['codeBlock', 'x #one #two #three'],
        ['codeBlock', 'y #four'],
      ]);
    },
  );

  test.each([
    ['all deleted', '', 'git#now'],
    ['replaced with a space', ' ', 'git #now'],
  ])('a line with a component whose letters were %s becomes code', (_how, left, code) => {
    const editor = openPage('git<Badge>beta</Badge>#now^');
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'jsxInline')
        editor.view.dispatch(
          editor.state.tr.insertText(left, pos + 1, pos + 1 + node.content.size),
        );
    });
    expect(editor.state.doc.toString()).toContain('jsxInline');
    type(editor, '{Mod-Alt-c}');
    expect(editor.state.doc.child(0).textContent).toBe(code);
  });

  test('a numbered list that starts at 5 goes on from 6 after its second item leaves it', () => {
    const editor = openPage('5) one\n6) ^two^\n7) three');
    type(editor, '{Mod-Shift-9}{Mod-Shift-9}');
    expect(shown(editor)).toBe('5) one\n\n^two^\n\n6) three\n');
    expect(editor.state.doc.lastChild?.attrs.start).toBe(6);
  });

  test.each([
    {
      name: 'bullets made into to-dos',
      page: '- ^Paint\n- Frame',
      chord: 'Mod-Shift-9',
      becomes: '- [ ] Paint\n- [ ] Frame\n',
    },
    {
      name: 'lines made into to-dos',
      page: '^one\n\ntwo',
      chord: 'Mod-Shift-9',
      becomes: '- [ ] one\n- [ ] two\n',
    },
    {
      name: 'lines made into code',
      page: '^one\n\ntwo',
      chord: 'Mod-Alt-c',
      becomes: '```\none\ntwo\n```\n',
    },
  ])('the whole page selected, $name', ({ page, chord, becomes }) => {
    const editor = openPage(page);
    type(editor, `{Mod-a}{${chord}}`);
    expect(markdown.serialize(editor.getJSON())).toBe(becomes);
  });
});

test('typing --- in a table cell leaves a line of text there', () => {
  const editor = openPage('| Notes |\n| --- |\n| ^ |');
  type(editor, '---');
  expect(editor.state.selection.$from.parent.textContent).toBe('---');
  expect(shown(editor)).toBe('| Notes |\n| --- |\n| ---^ |\n');
});

describe('typing a list', () => {
  test.each<Edit>([
    {
      name: '"1. " after leaving a bullet list starts a numbered one',
      page: '- one^',
      keys: '{Enter}{Enter}1. first',
      becomes: '- one\n\n1. first^\n',
    },
    {
      name: '"- " after leaving a numbered list starts a bullet list',
      page: '1. one^',
      keys: '{Enter}{Enter}- first',
      becomes: '1. one\n\n- first^\n',
    },
    {
      name: '"- " below a bullet list goes on with it',
      page: '- one\n\n^',
      keys: '- two',
      becomes: '- one\n- two^\n',
    },
    {
      name: '"1. " below a numbered list goes on with it',
      page: '1. one\n\n^',
      keys: '1. two',
      becomes: '1. one\n2. two^\n',
    },
    {
      name: '"5) " starts a list at 5, with that bracket',
      page: '^',
      keys: '5) fifth',
      becomes: '5) fifth^\n',
    },
    {
      name: 'a typed task marker stays in the saved table cell',
      page: '| Notes |\n| --- |\n| ^ |',
      keys: '[] Check',
      becomes: '| Notes |\n| --- |\n| [] Check^ |\n',
    },
    {
      name: 'a typed quote sign stays in the saved table cell',
      page: '| Notes |\n| --- |\n| ^ |',
      keys: '> 5',
      becomes: '| Notes |\n| --- |\n| > 5^ |\n',
    },
    {
      name: 'a typed heading sign stays in the saved heading cell',
      page: '| ^ |\n| --- |\n| Notes |',
      keys: '# 5',
      becomes: '| # 5^ |\n| --- |\n| Notes |\n',
    },
    {
      name: 'a quote sign typed where a row begins without a pipe leaves the row in its table',
      page: 'Color | Count\n--- | ---\n^Blue | 17\nRed | 4\n',
      keys: '> ',
      becomes: 'Color | Count\n--- | ---\n^Blue | 17\nRed | 4\n',
    },
    {
      name: 'a heading sign typed where a row begins without a pipe leaves the row in its table',
      page: 'Color | Count\n--- | ---\n^Blue | 17\nRed | 4\n',
      keys: '# ',
      becomes: 'Color | Count\n--- | ---\n^Blue | 17\nRed | 4\n',
    },
    {
      name: 'a quote sign typed further along a row without outer pipes stays',
      page: 'Color | Count\n--- | ---\nBlue | ^17\n',
      keys: '> ',
      becomes: 'Color | Count\n--- | ---\nBlue | > ^17\n',
    },
    {
      name: 'a quote sign typed in a row that has only its leading pipe stays',
      page: '| Color | Count\n| --- | ---\n| ^Blue | 17\n',
      keys: '> ',
      becomes: '| Color | Count\n| --- | ---\n| > ^Blue | 17\n',
    },
    {
      name: 'signs typed around words in a table cell still format them',
      page: '| Notes |\n| --- |\n| ^ |',
      keys: '**5**',
      becomes: '| Notes |\n| --- |\n| **5**^ |\n',
    },
    {
      name: '"[] " in an item makes it a task',
      page: '- one^',
      keys: '{Enter}[] two',
      becomes: '- one\n- [ ] two^\n',
    },
  ])('$name', expectEdit);

  test.each([
    { typed: '[] ', becomes: '- [ ] milk^\n' },
    { typed: '[ ] ', becomes: '- [ ] milk^\n' },
    { typed: '[x] ', becomes: '- [x] milk^\n' },
    { typed: '[X] ', becomes: '- [X] milk^\n' },
    { typed: '- [] ', becomes: '- [ ] milk^\n' },
    { typed: '- [ ] ', becomes: '- [ ] milk^\n' },
    { typed: '* [x] ', becomes: '* [x] milk^\n' },
    { typed: '+ [X] ', becomes: '+ [X] milk^\n' },
  ])('"$typed" makes a task', ({ typed, becomes }) => {
    const editor = openPage('^');
    type(editor, `${typed}milk`);
    expect(shown(editor)).toBe(becomes);
  });

  test.each([
    { suggested: '- [] ', becomes: '- [ ] milk^\n' },
    { suggested: '- [ ] ', becomes: '- [ ] milk^\n' },
    { suggested: '- [x] ', becomes: '- [x] milk^\n' },
  ])('"$suggested" put in at once makes a task', ({ suggested, becomes }) => {
    const editor = openPage('^');
    insert(editor, suggested);
    type(editor, 'milk');
    expect(shown(editor)).toBe(becomes);
  });

  test.each(['[[', '[a] ', '[xy] ', 'a[] ', 'see [x] '])('"%s" stays as typed', (typed) => {
    const editor = openPage('^');
    type(editor, typed);
    expect(blocks(editor)).toEqual(asTyped(typed));
  });
});

describe('Backspace right after what was typed became something else', () => {
  test.each([
    '- ',
    '1. ',
    '[x] ',
    '# ',
    '> ',
    '*** ',
    '**bold**',
    '`code`',
    '![a](https://e.com/i.png)',
  ])('"%s" is back as it was typed', (typed) => {
    const editor = openPage('^');
    type(editor, typed);
    expect(blocks(editor)).not.toEqual(asTyped(typed));

    type(editor, '{Backspace}');

    expect(blocks(editor)).toEqual(asTyped(typed));
  });

  test('"- " below a nested list is back in a paragraph of its own', () => {
    const editor = openPage('- top\n  - child\n\n^');
    type(editor, '- {Backspace}');
    expect(shown(editor)).toBe('- top\n  - child\n\n\\- ^\n');
  });

  test.each(['[x] ', '[ ] '])('"%s" in a bullet is back in it, and it is no task', (typed) => {
    const editor = openPage('- ^');
    type(editor, `${typed}{Backspace}`);

    const { doc } = editor.state;
    expect(doc.childCount).toBe(1);
    const item = doc.firstChild?.firstChild;
    expect(item?.type.name).toBe('listItem');
    expect(item?.attrs.checked).toBeNull();
    expect(item?.textContent).toBe(typed);
    expect(handles(editor, 'Backspace')).toBe(false);
  });
});

describe('formats and lists from the keyboard', () => {
  test('Task List in a cell adds a box there and keeps the surrounding task checked', () => {
    const editor = openPage('- [x] Count\n\n  | Fruit | Grams |\n  | - | - |\n  | ^Fig^ | 80 |');
    type(editor, '{Mod-Shift-9}');
    expect(editor.state.selection.$from.node(-1).attrs.checked).toBe(false);
    expect(editor.state.doc.firstChild?.firstChild?.attrs.checked).toBe(true);
  });

  test('Ordered List numbers both items when the selection runs from a cell into the next one', () => {
    const editor = openPage(
      '- Pack\n\n  | Fruit | Grams |\n  | - | - |\n  | Fig | ^80 |\n- Wei^gh',
    );
    type(editor, '{Mod-Shift-7}');
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.firstChild?.attrs.ordered).toBe(true);
  });

  test('Shift+Tab keeps the task when the marks run from a list in a cell into the next cell', () => {
    const editor = openPage('- [x] Count\n\n  | Fruit | Grams |\n  | - | - |\n  | F^ig | 80 |');
    editor.commands.toggleBulletList();
    const before = editor.getJSON();
    const { from, $from } = editor.state.selection;
    editor.commands.setTextSelection({ from, to: $from.after(-3) + 3 });
    expect(editor.state.selection.$to.parent.textContent).toBe('80');
    expect(selectedListKind(editor.state)).toBeUndefined();
    type(editor, '{Shift-Tab}');
    expect(editor.getJSON()).toEqual(before);
  });

  test('Task List in a marked cell adds a box, and pressed again takes it away', () => {
    const page = '- [x] Count\n\n  | Fruit |\n  | - |\n  | ^Fig |';
    const editor = openPage(page);
    const before = editor.getJSON();
    editor.commands.setCellSelection({ anchorCell: editor.state.selection.$from.before(-1) });
    type(editor, '{Mod-Shift-9}');
    expect(selectedListKind(editor.state)).toEqual({ ordered: false, task: true });
    type(editor, '{Mod-Shift-9}');
    expect(editor.getJSON()).toEqual(before);
  });

  test.each([
    { shown: { ordered: false, task: false }, page: '- one\n  - t^wo\n- th^ree' },
    { shown: { ordered: false, task: true }, page: '- [ ] one\n  - [x] t^wo\n- [ ] th^ree' },
    { shown: { ordered: false, task: false }, page: '- a\n\n  | b |\n  | - |\n  | c^d |\n- e^f' },
    { shown: { ordered: true, task: true }, page: '1. [x] o^n^e' },
  ])('the list shown for $page is $shown', ({ shown, page }) => {
    expect(selectedListKind(openPage(page).state)).toEqual(shown);
  });

  test('a list shortcut in code leaves the task around it alone', () => {
    const page = '- [x] Paint\n\n  ~~~\n  ^draw()^\n  ~~~\n';
    const editor = openPage(page);
    handles(editor, 'Mod-Shift-7');
    expect(shown(editor)).toBe(page);
  });

  test.each([
    ['Task List', 'Mod-Shift-9'],
    ['Heading 2', 'Mod-Alt-2'],
    ['Quote', 'Mod-Shift-b'],
    ['Code Block', 'Mod-Alt-c'],
  ])('%s leaves both sides of a selected divider alone', (_name, keys) => {
    const page = '- [x] Paint^\n\n---\n\n^Frame\n';
    const editor = openPage(page);
    handles(editor, keys);
    expect(shown(editor)).toBe(page);
  });

  test('a line marked upwards is still marked upwards after it became a heading', () => {
    const editor = openPage('^one\n\n^two');
    const { from, to } = editor.state.selection;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, to, from)),
    );
    type(editor, '{Mod-Alt-2}');
    expect(shown(editor)).toBe('## ^one\n\n^two\n');
    expect(editor.state.selection).toMatchObject({ anchor: to, head: from });
  });

  test('Task List leaves a refused selection intact and works on the heading alone', () => {
    const page = '```\n^code\n```\n\n## Follow up^';
    const editor = openPage(page);
    expect(editor.can().toggleTaskList()).toBe(false);
    expect(editor.commands.toggleTaskList()).toBe(false);
    expect(shown(editor)).toBe(`${page}\n`);

    editor.commands.setTextSelection(editor.state.selection.to);
    expect(
      editor
        .chain()
        .command(({ can }) => can().toggleTaskList())
        .run(),
    ).toBe(true);
    expect(shown(editor)).toBe('```\ncode\n```\n\n## Follow up^\n');
    type(editor, '{Mod-Shift-9}');
    expect(shown(editor)).toBe('```\ncode\n```\n\n- [ ] Follow up^\n');
  });

  test.each<Edit>([
    {
      name: 'Enter at the end of a checked task leaves pictures with it and starts an open task',
      page: '- [x] Inspect^\n  <img src="door.png" />\n  <img src="lock.png" />',
      keys: '{Enter}Next',
      becomes: '- [x] Inspect\n  <img src="door.png" />\n  <img src="lock.png" />\n- [ ] Next^\n',
    },
    {
      name: 'Enter after a numbered task label leaves a Markdown picture with that task',
      page: '6. [ ] Inspect^\n\n   ![Door](door.png)',
      keys: '{Enter}Next',
      becomes: '6. [ ] Inspect\n\n   ![Door](door.png)\n7. [ ] Next^\n',
    },
    {
      name: 'Enter after the label of a step leaves the table below it with that step',
      page: '1. Inspect^\n\n   | Door | Lock |\n   | --- | --- |\n   | Red | Old |\n2. Pack',
      keys: '{Enter}Next',
      becomes:
        '1. Inspect\n\n   | Door | Lock |\n   | --- | --- |\n   | Red | Old |\n2. Next^\n3. Pack\n',
    },
    {
      name: 'Enter in the middle of a label takes what is below it along',
      page: '- [ ] Inspect ^doors\n  <img src="door.png" />',
      keys: '{Enter}',
      becomes: '- [ ] Inspect\n- [ ] ^doors\n  <img src="door.png" />\n',
    },
    {
      name: 'Enter after a task label leaves an embedded picture with that task',
      page: '- [ ] Inspect^\n\n  ![[door.png]]',
      keys: '{Enter}Next',
      becomes: '- [ ] Inspect\n\n  ![[door.png]]\n- [ ] Next^\n',
    },
    {
      name: 'Ordered List keeps the heading after a selected bullet',
      page: '* [x] Stay\n* ^Run\n\n## Set up^',
      keys: '{Mod-Shift-7}',
      becomes: '1. [x] Stay\n2. ^Run\n\n## Set up^\n',
    },
    {
      name: 'Bullet List lifts an item with its heading intact',
      page: '- Plan\n\n  ## ^Route^\n\n  Notes',
      keys: '{Mod-Shift-8}',
      becomes: 'Plan\n\n## ^Route^\n\nNotes\n',
    },
    {
      name: 'Task List keeps a heading inside a selected quote',
      page: '^Plan\n\n> ## Route^',
      keys: '{Mod-Shift-9}',
      becomes: '- [ ] ^Plan\n  > ## Route^\n',
    },
    {
      name: 'Bullet List keeps the words and marks of a heading',
      page: '## ^Pack **boots** [map](https://example.org) #trip^',
      keys: '{Mod-Shift-8}',
      becomes: '- ^Pack **boots** [map](https://example.org) #trip^\n',
    },
    {
      name: 'Ordered List numbers headings and text up to the last selected line',
      page: '## ^Pack\n\nWalk\n\n### Rest\n\n## ^Later',
      keys: '{Mod-Shift-7}',
      becomes: '1. ^Pack\n2. Walk\n3. Rest\n\n## ^Later\n',
    },
    {
      name: 'Task List nests only the marked items under the last new task',
      page: '## ^Outing\n\nChoose date\n\n- Print maps^\n- [ ] Buy tickets\n- [ ] Pack lunch',
      keys: '{Mod-Shift-9}',
      becomes:
        '- [ ] ^Outing\n- [ ] Choose date\n  - Print maps^\n\n- [ ] Buy tickets\n- [ ] Pack lunch\n',
    },
    {
      name: 'Bullet List leaves the remaining steps at their original numbers',
      page: '^Outing\n\n5. Buy tickets\n6. Print maps^\n7. Pack lunch',
      keys: '{Mod-Shift-8}',
      becomes: '- ^Outing\n\n  5. Buy tickets\n  6. Print maps^\n\n7. Pack lunch\n',
    },
    {
      name: 'Ordered List leaves the item the selection only touches at its own level',
      page: '## ^Outing\n\n- [x] Print maps\n- [ ] ^Pack lunch',
      keys: '{Mod-Shift-7}',
      becomes: '1. ^Outing\n   - [x] Print maps\n\n- [ ] ^Pack lunch\n',
    },
    {
      name: 'Task List nests existing items under the heading as it does for a paragraph',
      page: '## ^Pack\n\n- Tent\n- [x] Map^',
      keys: '{Mod-Shift-9}',
      becomes: '- [ ] ^Pack\n  - Tent\n  - [x] Map^\n',
    },
    { name: 'Cmd or Ctrl B', page: '^word^', keys: '{Mod-b}', becomes: '**^word^**\n' },
    { name: 'Cmd or Ctrl I', page: '^word^', keys: '{Mod-i}', becomes: '*^word^*\n' },
    { name: 'Cmd or Ctrl Shift 7', page: 'word^', keys: '{Mod-Shift-7}', becomes: '1. word^\n' },
    { name: 'Cmd or Ctrl Shift 8', page: 'word^', keys: '{Mod-Shift-8}', becomes: '- word^\n' },
    { name: 'Cmd or Ctrl Shift 9', page: 'word^', keys: '{Mod-Shift-9}', becomes: '- [ ] word^\n' },
  ])('$name', expectEdit);
});

describe('ticking a task', () => {
  const PAGE = `- [ ] Deep linking
  - [ ] within the app
    - [x] links to another brain
      - [ ] assigned to Alex
  - from Slack
    - [ ] app already installed
- [ ] Offline
`;

  function tick(task: string, checked: boolean, source = PAGE): string {
    const { state } = openPage(`${source}\n^`);
    const { tr } = state;
    state.doc.descendants((node, pos) => {
      if (node.type.name === 'listItem' && node.firstChild?.textContent === task) {
        setTaskBranchChecked(tr, pos, node, checked);
      }
    });
    return `${markdown.serialize(tr.doc.toJSON()).trimEnd()}\n`;
  }

  test('ticks every task nested in it, and leaves plain items plain', () => {
    const ticked = tick('Deep linking', true);
    expect(ticked).toBe(PAGE.replaceAll('[ ]', '[x]').replace('[x] Offline', '[ ] Offline'));
    expect(tick('Deep linking', false, ticked)).toBe(PAGE.replaceAll('[x]', '[ ]'));
  });

  test('leaves the task above it and the other branch alone', () => {
    expect(tick('within the app', true)).toBe(
      PAGE.replace('[ ] within', '[x] within').replace('[ ] assigned', '[x] assigned'),
    );
    const allTicked = PAGE.replaceAll('[ ]', '[x]');
    expect(tick('within the app', false, allTicked)).toBe(
      allTicked.replace(/\[x\] (within|links|assigned)/g, '[ ] $1'),
    );
  });
});
