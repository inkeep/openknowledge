import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { HTML_MAX_BYTES } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import type { Editor } from '@tiptap/core';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { headlessEditor } from '../headless-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub';
import { createHandlePaste } from './handle-paste';
import { resetPasteFailureThrottle } from './paste-failure-toast';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const handlePaste = createHandlePaste({ mdManager });

type Clipboard = Readonly<Record<string, string>>;

function editorWith(markdown: string): Editor {
  const editor = headlessEditor({
    content: mdManager.parse(markdown),
    extensions: sharedExtensions,
  });
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  return editor;
}

function selectText(editor: Editor, text: string): void {
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    if (from < 0 && node.isText && node.text?.includes(text)) from = pos + node.text.indexOf(text);
  });
  if (from < 0) throw new Error(`"${text}" is not in the document`);
  editor.commands.setTextSelection({ from, to: from + text.length });
}

function paste(editor: Editor, clipboard: Clipboard, { shiftKey = false } = {}): boolean {
  return handlePaste(editor.view, {
    shiftKey,
    clipboardData: {
      types: Object.keys(clipboard),
      getData: (type: string) => clipboard[type] ?? '',
    },
  } as unknown as ClipboardEvent);
}

const blocksOf = (editor: Editor) => editor.state.doc.content.toJSON();
const readAsMarkdown = (markdown: string) => mdManager.parse(markdown).content;
const asTyped = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];

const fromProseMirror = (html: string) => `<div data-pm-slice="0 0 paragraph">${html}</div>`;

