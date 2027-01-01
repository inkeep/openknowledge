import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { Editor, Extensions } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { assert, expect, test } from 'vitest';
import { diffExtensions } from '@/lib/rendered-diff/diff-extensions';
import { textPosition } from '../editor-rig.test-helper';
import { headlessEditor } from '../headless-editor.test-helper';
import { JsxComponent } from './jsx-component';
import { SourceDirtyObserver } from './source-dirty-observer';
import { TabSelectionExtension } from './tab-selection';

const manager = new MarkdownManager({ extensions: coreExtensions });
const pageExtensions: Extensions = [
  ...coreExtensions.map((extension) =>
    extension.name === 'jsxComponent' ? JsxComponent : extension,
  ),
  SourceDirtyObserver,
  TabSelectionExtension,
];
const tabs = `<Tabs>
  <Tab label="Garden">
    Plant beans.
  </Tab>

  <Tab label="Kitchen">
    Bake bread.
  </Tab>

  <Tab label="Garage">
    Mend shelves.
  </Tab>
</Tabs>`;
const inside = (indent: string) => tabs.replaceAll(/^(?=.)/gm, indent);
const page = `Morning plans.\n\n${tabs}\n\nFinish chores.\n`;

function select(source: string, from: string, to: string, extensions = pageExtensions) {
  const editor = headlessEditor({ extensions, content: manager.parse(source) });
  const { tr, doc } = editor.state;
  editor.view.dispatch(
    tr.setSelection(
      TextSelection.create(doc, textPosition(editor, from), textPosition(editor, to)),
    ),
  );
  return editor;
}

test('deleting from a tab into the next paragraph keeps the other tabs intact', () => {
  const editor = select(page, ' bread.', 'chores.');
  editor.commands.deleteSelection();
  expect(manager.serialize(editor.getJSON())).toBe(
    page.replace('Bake bread.', 'Bake').replace('Finish chores.', 'chores.'),
  );
});

test('a heading chosen from the end of a line into a tab leaves the tab out of sight alone', () => {
  const editor = headlessEditor({ extensions: pageExtensions, content: manager.parse(page) });
  const from = textPosition(editor, 'Morning plans.') + 'Morning plans.'.length;
  const to = textPosition(editor, ' bread.');
  editor.commands.setTextSelection({ from, to });
  editor.commands.toggleHeading({ level: 2 });
  const saved = manager.serialize(editor.getJSON());
  expect(saved).toContain('## Bake bread.');
  expect(saved).not.toContain('## Plant beans.');
});

test('signs typed after deleting an inline component and words behind its tab are plain text', () => {
  const editor = select(page.replace('bread.', '<Badge>bread</Badge>.'), '<Badge>', 'chores.');
  editor.commands.deleteSelection();
  editor.view.dispatch(editor.state.tr.insertText('*cake*'));
  expect(manager.serialize(editor.getJSON())).toBe(
    page.replace('Bake bread.', 'Bake \\*cake\\*').replace('Finish chores.', 'chores.'),
  );
});

test('deleting from a tab of inner tabs into the text below keeps every other tab', () => {
  const nested = `<Tabs>
  <Tab label="Home">
${inside('    ')}
  </Tab>

  <Tab label="Office">
    Answer mail.
  </Tab>
</Tabs>

Finish chores.
`;
  const editor = select(nested, ' bread.', 'chores.');
  editor.commands.deleteSelection();
  expect(manager.serialize(editor.getJSON())).toBe(
    nested.replace('Bake bread.', 'Bake').replace('Finish chores.', 'chores.'),
  );
});

test('a backward selection into a paragraph above copies and replaces only the visible words', () => {
  const editor = select(page, 'bread.', ' plans.');
  const { selection, tr } = editor.state;
  const { content } = selection.content();
  expect.soft(content.textBetween(0, content.size, '|')).toBe(' plans.|Bake ');
  editor.view.dispatch(tr.insertText('!'));
  expect(manager.serialize(editor.getJSON())).toBe(
    page.replace('Morning plans.', 'Morning!').replace('Bake bread.', 'bread.'),
  );
});

test('typing after a cut continues at the cut in the open tab', () => {
  const editor = select(page, ' bread.', 'chores.');
  editor.view.dispatch(editor.state.tr.deleteSelection().insertText('!'));
  expect(manager.serialize(editor.getJSON())).toBe(
    page.replace('Bake bread.', 'Bake!').replace('Finish chores.', 'chores.'),
  );
});

const callout = `<Callout>\n  Note this.\n\n${inside('  ')}\n</Callout>`;
const innerTabs = `    <Tabs>
      <Tab label="Oven">
        Heat it.
      </Tab>
    </Tabs>`;
