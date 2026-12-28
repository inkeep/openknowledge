import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { HTML_MAX_BYTES } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markdownSourceCollab } from '@/components/text-source-collab';
import { sourceModeSetup } from '../source-mode-setup';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub';
import { createSourceClipboardExtension } from './source-clipboard';

function openMarkdown(source: string, selection: { anchor: number; head?: number }) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, source);
  const view = new EditorView({
    doc: ytext.toString(),
    selection: EditorSelection.single(selection.anchor, selection.head ?? selection.anchor),
    extensions: [
      sourceModeSetup,
      markdown({ base: markdownLanguage }),
      markdownSourceCollab(ytext, new Y.UndoManager(ytext)),
      createSourceClipboardExtension(),
    ],
    parent: document.body.appendChild(document.createElement('div')),
  });
  onTestFinished(() => {
    view.destroy();
    ydoc.destroy();
  });
  view.focus();
  return { view, ytext };
}

function send(view: EditorView, kind: 'copy' | 'cut' | 'paste', clipboardData: DataTransfer): void {
  view.contentDOM.dispatchEvent(
    new ClipboardEvent(kind, { clipboardData, bubbles: true, cancelable: true }),
  );
}

function clipboardWith(data: Readonly<Record<string, string>>): DataTransfer {
  const clipboard = new DataTransfer();
  for (const [type, value] of Object.entries(data)) clipboard.setData(type, value);
  return clipboard;
}

const everything = (source: string) => ({ anchor: 0, head: source.length });

const NOTION_CALLOUT =
  '<p>&lt;aside&gt;<br>\n💡 Rest</p>\n<p>&lt;/aside&gt;</p>\n<!-- notionvc: 1 -->';

test.each([
  ['alone', ''],
  ['with empty HTML', '<span></span>'],
  ['with only blank lines in its HTML', '<div><br></div><div><br></div>'],
])('pasting a screenshot %s keeps the selected words in Markdown', (_what, html) => {
  const source = 'A flock of cranes';
  const { view, ytext } = openMarkdown(source, everything(source));
  const clipboard = new DataTransfer();
  if (html) clipboard.setData('text/html', html);
  clipboard.items.add(new File(['image'], 'marsh.png', { type: 'image/png' }));

  send(view, 'paste', clipboard);

  expect(ytext.toString()).toBe(source);
});

test.each([
  ['words', { 'text/plain': 'egrets' }, 'egrets'],
  ['words with empty HTML', { 'text/plain': 'egrets', 'text/html': '<span></span>' }, 'egrets'],
  ['an address', { 'text/uri-list': 'https://example.com/marsh' }, 'https://example.com/marsh'],
])('pasting %s beside a picture replaces the selected words in Markdown', (_what, data, pasted) => {
  const source = 'A flock of cranes';
  const { view, ytext } = openMarkdown(source, everything(source));
  const clipboard = clipboardWith(data);
  clipboard.items.add(new File(['image'], 'marsh.png', { type: 'image/png' }));

  send(view, 'paste', clipboard);

  expect(ytext.toString()).toBe(pasted);
});

test('a cut with nothing selected leaves the line, and the next words follow a paste', () => {
  const { view, ytext } = openMarkdown('one two', { anchor: 4 });

  send(view, 'cut', new DataTransfer());
  expect(ytext.toString()).toBe('one two');

  send(view, 'paste', clipboardWith({ 'text/html': '<p>rich <b>html</b></p>' }));
  view.dispatch(view.state.replaceSelection('|'));
  expect(ytext.toString()).toBe('one rich **html**\n|two');
});

const mathOf = (tex: string, display = '') =>
  `<math${display}><semantics><mi>x</mi><annotation encoding="application/x-tex">${tex}</annotation></semantics></math>`;
const ofTex = (tex: string) => mathOf(tex, ' display="block"');
const END_OF_LINE = '<br class="Apple-interchange-newline">';

