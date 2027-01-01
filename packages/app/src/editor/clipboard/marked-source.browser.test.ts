import { TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { expect, test } from 'vitest';
import { textPosition } from '../editor-rig.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';

function copy(editor: Editor, from: string, to = from): DataTransfer {
  const end = textPosition(editor, to) + to.length;
  const marked = TextSelection.create(editor.state.doc, textPosition(editor, from), end);
  editor.view.dispatch(editor.state.tr.setSelection(marked));
  editor.view.focus();
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  return clipboard;
}

async function pasted(clipboard: DataTransfer): Promise<string> {
  const page = await mountClipboardEditor('');
  page.view.focus();
  dispatchClipboardEvent(page, 'paste', clipboard);
  return markdown.serialize(page.getJSON());
}

function htmlOf(clipboard: DataTransfer): DataTransfer {
  const html = new DataTransfer();
  html.setData('text/html', clipboard.getData('text/html'));
  return html;
}

function retitle({ state, view }: Editor, title: string): void {
  const { attributes, props } = state.doc.child(0).attrs;
  const retitled = attributes.map((attribute: { name: string }) =>
    attribute.name === 'title' ? { ...attribute, value: title } : attribute,
  );
  view.dispatch(
    state.tr
      .setNodeAttribute(0, 'attributes', retitled)
      .setNodeAttribute(0, 'props', { ...props, title })
      .setNodeAttribute(0, 'sourceDirty', true),
  );
}

const WORDS = 'Buy fresh bread.\n\nCall Ben.';

test.each([
  [
    'a callout',
    `<Callout type="warning" title="Errands">\n\n${WORDS}\n\n</Callout>`,
    '<Callout type="warning" title="Errands">\n  fresh bread\n</Callout>\n',
  ],
  [
    'an accordion in a callout',
    `<Callout>\n\n<Accordion title="Errands">\n\n${WORDS}\n\n</Accordion>\n\n</Callout>`,
    '<Callout>\n  <Accordion title="Errands">\n    fresh bread\n  </Accordion>\n</Callout>\n',
  ],
  [
    'a tab',
    `<Tabs>\n\n<Tab label="Errands">\n\n${WORDS}\n\n</Tab>\n\n</Tabs>`,
    '<Tabs>\n  <Tab label="Errands">\n    fresh bread\n  </Tab>\n</Tabs>\n',
  ],
  [
    'a folded section',
    `<details class="wide" title="Tip">\n<summary><b>Errands</b> now</summary><br>\n\n${WORDS}\n\n</details>`,
    '<details class="wide" title="Tip">\n<summary><b>Errands</b> now</summary><br>\n\nfresh bread\n\n</details>\n',
  ],
  [
    'a folded section with an empty line above its title',
    `<details>\n\n<summary><b>Errands</b> now</summary><br>\n\n${WORDS}\n\n</details>`,
    '<details>\n<summary><b>Errands</b> now</summary><br>\n\nfresh bread\n\n</details>\n',
  ],
  [
    'a callout of GitHub',
    `> [!hint] Errands\n> ${WORDS.replace('\n\n', '\n>\n> ')}\n`,
    '> [!hint] Errands\n> fresh bread\n',
  ],
])(
  'words marked in %s on a page one only reads bring no other words of it along',
  async (_block, source, expected) => {
    const page = await mountClipboardEditor(source, null, { readOnly: true });

    const clipboard = copy(page, 'fresh bread');

    expect(clipboard.getData('text/html')).toContain('fresh bread');
    for (const format of clipboard.types) {
      expect(clipboard.getData(format), format).not.toContain('Ben');
    }
    expect(await pasted(clipboard)).toBe(expected);
    expect(await pasted(htmlOf(clipboard))).toBe(expected);
  },
);

test.each([
  [
    'some words around a note in a callout',
    `<Callout>\n\nBuy %%soon%% fresh bread.\n\nCall Ben.\n\n</Callout>`,
  ],
  ['all words around a note in a callout', '<Callout>\n\nBuy %%soon%% fresh\n\n</Callout>'],
  [
    'words around a note in a callout of GitHub',
    '> [!hint]\n> Buy %%soon%% fresh bread.\n>\n> Call Ben.',
  ],
  [
    'a link with a note in its title',
    '<details>\n<summary>Errands</summary>\n\nBuy [the](https://example.com "%%soon%%") fresh bread.\n\nCall Ben.\n\n</details>',
  ],
])('%s bring no note to other apps', async (_what, source) => {
  const page = await mountClipboardEditor(source, null, { readOnly: true });

  const html = copy(page, 'Buy', 'fresh').getData('text/html');

  expect(html).toContain('fresh');
  expect(html).not.toMatch(/Ben|soon/);
});

test.each([
  ['a callout', '<Callout>\n\nBuy LINK bread.\n\n</Callout>'],
  ['a folded section', '<details>\n<summary>Errands</summary>\n\nBuy LINK bread.\n\n</details>'],
  ['a callout of GitHub', '> [!hint]\n> Buy LINK bread.'],
])(
  'all words of %s bring nothing of a link to other apps that the copy leaves out',
  async (_block, source) => {
    const link = '[fresh](file:///Users/ana/list.pdf "%%soon%%")';
    const page = await mountClipboardEditor(source.replace('LINK', link), null, { readOnly: true });

    const html = copy(page, 'Buy', 'bread.').getData('text/html');

    expect(html).toContain('fresh');
    expect(html).not.toMatch(/file:|soon/);
  },
);

test('words deleted from a callout do not come along when the rest is copied', async () => {
  const page = await mountClipboardEditor(`<Callout>\n\n${WORDS}\n\n</Callout>`);
  const deleted = textPosition(page, 'Call Ben.');
  page.view.dispatch(page.state.tr.delete(deleted - 1, deleted + 'Call Ben.'.length + 1));
  page.setEditable(false);

  const clipboard = copy(page, 'Buy', 'bread.');

  expect(clipboard.getData('text/html')).toContain('fresh');
  expect(clipboard.getData('text/html')).not.toContain('Ben');
});

test('a callout with all its words marked is pasted as it was written', async () => {
  const source = `<Callout  type='warning'>\n\n${WORDS}\n\n</Callout>\n`;
  const page = await mountClipboardEditor(source, null, { readOnly: true });

  expect(await pasted(copy(page, 'Buy', 'Ben.'))).toBe(source);
});

test('a callout with a new title and all its words marked keeps the rest as it was written', async () => {
  const source = `<Callout type='warning' title="Errands">\n\n${WORDS}\n\n</Callout>\n`;
  const page = await mountClipboardEditor(source);
  retitle(page, 'Shopping');
  page.setEditable(false);

  expect(await pasted(copy(page, 'Buy', 'Ben.'))).toBe(source.replace('Errands', 'Shopping'));
});

test('a new title of a folded section goes along, and the old one does not', async () => {
  const page = await mountClipboardEditor(
    '<details>\n<summary>Errands</summary>\n\nBuy bread.\n\n</details>',
  );
  retitle(page, 'Shopping');
  page.setEditable(false);

  const clipboard = htmlOf(copy(page, 'Buy', 'bread.'));

  expect(clipboard.getData('text/html')).not.toContain('Errands');
  expect(await pasted(clipboard)).toBe(
    '<details>\n<summary>Shopping</summary>\n\nBuy bread.\n\n</details>\n',
  );
});

test.each([
  ['on a page', ''],
  ['in a list', '  '],
])(
  'all words of one tab %s, copied in another browser, stay in that tab',
  async (_where, indent) => {
    const tabs = `<Tabs>\n\n<Tab label="First">\n\nAsk Ann.\n\n</Tab>\n\n<Tab label="Second">\n\n${WORDS}\n\n</Tab>\n\n</Tabs>`;
    const source = indent ? `- Shop\n\n${tabs.replace(/^(?=.)/gm, indent)}` : tabs;
    const page = await mountClipboardEditor(source, null, { readOnly: true });
    const clipboard = copy(page, 'Buy', 'Ben.');
    copy(page, 'Ask Ann.');

    expect(await pasted(clipboard)).toBe(
      `<Tabs>\n<Tab label="Second">\n\n${WORDS}\n\n</Tab>\n</Tabs>\n`,
    );
  },
);

test.each([
  [
    'stays one on a page',
    '',
    '',
    /^Before\.\n\n<Callout>\s+Buy bread\.\s+<\/Callout>\n\nAfter\.\n$/,
  ],
  [
    'brings its words into a table cell',
    '| a |\n| --- |\n| Eat |',
    'Eat',
    /Eat(?: |<br \/>)?Before\..*Buy bread\..*After\./,
  ],
])(
  'a callout with the lines around it, copied in another browser, %s',
  async (_what, target, at, expected) => {
    const page = await mountClipboardEditor(
      'Before.\n\n<Callout>\n\nBuy bread.\n\n</Callout>\n\nAfter.',
      null,
      { readOnly: true },
    );
    const clipboard = copy(page, 'Before.', 'After.');
    copy(page, 'Before.');
    const other = await mountClipboardEditor(target);
    if (at) other.commands.setTextSelection(textPosition(other, at) + at.length);
    other.view.focus();

    dispatchClipboardEvent(other, 'paste', clipboard);

    expect(markdown.serialize(other.getJSON())).toMatch(expected);
  },
);

test('a link and a code example with a folded section, copied out of another editor, stay as they are', async () => {
  const clipboard = new DataTransfer();
  clipboard.setData(
    'text/html',
    '<p data-pm-slice="1 1 []">See the <a href="https://example.com/guide">guide</a>.</p><pre><code>&lt;details&gt;\n\nMore.\n\n&lt;/details&gt;</code></pre>',
  );
  clipboard.setData('text/plain', 'See the guide.\n\n<details>\n\nMore.\n\n</details>');

  expect(await pasted(clipboard)).toBe(
    'See the [guide](https://example.com/guide).\n\n```\n<details>\n\nMore.\n\n</details>\n```\n',
  );
});

test('part of an address in a callout is pasted with its link', async () => {
  const address = 'https://tracker.example/issues/ABC-123';
  const page = await mountClipboardEditor(`> [!NOTE]\n> See ${address} today.\n\nDone.`);

  const clipboard = copy(page, 'ABC-123');
  page.commands.setTextSelection(textPosition(page, 'Done.') + 'Done'.length);
  dispatchClipboardEvent(page, 'paste', clipboard);

  expect(markdown.serialize(page.getJSON())).toContain(`Done[ABC-123](${address}).`);
});

test('words dragged out of a callout to a line of their own keep its tag as it was written', async () => {
  const page = await mountClipboardEditor(
    `Now.\n\nLater.\n\n<Callout type='warning'>\n\nBuy bread.\n\n</Callout>`,
  );
  page.commands.setTextSelection(textPosition(page, 'Now.') + 'Now.'.length);
  page.commands.splitBlock();
  const line = page.state.selection.from;
  const words = textPosition(page, 'Buy');
  page.commands.setTextSelection({ from: words, to: words + 'Buy bread.'.length });
  page.view.focus();
  const dataTransfer = new DataTransfer();
  for (const [type, at] of [
    ['dragstart', words + 1],
    ['drop', line],
  ] as const) {
    const { left, top, bottom } = page.view.coordsAtPos(at);
    const place = { clientX: left, clientY: (top + bottom) / 2, bubbles: true, cancelable: true };
    page.view.dom.dispatchEvent(new DragEvent(type, { ...place, dataTransfer }));
  }

  expect(markdown.serialize(page.getJSON())).toMatch(
    /^Now\.\n\n<Callout type='warning'>\s+Buy bread\.\s+<\/Callout>\n\nLater\./,
  );
});

test('words are copied out of a callout with a type that cannot be written', async () => {
  const source = `<GFMCallout type={42}>\n\n${WORDS}\n\n</GFMCallout>`;
  const page = await mountClipboardEditor(source, null, { readOnly: true });

  const clipboard = copy(page, 'fresh bread');

  expect(clipboard.getData('text/plain')).toBe('fresh bread');
  expect(clipboard.getData('text/html')).not.toContain('Ben');
});