const press = (editor: Editor) => editor.commands.deleteSelection();
const cut = (editor: Editor) => editor.view.dispatch(editor.state.tr.deleteSelection());

test.each([
  {
    what: 'a whole line and the words above the tabs in a callout',
    below: callout,
    start: 0,
    to: 'bread.',
    remove: press,
    line: 'Later',
    left: callout.replace('  Note this.\n\n', '').replace('Bake ', ''),
  },
  {
    what: 'a whole line and the first whole line of a tab',
    below: tabs.replace('Bake bread.', 'Bake bread.\n\n    Eat it.'),
    start: 0,
    to: 'bread.',
    toEnd: 6,
    remove: press,
    line: 'Later',
    left: tabs.replace('Bake bread.', 'Eat it.'),
  },
  {
    what: 'from the end of a line down into a tab',
    below: tabs,
    start: 14,
    to: 'bread.',
    remove: cut,
    line: 'Morning plans.Later',
    left: tabs.replace('Bake ', ''),
  },
  {
    what: 'from the end of a line through all words of a tab',
    below: tabs,
    start: 14,
    to: 'bread.',
    toEnd: 6,
    remove: press,
    line: 'Morning plans.Later',
    left: tabs.replace('    Bake bread.', ''),
  },
  {
    what: 'from the end of a line through the only words that a tab holds above inner tabs',
    below: tabs.replace('Bake bread.', `Bake bread.\n\n${innerTabs}`),
    start: 14,
    to: 'bread.',
    toEnd: 6,
    remove: (editor: Editor) => {
      press(editor);
      const kitchen = editor.state.doc.child(1).child(1);
      expect(kitchen.child(0).eq(editor.schema.nodes.paragraph.create())).toBe(true);
    },
    line: 'Morning plans.Later',
    left: tabs.replace('    Bake bread.', innerTabs),
  },
  {
    what: 'from the end of a line to the end of a callout, all that a tab holds, with a component in it',
    below: tabs.replace('Bake bread.', '<Callout>\n      <Chart />\n    </Callout>'),
    start: 14,
    to: 'Mend',
    toEnd: -4,
    remove: press,
    line: 'Morning plans.Later',
    left: tabs.replace('    Bake bread.', ''),
  },
  {
    what: 'from the end of a line through all of the code beside the tabs',
    below: tabs.replace('  <Tab label="Kitchen">', '  ```sh\n  bake --bread\n  ```\n\n$&'),
    start: 14,
    to: 'bake --bread',
    toEnd: 12,
    remove: press,
    line: 'Morning plans.Later',
    left: tabs.replace('  <Tab label="Kitchen">', '  ```sh\n\n  ```\n\n$&'),
  },
])(
  'typing after deleting $what stays on that line',
  ({ below, start, to, toEnd = 0, remove, line, left }) => {
    const editor = select(`Morning plans.\n\n${below}\n`, 'Morning', to);
    const from = textPosition(editor, 'Morning') + start;
    editor.commands.setTextSelection({ from, to: textPosition(editor, to) + toEnd });
    remove(editor);
    expect(editor.state.selection.empty).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('Later'));
    expect(manager.serialize(editor.getJSON())).toBe(`${line}\n\n${left}\n`);
  },
);

test.each([
  {
    where: 'at the top of the page',
    above: '',
    source: `<Chart />\n\n${tabs}\n`,
    end: 'Mend ',
    left: `${tabs.replace('Mend ', 'Later')}\n`,
  },
  {
    where: 'above the tabs',
    above: '',
    source: `<Chart />\n\n${tabs.replace('Bake bread.', 'Bake bread.\n\n    <Chart />')}\n`,
    end: 'Bake bread.',
    left: `${tabs.replace('Bake bread.', 'Later\n\n    <Chart />')}\n`,
  },
  {
    where: 'below a line in a callout',
    above: 'Note this.',
    source: callout.replace('Note this.', 'Note this.\n\n  <Chart />'),
    end: 'Mend ',
    left: callout.replace('Mend ', 'Later'),
  },
  {
    where: 'in the open tab',
    above: 'Bake bread.',
    source: page.replace('Bake bread.', 'Bake bread.\n\n    <Chart />'),
    end: 'Finish chores.',
    left: page.replace('Bake bread.', 'Bake bread.Later').replace('\nFinish chores.\n', ''),
  },
])(
  'typing after deleting from a component $where to $end keeps the hidden tabs',
  ({ source, above, end, left }) => {
    const editor = headlessEditor({ extensions: pageExtensions, content: manager.parse(source) });
    const { tr, doc } = editor.state;
    const start = above ? textPosition(editor, above) + above.length + 1 : 0;
    editor.view.dispatch(
      tr.setSelection(TextSelection.create(doc, start, textPosition(editor, end) + end.length)),
    );
    editor.commands.deleteSelection();
    editor.view.dispatch(editor.state.tr.insertText('Later'));
    expect(manager.serialize(editor.getJSON()).trim()).toBe(left.trim());
  },
);