test.each([
  [
    'a formula on a line of its own',
    '<math display="block"><mi>x</mi></math>',
    'Spot\n\n$$\nx\n$$\n\n finish',
  ],
  [
    'a formula that has two dollars in it',
    ofTex('\\text{$a$$b$}'),
    'Spot\n\n$$$\n\\text{$a$$b$}\n$$$\n\n finish',
  ],
  ['a heading with text', '<h2>Title</h2><p>text</p>', 'Spot\n\n## Title\n\ntext\n finish'],
  [
    'text with a list',
    '<p>text</p><ul><li>a</li><li>b</li></ul>',
    'Spottext\n\n- a\n- b\n\n finish',
  ],
  ['two paragraphs', '<p>one</p><p>two</p>', 'Spotone\n\ntwo\n finish'],
  [
    'two paragraphs, the first one beginning with a formula',
    `<p>${mathOf('a*b')} holds</p><p>two</p>`,
    'Spot$$a*b$$ holds\n\ntwo\n finish',
  ],
  ['one item of a list', '<ul><li>item</li></ul>', 'Spotitem\n finish'],
  ['a heading with a number', '<h2>1. Title</h2>', 'Spot1. Title\n finish'],
  ['a quote of one line', '<blockquote><p>so</p></blockquote>', 'Spot\n\n> so\n\n finish'],
])('%s pasted in the middle of a line stands as it reads', (_what, html, markdown) => {
  const { view, ytext } = openMarkdown('Spot finish', { anchor: 4 });

  send(view, 'paste', clipboardWith({ 'text/html': html }));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['one sentence', `<p>${mathOf('a*b')} holds</p>`, '$$y$$ $$a*b$$ holds\n'],
  ['two paragraphs', `<p>${mathOf('a*b')} holds</p><p>two</p>`, '$$y$$ $$a*b$$ holds\n\ntwo\n'],
])(
  '%s that begins with a formula keeps its distance from the formula before it',
  (_what, html, markdown) => {
    const { view, ytext } = openMarkdown('$$y$$', { anchor: 5 });

    send(view, 'paste', clipboardWith({ 'text/html': html }));

    expect(ytext.toString()).toBe(markdown);
  },
);

test.each([
  ['an empty line', '', '## Title\n'],
  ['an empty bullet', '- ', '- ## Title\n'],
])('a heading pasted at %s stays a heading', (_where, line, markdown) => {
  const { view, ytext } = openMarkdown(line, { anchor: line.length });

  send(view, 'paste', clipboardWith({ 'text/html': '<h2>Title</h2>' }));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['an item', '<ul><li>item</li></ul>', '- item\n\nfinish'],
  ['a quote', '<blockquote><p>so</p></blockquote>', '> so\n\nfinish'],
  ['an underlined word', '<u>so</u>', '<u>so</u>\nfinish'],
  ['a formula with signs of Markdown', mathOf('a*b'), '$$a*b$$\nfinish'],
])('%s pasted in front of words does not take them in', (_what, html, markdown) => {
  const { view, ytext } = openMarkdown('finish', { anchor: 0 });

  send(view, 'paste', clipboardWith({ 'text/html': html }));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['bullet', '- ', '- $$\n  x\n  $$\n'],
  ['bullet, two dollars in it,', '- ', '- $$$\n  \\text{$a$$b$}\n  $$$\n', ofTex('\\text{$a$$b$}')],
  ['bullet inside another', '- a\n  - ', '- a\n  - $$\n    x\n    $$\n'],
  ['number', '1. ', '1. $$\n   x\n   $$\n'],
  ['quote', '> ', '> $$\n> x\n> $$\n'],
  ['task', '- [ ] ', '- [ ] \n\n$$\nx\n$$\n'],
  ['heading', '## ', '## \n\n$$\nx\n$$\n'],
])(
  'a formula pasted at an empty %s ends before the next words',
  (_where, line, pasted, html = ofTex('x')) => {
    const { view, ytext } = openMarkdown(`${line}\n\nNext`, { anchor: line.length });

    send(view, 'paste', clipboardWith({ 'text/html': html }));

    expect(ytext.toString()).toBe(`${pasted}\n\nNext`);
  },
);