describe('a paste into an empty paragraph', () => {
  test.each<[string, Clipboard, string]>([
    [
      'code from VS Code becomes a code block in its language',
      { 'vscode-editor-data': '{"mode":"typescript"}', 'text/plain': 'const x = 1;' },
      '```typescript\nconst x = 1;\n```',
    ],
    [
      'unreadable VS Code details fall back to the text',
      { 'vscode-editor-data': '{not json', 'text/plain': '**still** here' },
      '**still** here',
    ],
    [
      'the Markdown flavor wins over the text beside it',
      { 'text/x-gfm': '# Heading', 'text/plain': 'Heading' },
      '# Heading',
    ],
    [
      'text that reads as Markdown wins over the HTML beside it',
      { 'text/plain': '# H\n\n- a\n- b', 'text/html': '<h1>From HTML</h1>' },
      '# H\n\n- a\n- b',
    ],
    [
      'text that reads as Markdown is parsed on its own',
      { 'text/plain': '# H\n\n- a\n- b' },
      '# H\n\n- a\n- b',
    ],
    [
      'web content is converted from its HTML',
      { 'text/plain': 'rich html', 'text/html': '<p>rich <b>html</b></p>' },
      'rich **html**',
    ],
    [
      'an image copied from OpenKnowledge stays an image',
      {
        'text/plain': '<img src="x.png" />',
        'text/html': fromProseMirror('<img src="x.png" />'),
      },
      '<img src="x.png" />',
    ],
    [
      'a callout copied from OpenKnowledge stays a callout',
      {
        'text/plain': '<Callout type="note">body</Callout>',
        'text/html': fromProseMirror('<pre><code>&lt;Callout&gt;</code></pre>'),
      },
      '<Callout type="note">body</Callout>',
    ],
    [
      'Markdown from another ProseMirror editor is parsed, not left to ProseMirror',
      {
        'text/plain': '# H\n\n- a\n- b\n',
        'text/html': fromProseMirror(
          '<h1>H</h1><ul><li><b>a</b></li><li><a href="https://example.com/b">b</a></li></ul>',
        ),
      },
      '# H\n\n- a\n- b',
    ],
    [
      'a lone address becomes a bare link, without its trailing line break',
      { 'text/plain': 'https://inkeep.com\n' },
      'https://inkeep.com',
    ],
    [
      'a lone address wins over the titled link beside it',
      {
        'text/plain': 'https://inkeep.com',
        'text/html': '<a href="https://inkeep.com">Inkeep</a>',
      },
      'https://inkeep.com',
    ],
    [
      'a copied comment comes back when the HTML is a ProseMirror slice',
      {
        [OK_INTERNAL_CLIPBOARD_MIME]: 'Before %%hidden note%% after.',
        'text/plain': 'Before  after.',
        'text/html': fromProseMirror('<p>Before  after.</p>'),
      },
      'Before %%hidden note%% after.',
    ],
    [
      'a copied comment comes back when the text reads as Markdown',
      {
        [OK_INTERNAL_CLIPBOARD_MIME]: '# Title\n\nWith %%hidden note%% inside.',
        'text/plain': '# Title\n\nWith  inside.',
        'text/html': '<h1>Title</h1><p>With  inside.</p>',
      },
      '# Title\n\nWith %%hidden note%% inside.',
    ],
    [
      'a copied comment comes back when the HTML is generic',
      {
        [OK_INTERNAL_CLIPBOARD_MIME]: 'Before <!-- hidden note --> after.',
        'text/plain': 'Before  after.',
        'text/html': '<p>Before  after.</p>',
      },
      'Before <!-- hidden note --> after.',
    ],
  ])('%s', (_name, clipboard, markdown) => {
    const editor = editorWith('');

    expect(paste(editor, clipboard)).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(markdown));
  });

  test.each<[string, Clipboard, { shiftKey: boolean }, string]>([
    [
      'prose with no Markdown signal keeps its characters',
      { 'text/plain': 'keep [[this]] as typed' },
      { shiftKey: false },
      'keep [[this]] as typed',
    ],
    [
      'a bare domain is not linked',
      { 'text/plain': 'example.com' },
      { shiftKey: false },
      'example.com',
    ],
    [
      'an address inside prose is not linked',
      { 'text/plain': 'see https://inkeep.com for the docs' },
      { shiftKey: false },
      'see https://inkeep.com for the docs',
    ],
    [
      'Cmd+Shift+V keeps Markdown syntax as text',
      { 'text/plain': '# H', 'text/html': '<h1>H</h1>' },
      { shiftKey: true },
      '# H',
    ],
    [
      'Cmd+Shift+V does not link a lone address',
      { 'text/plain': 'https://inkeep.com' },
      { shiftKey: true },
      'https://inkeep.com',
    ],
    [
      'Markdown nested too deeply to parse still lands as its text',
      { 'text/x-gfm': `${'> '.repeat(5000)}deep`, 'text/plain': 'deep quote' },
      { shiftKey: false },
      'deep quote',
    ],
    [
      'HTML too large to convert still lands as its text',
      { 'text/html': '<b>big</b>'.padEnd(HTML_MAX_BYTES + 1), 'text/plain': 'big page' },
      { shiftKey: false },
      'big page',
    ],
  ])('%s', (_name, clipboard, held, text) => {
    const editor = editorWith('');

    expect(paste(editor, clipboard, held)).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped(text));
  });

  test.each<[string, Clipboard]>([
    ['an empty clipboard', {}],
    [
      'prose from another ProseMirror editor',
      { 'text/plain': 'plain prose', 'text/html': fromProseMirror('<p>plain prose</p>') },
    ],
  ])('%s is left to ProseMirror', (_name, clipboard) => {
    const editor = editorWith('');
    const before = editor.state.doc;

    expect(paste(editor, clipboard)).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
  });
});

const codeFromVsCode = (lines: readonly string[]) =>
  `<meta charset='utf-8'><div style="color: #cccccc;background-color: #1f1f1f;font-family: Menlo, Monaco, 'Courier New', monospace;font-weight: normal;font-size: 12px;line-height: 18px;white-space: pre;">${lines
    .map((line) => (line ? `<div><span style="color: #cccccc;">${line}</span></div>` : '<br>'))
    .join('')}</div>`;