test.each([
  {
    side: 'begins',
    source: page.replace('plans.', 'plans.\n\n<Chart />'),
    ends: (editor: Editor) => [
      textPosition(editor, 'Morning') + 'Morning plans.'.length + 1,
      textPosition(editor, 'bread.'),
    ],
    left: `Morning plans.\n\n${tabs.replace('Bake ', '')}\n\nFinish all chores.\n`,
  },
  {
    side: 'begins above the tabs and ends below them',
    source: page.replace('plans.', 'plans.\n\n<Chart />'),
    ends: (editor: Editor) => [
      textPosition(editor, 'Morning') + 'Morning plans.'.length + 1,
      textPosition(editor, 'ish chores.'),
    ],
    left: 'Morning plans.\n\nish all chores.\n',
  },
  {
    side: 'ends',
    source: `${page}\n<Chart />\n`,
    ends: (editor: Editor) => [textPosition(editor, ' beans.'), editor.state.doc.content.size],
    left: `Morning plans.\n\n${tabs.replace(' beans.', '')}\n`,
  },
])(
  'a mark that $side at a component stays when something else on the page changes',
  ({ source, ends, left }) => {
    const editor = headlessEditor({ extensions: pageExtensions, content: manager.parse(source) });
    const [from, to] = ends(editor);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
    );
    editor.view.dispatch(editor.state.tr.insertText('all ', textPosition(editor, 'chores.')));
    editor.commands.deleteSelection();
    expect(manager.serialize(editor.getJSON())).toBe(left);
  },
);

test.each([
  { end: 'in its words', toEnd: 0 },
  { end: 'at a component in it', toEnd: 'bread.'.length + 1 },
])('a mark that ends $end takes no hidden tab once the tab moves down', ({ toEnd }) => {
  const editor = select(page.replace('bread.', 'bread.\n\n    <Chart />'), 'plans.', 'bread.');
  const { doc } = editor.state;
  const { from, to } = editor.state.selection;
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, from, to + toEnd)));
  const $words = doc.resolve(to);
  const [start, end] = [$words.before(-1), $words.after(-1)];
  const next = doc.resolve(end).nodeAfter;
  assert(next);
  const moved = [next, $words.node(-1)];
  editor.view.dispatch(editor.state.tr.replaceWith(start, end + next.nodeSize, moved));
  const { content } = editor.state.selection.content();
  expect(content.textBetween(0, content.size, '|')).not.toContain('Plant beans.');
});

test.each([
  { ends: 'in the tab before it', head: (_: number, group: number) => group + 4, left: 'Bake ' },
  {
    ends: 'between two tabs before it',
    head: (_: number, group: number) => group + 1,
    left: 'Bake ',
  },
  { ends: 'in the tab behind it', head: (end: number) => end, left: 'bread.' },
])(
  'a mark that the browser stretches from an open tab to a place $ends stays in that tab',
  ({ head, left }) => {
    const editor = headlessEditor({ extensions: pageExtensions, content: manager.parse(page) });
    const { doc } = editor.state;
    const $anchor = doc.resolve(textPosition(editor, 'bread.'));
    const $head = doc.resolve(head(textPosition(editor, 'shelves.'), $anchor.before(-2)));
    const [selection] = editor.state.plugins.flatMap(
      (plugin) =>
        plugin.props.createSelectionBetween?.call(plugin, editor.view, $anchor, $head) ?? [],
    );
    assert(selection);
    expect(doc.textBetween(selection.from, selection.to, '|')).toBe(left);
  },
);

test.each([
  {
    mark: 'from a component to the last words',
    from: 'Above.',
    added: 1,
    to: 'Last words',
    end: 10,
  },
  { mark: 'from a heading to a component', from: 'Plan', added: -4, to: 'Last words', end: 11 },
])(
  'on a page without tabs, deleting $mark leaves what it left before',
  ({ from, added, to, end }) => {
    const source = 'Above.\n\n<Chart />\n\n## Plan\n\nLast words\n\n<Chart />\n';
    const [now, before] = [pageExtensions, pageExtensions.slice(0, -1)].map((extensions) => {
      const editor = headlessEditor({ extensions, content: manager.parse(source) });
      const { tr, doc } = editor.state;
      const start = textPosition(editor, from) + from.length + added;
      editor.view.dispatch(
        tr.setSelection(TextSelection.create(doc, start, textPosition(editor, to) + end)),
      );
      editor.commands.deleteSelection();
      editor.view.dispatch(editor.state.tr.insertText('New'));
      return manager.serialize(editor.getJSON());
    });
    expect(now).toBe(before);
    expect(now).toContain('New');
  },
);