test.each([
  ['a formula', ofTex('x'), '$x$'],
  ['a formula with bars', ofTex('|x|'), '$\\|x\\|$'],
  ['a formula selected with the end of its line', `${ofTex('x')}${END_OF_LINE}`, '$x$'],
  ['a line that has a bar in it, with its end', `<p>a | b</p>${END_OF_LINE}`, 'a \\| b'],
  ['a line with a blank line behind it', `<p>a | b</p><p>&nbsp;</p>${END_OF_LINE}`, 'a \\| b'],
  ['a formula with a line separator', ofTex('x\u2028y'), '$x\u2028y$'],
  ['formatted words', '<p>rich <b>html</b></p>', 'rich **html**'],
])('%s pasted into a row of a table stays in its cell', (_what, html, pasted) => {
  const [before, after] = ['| a | b |\n| - | - |\n| draft', ' | kept |\n| c | d |\n'];
  const { view, ytext } = openMarkdown(before + after, { anchor: before.length });

  send(view, 'paste', clipboardWith({ 'text/html': html }));

  expect(ytext.toString()).toBe(before + pasted + after);
});

const ALIGNED = '| a | b |\n| - | - |\n';

test.each([
  ['in the header', '| a‸ | b |\n| - | - |\n| c | d |', '| a$x$ | b |\n| - | - |\n| c | d |'],
  [
    'at the start of a row without outer bars',
    'a | b\n--- | ---\n‸c | d',
    'a | b\n--- | ---\n$x$c | d',
  ],
  [
    'at the end of a row without outer bars',
    'a | b\n--- | ---\nc | d‸',
    'a | b\n--- | ---\nc | d$x$',
  ],
  ['in the next cell of a row being written', `${ALIGNED}| c | ‸`, `${ALIGNED}| c | $x$`],
  [
    'in a table in a quote',
    '> | a | b |\n> | - | - |\n> | c | d‸ |',
    '> | a | b |\n> | - | - |\n> | c | d$x$ |',
  ],
  ['in front of a number', `${ALIGNED}| c | ‸5 |`, `${ALIGNED}| c | $x$ 5 |`],
  [
    'in a row that has escaped bars',
    `${ALIGNED}| $\\|y\\|$ | ‸ |`,
    `${ALIGNED}| $\\|y\\|$ | $x$ |`,
  ],
  ['behind a backslash', `${ALIGNED}| c | C:\\‸ |`, `${ALIGNED}| c | C:\\ $x$ |`],
  ['between two formulas', `${ALIGNED}| c | $y$‸$z$ |`, `${ALIGNED}| c | $y$ $x$ $z$ |`],
])('a formula pasted %s of a table stays in its cell', (_where, page, markdown) => {
  const { view, ytext } = openMarkdown(page.replace('‸', ''), { anchor: page.indexOf('‸') });

  send(view, 'paste', clipboardWith({ 'text/html': ofTex('x') }));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['behind the last bar of a row', `${ALIGNED}| c | d |‸‸`, `${ALIGNED}| c | d |\n\n$$\nx\n$$\n`],
  [
    'in front of the first bar of a row',
    '‸‸| a | b |\n| - | - |',
    '$$\nx\n$$\n\n| a | b |\n| - | - |',
  ],
  [
    'over a cell and the words below the table',
    `${ALIGNED}| c | d‸ |\n\nWords‸ below`,
    `${ALIGNED}| c | d\n\n$$\nx\n$$\n\n below`,
  ],
])('a formula pasted %s gets lines of its own', (_where, page, markdown) => {
  const [before = '', selected = '', after = ''] = page.split('‸');
  const { view, ytext } = openMarkdown(before + selected + after, {
    anchor: before.length,
    head: before.length + selected.length,
  });

  send(view, 'paste', clipboardWith({ 'text/html': ofTex('x') }));

  expect(ytext.toString()).toBe(markdown);
});

test('a price pasted over another one stays right behind its backslash', () => {
  const { view, ytext } = openMarkdown('Price: \\$10', { anchor: 8, head: 11 });

  send(view, 'paste', clipboardWith({ 'text/html': '<p>$5</p>' }));

  expect(ytext.toString()).toBe('Price: \\$5\n');
});

test.each([
  ['a paragraph', '<p>so</p>', '\n\nso'],
  ['an empty line and a paragraph', '<br><p>so</p>', '\n\n\n\nso'],
])(
  'a formula with %s behind it keeps its own lines when it is pasted into a cell',
  (_what, behind, pasted) => {
    const before = `${ALIGNED}| c | draft`;
    const { view, ytext } = openMarkdown(`${before} |`, { anchor: before.length });

    send(view, 'paste', clipboardWith({ 'text/html': `${ofTex('|x|')}${behind}` }));

    expect(ytext.toString()).toBe(`${before}\n\n$$\n|x|\n$$${pasted}\n |`);
  },
);

