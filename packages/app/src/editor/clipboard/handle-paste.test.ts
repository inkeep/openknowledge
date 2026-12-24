import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { HTML_MAX_BYTES } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import type { Editor } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { headlessEditor } from '../headless-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub';
import { createHandlePaste } from './handle-paste';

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
      { 'text/plain': '# H\n\n- a\n- b\n', 'text/html': fromProseMirror('<h1>H</h1>') },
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