test.each([
  { holds: 'a component and a quote', content: '<Chart />\n\n    > Bake bread.\n    > Eat it.' },
  { holds: 'a component and a list', content: '<Chart />\n\n    - Bake bread.\n    - Eat it.' },
  { holds: 'nothing but a component', content: '<Chart />' },
])(
  'a tab that holds $holds takes the next words once all of it is deleted, from inside or from above',
  ({ content }) => {
    const above = 'Morning plans.\n\n<Chart />';
    const source = page.replace('Morning plans.', above).replace('Bake bread.', content);
    const openAt = (ends: (editor: Editor, kitchen: number, size: number) => [number, number]) => {
      const editor = headlessEditor({ extensions: pageExtensions, content: manager.parse(source) });
      const kitchen = editor.state.doc.resolve(textPosition(editor, 'Plant beans.')).after(2);
      const size = editor.state.doc.nodeAt(kitchen)?.nodeSize;
      assert(size);
      const [from, to] = ends(editor, kitchen, size);
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
      );
      editor.commands.deleteSelection();
      return editor;
    };
    const outOfIt = openAt((editor, kitchen) => [kitchen + 1, textPosition(editor, 'chores.')]);
    outOfIt.view.dispatch(outOfIt.state.tr.insertText('Later'));
    expect(manager.serialize(outOfIt.getJSON())).toBe(
      page
        .replace('Morning plans.', above)
        .replace('Bake bread.', 'Later')
        .replace('Finish chores.', 'chores.'),
    );

    const intoIt = openAt((editor, kitchen, size) => [
      textPosition(editor, ' plans.'),
      kitchen + size - 1,
    ]);
    const kitchen = intoIt.state.doc.resolve(textPosition(intoIt, 'Plant beans.')).after(2);
    intoIt.view.dispatch(intoIt.state.tr.insertText('Later', kitchen + 2));
    expect(manager.serialize(intoIt.getJSON())).toBe(
      page.replace('Morning plans.', 'Morning').replace('Bake bread.', 'Later'),
    );

    const fromAComponent = openAt((editor, kitchen, size) => [
      textPosition(editor, 'plans.') + 'plans.'.length + 1,
      kitchen + size - 1,
    ]);
    fromAComponent.view.dispatch(fromAComponent.state.tr.insertText('Later'));
    expect(manager.serialize(fromAComponent.getJSON())).toBe(page.replace('Bake bread.', 'Later'));
  },
);

test('deleting from above through a whole group of tabs inside a tab leaves nothing of the group', () => {
  const editor = headlessEditor({
    extensions: pageExtensions,
    content: manager.parse(
      `Morning plans.\n\n<Tabs>\n  <Tab label="Home">\n${inside('    ')}\n\n    <Chart />\n  </Tab>\n\n  <Tab label="Office">\n    Answer mail.\n  </Tab>\n</Tabs>\n`,
    ),
  });
  const { tr, doc } = editor.state;
  const $home = doc.resolve(textPosition(editor, 'Mend shelves.'));
  editor.view.dispatch(
    tr.setSelection(TextSelection.create(doc, textPosition(editor, ' plans.'), $home.end(2))),
  );
  editor.commands.deleteSelection();
  expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, '|')).toBe(
    'Morning||Answer mail.',
  );
  expect(manager.serialize(editor.getJSON())).not.toContain('Garage');
});

test('words dragged from a tab in a list item past the heading behind it make a valid page', () => {
  const editor = select(
    `- Pack tools\n\n${inside('  ')}\n\n  ## Water first\n- Sweep\n\nFinish chores.\n`,
    'bread.',
    ' chores.',
  );
  const { selection, tr } = editor.state;
  const left = editor.state.tr.deleteSelection().doc;
  expect(left.textBetween(0, left.content.size, '|')).toMatch(
    /^Pack tools\|+Plant beans\.\|+Bake \|+Mend shelves\.\|+ chores\.$/,
  );
  const { doc } = tr.replaceRange(0, 0, selection.content());
  doc.check();
  expect(doc.textBetween(0, doc.content.size, '|')).toMatch(
    /^bread\.\|+Water first\|Sweep\|Finish\|+Pack tools\|/,
  );
});

test('a comparison, which shows every tab, copies them all', () => {
  const { selection } = select(page, ' bread.', ' chores.', diffExtensions).state;
  const { content } = selection.content();
  expect(content.textBetween(0, content.size, '|')).toBe(' bread.|Mend shelves.|Finish');
});