const FENCE = '```\nhost\n```\n';

test.each([
  ['a callout from Notion', '<aside>\n💡 Rest\n\n</aside>', { 'text/html': NOTION_CALLOUT }],
  ['formatted words', 'rich html', { 'text/html': '<p>rich <b>html</b></p>' }],
  ['an address over selected words', 'https://example.com', {}],
  [
    'text cut in the visual editor, without its comment',
    'Ask Kim',
    { [OK_INTERNAL_CLIPBOARD_MIME]: 'Ask Kim %%note%%' },
  ],
])('%s goes into a code block as the text it is', (_name, plain, others) => {
  for (const [source, anchor] of [
    [FENCE, 4],
    ['Before.\n\n    host\n', 13],
  ] as const) {
    const { view, ytext } = openMarkdown(source, { anchor, head: anchor + 'host'.length });

    send(view, 'paste', clipboardWith({ 'text/plain': plain, ...others }));

    expect(ytext.toString()).toBe(source.replace('host', plain));
  }
});

test.each(['copy', 'cut'] as const)(
  'a %s of Markdown carries its characters, and as HTML shows them as code',
  async (kind) => {
    const source = '# Head\n\n<b>raw</b> & `code`';
    const { view, ytext } = openMarkdown(`${source}\n\nrest`, everything(source));
    const clipboard = new DataTransfer();

    send(view, kind, clipboard);

    expect(clipboard.getData('text/plain')).toBe(source);
    const copied = new DOMParser().parseFromString(clipboard.getData('text/html'), 'text/html');
    expect(copied.body.children).toHaveLength(1);
    expect(copied.querySelector('pre > code')?.textContent).toBe(source);
    expect(copied.querySelector('h1, b')).toBeNull();
    expect(ytext.toString()).toBe(kind === 'cut' ? '\n\nrest' : `${source}\n\nrest`);
  },
);

const TYPESCRIPT = 'const x = 1;';

const CUT_IN_THE_VISUAL_EDITOR = {
  [OK_INTERNAL_CLIPBOARD_MIME]: 'Ask <@usr_1> %%note%%\n',
  'text/plain': 'Ask Ada\n',
  'text/html': '<p data-pm-slice="1 1 []">Ask Ada</p>',
};

const SLACK_MESSAGE = { 'text/markdown': '- Soil\n  - Compost', 'text/plain': 'Soil\nCompost' };

