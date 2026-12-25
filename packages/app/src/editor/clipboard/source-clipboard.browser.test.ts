import { markdown } from '@codemirror/lang-markdown';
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
      markdown(),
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

test('a cut with nothing selected leaves the line, and the next words follow a paste', () => {
  const { view, ytext } = openMarkdown('one two', { anchor: 4 });

  send(view, 'cut', new DataTransfer());
  expect(ytext.toString()).toBe('one two');

  send(view, 'paste', clipboardWith({ 'text/html': '<p>rich <b>html</b></p>' }));
  view.dispatch(view.state.replaceSelection('|'));
  expect(ytext.toString()).toBe('one rich **html**\n|two');
});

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
])('pastes %s over the selection', (_what, data, pasted) => {
  const { view, ytext } = openMarkdown('[old]', { anchor: 1, head: 4 });

  send(view, 'paste', clipboardWith(data));

  expect(ytext.toString()).toBe(`[${pasted}]`);
  expect(view.state.doc.toString()).toBe(`[${pasted}]`);
  expect(view.state.selection.main.head).toBe(1 + pasted.length);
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