describe('text that reads as Markdown beside HTML', () => {
  test.each<[string, Clipboard, string]>([
    [
      'a page whose code has comments',
      {
        'text/plain': 'Water the beds:\n\n# every morning\n# and evening\nwater --all',
        'text/html':
          '<p>Water the beds:</p><pre><code># every morning\n# and evening\nwater --all</code></pre>',
      },
      'Water the beds:\n\n```\n# every morning\n# and evening\nwater --all\n```',
    ],
    [
      'a page with a numbered heading',
      {
        'text/plain': 'Two tips.\n\n1. Water early\nBefore the sun is high.',
        'text/html': '<p>Two tips.</p><h2>1. Water early</h2><p>Before the sun is high.</p>',
      },
      'Two tips.\n\n## 1. Water early\n\nBefore the sun is high.',
    ],
    [
      'a page with a table and links',
      {
        'text/plain': 'See the guide.\n\nName\tStatus\n\n# garden\tDraft',
        'text/html':
          '<p>See the <a href="https://example.com/guide">guide</a>.</p><table><tr><th>Name</th><th>Status</th></tr><tr><td># garden</td><td>Draft</td></tr></table>',
      },
      'See the [guide](https://example.com/guide).\n\n| Name     | Status |\n| -------- | ------ |\n| # garden | Draft  |',
    ],
    [
      'a list from another app with bold text and a link in it',
      {
        'text/plain': '1. Order seeds\n2. Call Ada about the plan',
        'text/html':
          '<ol><li><b>Order</b> seeds</li><li>Call Ada about the <a href="https://example.com/plan">plan</a></li></ol>',
      },
      '1. **Order** seeds\n2. Call Ada about the [plan](https://example.com/plan)',
    ],
    [
      'a nested list from another app whose text letters the inner items',
      {
        'text/plain': '1. Order\n    a. seeds\n    b. soil\n2. Plant',
        'text/html': '<ol><li>Order<ol><li>seeds</li><li>soil</li></ol></li><li>Plant</li></ol>',
      },
      '1. Order\n   1. seeds\n   2. soil\n2. Plant',
    ],
    [
      'a nested list from another app whose text indents too little for Markdown',
      {
        'text/plain': '9. Order\n10. Plant\n   * seeds',
        'text/html': '<ol start="9"><li>Order</li><li>Plant</li><ul><li>seeds</li></ul></ol>',
      },
      '9. Order\n10. Plant\n    - seeds',
    ],
    [
      'a list with a picture under it',
      {
        'text/plain': '1. Order seeds\n2. Plant\n\nThe beds',
        'text/html':
          '<ol><li>Order seeds</li><li>Plant</li></ol><p>The beds <img src="https://example.com/beds.png" alt="Two beds"></p>',
      },
      '1. Order seeds\n2. Plant\n\nThe beds ![Two beds](https://example.com/beds.png)',
    ],
    [
      'a quote with its author under it',
      {
        'text/plain': 'Ada wrote:\n\nWater early.\n\n- Ada',
        'text/html': '<p>Ada wrote:</p><blockquote><p>Water early.</p></blockquote><p>- Ada</p>',
      },
      'Ada wrote:\n\n> Water early.\n\n\\- Ada',
    ],
    [
      'a linked picture',
      {
        'text/plain': '- Ada took this',
        'text/html':
          '<p><a href="https://example.com/beds"><img src="https://example.com/beds.png" alt="Two beds"></a></p><p>- Ada took this</p>',
      },
      '[![Two beds](https://example.com/beds.png)](https://example.com/beds)\n\n\\- Ada took this',
    ],
  ])('%s keeps the formatting of the HTML', (_name, clipboard, markdown) => {
    const editor = editorWith('');

    expect(paste(editor, clipboard)).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(markdown));
  });

  const source =
    '# Garden\n\n- [x] **Order** seeds\n\n```sh\n# daily\nwater\n```\n\nRead https://example.com/guide';
  const lines = source.split('\n');
  test.each<[string, string]>([
    ['code from VS Code', codeFromVsCode(lines)],
    ['a block of code on a page', `<pre><code>${source}</code></pre>`],
    [
      'a selected block of code that ends in a line break',
      `<pre>${source}</pre><br class="Apple-interchange-newline">`,
    ],
    ['lines that are each code', lines.map((line) => `<div><code>${line}</code></div>`).join('')],
    [
      'a file viewer that puts each line in a table row',
      `<table><tbody>${lines.map((line, i) => `<tr><td data-line-number="${i + 1}"></td><td>${line}</td></tr>`).join('')}</tbody></table>`,
    ],
    [
      'a message whose address became a link',
      lines
        .map((line) => `<div>${line || '<br>'}</div>`)
        .join('')
        .replace(/https:\S+?(?=<)/, '<a href="$&">$&</a>'),
    ],
    [
      'a chat answer rendered from the same Markdown',
      '<h1><a href="https://example.com/#garden"></a>Garden</h1><ul><li><input type="checkbox" checked> <strong>Order</strong> seeds</li></ul><pre><code class="language-sh"># daily\nwater\n</code></pre><p>Read <a href="https://example.com/guide">https://example.com/guide</a></p>',
    ],
    ['a page too large to convert', '<h1>Garden</h1><h2>Beds</h2>'.padEnd(HTML_MAX_BYTES + 1)],
  ])('Markdown copied as %s is read as Markdown', (_name, html) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': source, 'text/html': html })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(source));
  });

  test.each<[string, string, string]>([
    [
      'underlined heading',
      'Garden\n------\n\n- Order seeds',
      '<h2>Garden</h2><ul><li>Order seeds</li></ul>',
    ],
    [
      'wiki link',
      '# Garden\n\nSee [[Tomatoes]].',
      '<h1>Garden</h1><p>See <a href="Tomatoes.html">the tomatoes</a>.</p>',
    ],
    [
      'reference link',
      '# Garden\n\nSee the [guide][1].\n\n[1]: https://example.com/plan',
      '<h1>Garden</h1><p>See the <a href="https://example.com/plan">guide</a>.</p>',
    ],
    [
      'footnote',
      '- Order seeds[^1]\n\n[^1]: Early',
      '<ul><li>Order seeds<sup><a href="#fn-1">1</a></sup></li></ul><section><ol><li>Early</li></ol></section>',
    ],
    [
      'picture by reference',
      '# Garden\n\n![Beds][1]\n\n[1]: https://example.com/beds.png',
      '<h1>Garden</h1><p><img src="https://example.com/beds.png" alt="Beds"></p>',
    ],
    [
      'picture embed',
      '# Garden\n\n![[beds.png]]',
      '<h1>Garden</h1><p><img src="beds.png" alt="beds"></p>',
    ],
    [
      'page link that Notion writes as plain words',
      '- [ ]  Buy beans\n- **Read** Seed list\n\n| Crop | Month |\n| --- | --- |\n| Beans | April |',
      '<ul>\n<li>\n<p>[ ]  Buy beans</p>\n</li>\n<li>\n<p><strong>Read</strong> <a href="https://app.notion.com/p/1">Seed list</a></p>\n</li>\n</ul>\n<table>\n<thead>\n<tr>\n<th>Crop</th>\n<th>Month</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>Beans</td>\n<td>April</td>\n</tr>\n</tbody>\n</table>\n<!-- notionvc: 1 -->',
    ],
  ])('Markdown with a %s beside its rendered form is read as Markdown', (_name, plain, html) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': plain, 'text/html': html })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(plain));
  });

  test.each<[string, string, string]>([
    [
      'ticket names and addresses become links',
      '- Fix ABC-12 and ABC-13 on garden.com',
      '- Fix <a href="https://example.com/ABC-12">ABC-12</a> and <a href="https://example.com/ABC-13">ABC-13</a> on <a href="http://garden.com">garden.com</a>',
    ],
    [
      'mentions become links to people',
      '- ask @Ada Lee and @Bo Li',
      '- ask <a href="https://example.com/people/1">@Ada Lee</a> and <a href="https://example.com/people/2">@Bo Li</a>',
    ],
    [
      'emoji become pictures',
      '- seeds 🌱 :tada:',
      '- seeds <img src="https://example.com/1.png" alt="🌱"> <img src="https://example.com/2.png" alt=":tada:">',
    ],
    [
      'a file viewer puts each line in a table row',
      'Plant 2\\*3 beds',
      '<table><tbody><tr><td data-line-number="1"></td><td>Plant 2\\*3 beds</td></tr></tbody></table>',
    ],
  ])('Markdown is read as Markdown where %s', (_name, plain, html) => {
    const editor = editorWith('');

    expect(paste(editor, { 'text/plain': plain, 'text/html': `<div>${html}</div>` })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(plain));
  });

  test('a page whose text cannot be read as Markdown keeps its formatting without a warning', () => {
    resetPasteFailureThrottle();
    const told = vi.spyOn(toast, 'show');
    onTestFinished(() => told.mockRestore());
    const editor = editorWith('');

    expect(
      paste(editor, {
        'text/plain': '1. Close the tabs\n\nEnd with </Tabs>.',
        'text/html': '<h2>1. Close the tabs</h2><p>End with <code>&lt;/Tabs&gt;</code>.</p>',
      }),
    ).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown('## 1. Close the tabs\n\nEnd with `</Tabs>`.'));
    expect(told).not.toHaveBeenCalled();
  });
});