test.each([
  [
    'Markdown copied from this editor',
    {
      'text/plain': '# a\n[b](c)',
      'text/html': '<pre class="mdx-component"><code># a</code></pre>',
    },
    '# a\n[b](c)',
  ],
  [
    'text copied from this editor that has no Markdown in it',
    { 'text/plain': 'plain', 'text/html': '<pre class="mdx-component"><code>plain</code></pre>' },
    'plain',
  ],
  [
    'the same text after a browser wrote its HTML anew',
    {
      'text/plain': 'plain',
      'text/html':
        '<meta charset="utf-8"><pre style="caret-color: rgb(0, 0, 0);" class="mdx-component"><code>plain</code></pre>',
    },
    'plain',
  ],
  [
    'Markdown with a formatted copy beside it',
    { 'text/plain': '# a\n\n- b', 'text/html': '<h1>formatted</h1>' },
    '# a\n\n- b',
  ],
  [
    'a web page whose text looks like Markdown, turned into Markdown',
    {
      'text/plain': 'See the guide.\n\n1. Water early\nBefore the sun is high.',
      'text/html':
        '<p>See the <a href="https://example.com/guide">guide</a>.</p><h2>1. Water early</h2><p>Before the sun is high.</p>',
    },
    'See the [guide](https://example.com/guide).\n\n## 1. Water early\n\nBefore the sun is high.\n',
  ],
  [
    'Markdown from Notion, although its HTML has a link the text lacks',
    {
      'text/plain': '- [ ]  Buy beans\n- Read Seed list',
      'text/html':
        '<ul>\n<li>\n<p>[ ]  Buy beans</p>\n</li>\n<li>\n<p>Read <a href="https://app.notion.com/p/1">Seed list</a></p>\n</li>\n</ul>\n<!-- notionvc: 1 -->',
    },
    '- [ ]  Buy beans\n- Read Seed list',
  ],
  [
    'a callout from Notion as one, from its Markdown',
    {
      'text/plain': '- one\n\n<aside>\n💡 Rest\n\n</aside>',
      'text/html': NOTION_CALLOUT,
    },
    '- one\n\n> [!note]\n> Rest',
  ],
  [
    'a callout from Notion as one, from its HTML',
    { 'text/plain': '<aside>\n💡 Rest\n\n</aside>', 'text/html': NOTION_CALLOUT },
    '> [!note]\n> Rest\n',
  ],
  [
    'the tag of a callout from another app as it is',
    {
      'text/plain': '# Plan\n\n<aside>\n💡 Rest\n\n</aside>',
      'text/html': '<h1>Plan</h1><p>&lt;aside&gt;<br>💡 Rest</p><p>&lt;/aside&gt;</p>',
    },
    '# Plan\n\n<aside>\n💡 Rest\n\n</aside>',
  ],
  [
    'a long list from Notion of nothing but to-dos',
    {
      'text/plain': '- [ ]  Water\n'.repeat(20),
      'text/html': `<ul>\n${'<li>\n<p>[ ]  Water</p>\n</li>\n'.repeat(20)}</ul>\n<!-- notionvc: 1 -->`,
    },
    '- [ ]  Water\n'.repeat(20),
  ],
  [
    'Markdown whose HTML only wraps it',
    {
      'text/plain': '# Garden\n\n- **Order** seeds',
      'text/html': '<pre><code># Garden\n\n- **Order** seeds</code></pre>',
    },
    '# Garden\n\n- **Order** seeds',
  ],
  [
    'code from VS Code',
    {
      'vscode-editor-data': '{"mode":"typescript"}',
      'text/plain': TYPESCRIPT,
      'text/html': `<div><span style="color:#fff">${TYPESCRIPT}</span></div>`,
    },
    TYPESCRIPT,
  ],
  [
    'text cut in the visual editor, with its comment and its mention',
    CUT_IN_THE_VISUAL_EDITOR,
    'Ask <@usr_1> %%note%%\n',
  ],
  [
    'a code block with Windows line endings',
    { 'text/html': '<pre><code>one&#13;&#10;two&#13;&#10;three</code></pre>' },
    '```\none\ntwo\nthree\n```\n',
  ],
  [
    'words copied from the visual editor',
    {
      'text/plain': 'plain words',
      'text/html': '<p data-pm-slice="0 0 []">plain <b>words</b></p>',
    },
    'plain words',
  ],
  [
    'web content, turned into Markdown',
    { 'text/plain': 'rich html', 'text/html': '<p>rich <b>html</b></p>' },
    'rich **html**\n',
  ],
  [
    'web content rather than the Markdown beside it',
    {
      'text/markdown': '# From Markdown',
      'text/plain': 'rich html',
      'text/html': '<p>rich <b>html</b></p>',
    },
    'rich **html**\n',
  ],
  [
    'a part of a web page copied on Windows, without the marks around it',
    {
      'text/plain': 'Water the beds',
      'text/html':
        '<html>\r\n<body>\r\n<!--StartFragment--><h2>Water the beds</h2><!--EndFragment-->\r\n</body>\r\n</html>',
    },
    '## Water the beds\n',
  ],
  [
    'text that Chrome also copies from a PDF under the name of HTML',
    {
      'text/plain': 'if a <b then\n rest.',
      'text/html':
        '<html><body>\r\n<!--StartFragment-->if a <b then\n rest.<!--EndFragment-->\r\n</body></html>',
    },
    'if a <b then\n rest.',
  ],
  [
    'code from a web page, as a code block',
    { 'text/plain': 'x', 'text/html': '<pre><code>x</code></pre>' },
    '```\nx\n```\n',
  ],
  [
    'a lone block from ChatGPT, as code in its language',
    {
      'text/plain': 'bash\n# Install dependencies\nnpm ci',
      'text/html':
        '<div><span>bash</span></div><pre><code data-code-language="bash"># Install dependencies\nnpm ci</code></pre>',
    },
    '```bash\n# Install dependencies\nnpm ci\n```\n',
  ],
])('pastes %s over the selection', (_what, data, pasted) => {
  const { view, ytext } = openMarkdown('[\nold\n]', { anchor: 2, head: 5 });

  send(view, 'paste', clipboardWith(data));

  expect(ytext.toString()).toBe(`[\n${pasted}\n]`);
  expect(view.state.doc.toString()).toBe(`[\n${pasted}\n]`);
  expect(view.state.selection.main.head).toBe(2 + pasted.length);
});

test.each([
  ['text cut in the visual editor', CUT_IN_THE_VISUAL_EDITOR, 'Ask <@usr_1> %%note%%\n'],
  ['formatted text', { 'text/html': '<p>Ask <b>Ada</b></p>' }, 'Ask **Ada**\n'],
  ['the Markdown of a copied Slack message', SLACK_MESSAGE, '- Soil\n  - Compost'],
])('pastes %s at every cursor, which then stands behind it', (_what, data, pasted) => {
  const { view, ytext } = openMarkdown('A: B: ', { anchor: 0 });
  const cursors = [EditorSelection.cursor(3), EditorSelection.cursor(6)];
  view.dispatch({ selection: EditorSelection.create(cursors) });

  send(view, 'paste', clipboardWith(data));

  expect(ytext.toString()).toBe(`A: ${pasted}B: ${pasted}`);
  expect(view.state.selection.ranges.map(({ head }) => head)).toEqual([
    `A: ${pasted}`.length,
    `A: ${pasted}B: ${pasted}`.length,
  ]);
});

test.each<[string, Readonly<Record<string, string>>, string, string]>([
  [
    'text that cannot be read as Markdown leaves the page its formatting',
    {
      'text/plain': '1. Close the tabs\n\nEnd with </Tabs>.',
      'text/html': '<h2>1. Close the tabs</h2><p>End with <code>&lt;/Tabs&gt;</code>.</p>',
    },
    '## 1. Close the tabs\n\nEnd with `</Tabs>`.\n',
    'mdManagerParse',
  ],
  [
    'HTML that cannot be converted leaves the text',
    {
      'text/plain': '# Garden\n\n- Order seeds',
      'text/html': '<h1>Garden</h1><h2>Beds</h2>'.padEnd(HTML_MAX_BYTES + 1),
    },
    '# Garden\n\n- Order seeds',
    'htmlToMdast',
  ],
])('%s, and the failure is reported once', (_what, data, pasted, stage) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const { view, ytext } = openMarkdown('', { anchor: 0 });

  send(view, 'paste', clipboardWith(data));

  expect(ytext.toString()).toBe(pasted);
  const failures = warn.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .filter(({ event }) => event === 'clipboard-html-conversion-failed');
  expect(failures).toMatchObject([{ view: 'source', stage }]);
});

test('a paste with Shift held keeps the text and ignores the Markdown and the formatted copy', async () => {
  const { view, ytext } = openMarkdown('', { anchor: 0 });
  await userEvent.keyboard('{Shift>}');

  send(
    view,
    'paste',
    clipboardWith({
      [OK_INTERNAL_CLIPBOARD_MIME]: '%%note%%rich',
      'text/plain': 'rich',
      'text/html': '<p><b>rich</b></p>',
    }),
  );
  await userEvent.keyboard('{/Shift}');

  expect(ytext.toString()).toBe('rich');
});

test.each([
  {
    where: 'at a caret after a Windows line ending',
    source: 'a\r\nb',
    anchor: 2,
    before: 'a\r\n',
    after: 'b',
  },
  {
    where: 'over a selection between a carriage return and a line feed',
    source: 'p\r\na\rQ\nb\r\n',
    anchor: 4,
    head: 5,
    before: 'p\r\na\r',
    after: '\nb\r\n',
  },
])(
  'a formatted paste $where keeps the line endings around it',
  ({ source, anchor, head, before, after }) => {
    const { view, ytext } = openMarkdown(source, { anchor, head });

    send(view, 'paste', clipboardWith({ 'text/html': '<p>red</p><p>blue</p>' }));

    const page = `${before}red\n\nblue\n${after}`;
    expect(ytext.toString()).toBe(page);
    expect(view.state.doc.toString()).toBe(page.replace(/\r\n?/g, '\n'));
  },
);