test('a VS Code language that would break out of the code fence is dropped', () => {
  const editor = editorWith('');

  expect(
    paste(editor, { 'vscode-editor-data': '{"mode":"ts\\n```evil"}', 'text/plain': 'code' }),
  ).toBe(true);
  expect(mdManager.serialize(editor.getJSON())).toBe('```\ncode\n```\n');
});

describe('a paste inside a code block', () => {
  test.each<[string, Clipboard, string]>([
    [
      'Markdown and HTML land as the plain text',
      { 'text/plain': '# raw code', 'text/html': '<b>bold</b>' },
      '# raw code',
    ],
    ['a lone address is not linked', { 'text/plain': 'https://inkeep.com' }, 'https://inkeep.com'],
    [
      'a copied comment stays out',
      {
        [OK_INTERNAL_CLIPBOARD_MIME]: 'Before %%hidden note%% after.',
        'text/plain': 'Before  after.',
      },
      'Before  after.',
    ],
  ])('%s', (_name, clipboard, text) => {
    const editor = editorWith('```\nx = \n```');

    expect(paste(editor, clipboard)).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown(`\`\`\`\nx = ${text}\n\`\`\``));
  });
});

describe('a lone address pasted over a selection', () => {
  test.each([
    ['https://inkeep.com', 'https://inkeep.com'],
    ['example.com', 'https://example.com'],
    ['www.example.com', 'https://www.example.com'],
    ['alex@example.com', 'mailto:alex@example.com'],
  ])('%s links the selected words to %s', (address, href) => {
    const editor = editorWith('read the docs today');
    selectText(editor, 'docs');

    expect(paste(editor, { 'text/plain': address })).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toBe(`read the [docs](${href}) today\n`);
  });

  test('re-points words that are already linked', () => {
    const editor = editorWith('[docs](https://old.example) page');
    selectText(editor, 'docs');

    expect(paste(editor, { 'text/plain': 'https://new.example' })).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toBe('[docs](https://new.example) page\n');
  });

  test('replaces the words with inert text when the scheme is unsafe', () => {
    const editor = editorWith('read the docs today');
    selectText(editor, 'docs');

    expect(paste(editor, { 'text/plain': 'javascript:alert(1)' })).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped('read the javascript:alert(1) today'));
  });

  test('replaces selected code, which cannot hold a link', () => {
    const editor = editorWith('run `bun install` now');
    selectText(editor, 'install');

    expect(paste(editor, { 'text/plain': 'https://inkeep.com' })).toBe(true);
    expect(blocksOf(editor)).toEqual(readAsMarkdown('run `bun https://inkeep.com` now'));
  });

  test('replaces a selection that spans paragraphs, without a link', () => {
    const editor = editorWith('one\n\ntwo');
    editor.commands.setTextSelection({ from: 2, to: 8 });

    expect(paste(editor, { 'text/plain': 'https://inkeep.com' })).toBe(true);
    expect(blocksOf(editor)).toEqual(asTyped('ohttps://inkeep.como'));
  });
});

const copiedOnWindows = (html: string) =>
  `<html>\r\n<body>\r\n<!--StartFragment-->${html}<!--EndFragment-->\r\n</body>\r\n</html>`;

describe('the marks Windows puts around a copy from a web page stay out', () => {
  test.each<[string, string, string, Clipboard, string]>([
    [
      'a part of the page',
      '',
      '',
      {
        'text/plain': 'Water the beds\r\n\r\nBefore the sun is high.',
        'text/html': copiedOnWindows(
          '<h2>Water the beds</h2>\r\n\r\n<p>Before the <b>sun</b> is high.</p>',
        ),
      },
      '## Water the beds\n\nBefore the **sun** is high.!',
    ],
    [
      'a few words pasted into a sentence',
      'Water the , then rest.',
      'the ',
      { 'text/plain': 'beds', 'text/html': copiedOnWindows('<span>beds</span>') },
      'Water the beds!, then rest.',
    ],
  ])('%s, and typing goes on behind it', (_name, before, pasteBehind, clipboard, markdown) => {
    const editor = editorWith(before);
    if (pasteBehind) {
      selectText(editor, pasteBehind);
      editor.commands.setTextSelection(editor.state.selection.to);
    }

    expect(paste(editor, clipboard)).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('!'));
    expect(mdManager.serialize(editor.getJSON()).trim()).toBe(markdown);
  });
});
