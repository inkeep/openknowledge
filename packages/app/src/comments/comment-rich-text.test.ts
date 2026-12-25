import {
  type CommentMessage,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { Editor, type JSONContent } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { draftFromCommentMessage } from './comment-mention-draft';
import {
  CommentAgentMark,
  CommentFileMark,
  CommentPersonMark,
  type CommentRichDraft,
  commentDraftFromEditor,
  commentMarkdownExtensions,
  contentFromCommentDraft,
} from './comment-rich-text';

const editors: Editor[] = [];
beforeEach(() => {
  const paths = ['guides/intro.mdx', 'notes/a.md'];
  setPageListCache({
    pages: createTargetNamespace('document', paths),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(new Set(paths.map((path) => storedDocumentPath(path))), true),
  });
});
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  __resetPageListCacheForTests();
});

function edit(content: JSONContent): Editor {
  const editor = new Editor({
    element: null,
    extensions: [
      ...commentMarkdownExtensions,
      CommentAgentMark,
      CommentFileMark,
      CommentPersonMark,
    ],
    content,
  });
  editors.push(editor);
  return editor;
}

function create(body: string, mentions: CommentRichDraft['mentions'] = []): Editor {
  return edit(contentFromCommentDraft({ body, mentions }));
}

function save(editor: Editor): string {
  const draft = commentDraftFromEditor(editor);
  return serializeCommentDraft(draft.body, draft.mentions);
}

function marked(editor: Editor, mark: string): string[] {
  const texts: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isText && node.marks.some(({ type }) => type.name === mark))
      texts.push(node.text ?? '');
  });
  return texts;
}

function blocks(editor: Editor, type: string): string[] {
  const texts: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === type) texts.push(node.textContent);
  });
  return texts;
}

function fileAddresses(editor: Editor): (string | undefined)[] {
  const addresses: (string | undefined)[] = [];
  editor.state.doc.descendants((node) => {
    for (const mark of node.marks) {
      if (mark.type.name !== 'commentFile') continue;
      const drawn = mark.type.spec.toDOM?.(mark, true) as [string, { href?: string }];
      addresses.push(drawn[1].href);
    }
  });
  return addresses;
}

test('round-trips Markdown formatting and basic blocks through the comment editor', () => {
  const body =
    '**Bold** *italic* ~~removed~~ `code` [guide](https://example.com)\n\n- one\n- two\n\n> quote\n\n3. third\n4. fourth\n\n```ts\nconst ready = true;\n```';
  const saved = save(create(body));
  expect(saved).toBe(body);
  const reopened = create(saved);
  expect(marked(reopened, 'strong')).toEqual(['Bold']);
  expect(marked(reopened, 'emphasis')).toEqual(['italic']);
  expect(marked(reopened, 'strike')).toEqual(['removed']);
  expect(marked(reopened, 'code')).toEqual(['code']);
  expect(marked(reopened, 'link')).toEqual(['guide']);
  expect(JSON.stringify(reopened.getJSON())).toContain('"href":"https://example.com"');
  expect(blocks(reopened, 'listItem')).toEqual(['one', 'two', 'third', 'fourth']);
  expect(blocks(reopened, 'blockquote')).toEqual(['quote']);
  expect(blocks(reopened, 'codeBlock')).toEqual(['const ready = true;']);
});

test('retains formatted person and agent identities through Markdown serialization', () => {
  const body = '**Alex** and *Codex*';
  const editor = create(body, [
    { userId: 'usr_7km2xp9qa4ls', start: 2, end: 6 },
    {
      kind: 'agent',
      agentId: 'codex-acp',
      start: body.indexOf('Codex'),
      end: body.indexOf('Codex') + 5,
    },
  ]);
  expect(save(editor)).toBe('**<@usr_7km2xp9qa4ls>** and *<@a:codex-acp>*');
});

test('keeps Unicode emoji and mention offsets intact', () => {
  const body = '👩🏽‍💻 **Alex** 🇺🇸';
  const start = body.indexOf('Alex');
  const editor = create(body, [{ userId: 'usr_7km2xp9qa4ls', start, end: start + 4 }]);
  const draft = commentDraftFromEditor(editor);
  expect(serializeCommentDraft(draft.body, draft.mentions)).toBe(
    '👩🏽‍💻 **<@usr_7km2xp9qa4ls>** 🇺🇸',
  );
  expect(draft.body.slice(draft.mentions[0].start, draft.mentions[0].end)).toBe('Alex');
});

test('does not activate literal tokens or tokens in inline and fenced code', () => {
  for (const source of [
    '<@usr_7km2xp9qa4ls>',
    '`<@a:codex-acp>`',
    '```text\n<@usr_7km2xp9qa4ls>\n```',
  ]) {
    const editor = create(source);
    const draft = commentDraftFromEditor(editor);
    expect(draft.mentions).toEqual([]);
    expect(editor.getText()).toContain(
      source.includes('codex') ? '<@a:codex-acp>' : '<@usr_7km2xp9qa4ls>',
    );
    expect(commentDraftFromEditor(create(draft.body, draft.mentions)).mentions).toEqual([]);
  }
});

test('a code block that was never closed is still posted as code', () => {
  const editor = edit({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '```ts' },
          { type: 'hardBreak' },
          { type: 'text', text: 'x = 1' },
        ],
      },
    ],
  });

  const { body, mentions } = commentDraftFromEditor(editor);

  expect(body).toBe('```ts\nx = 1');
  expect(contentFromCommentDraft({ body, mentions }).content).toMatchObject([
    { type: 'codeBlock', content: [{ type: 'text', text: 'x = 1' }] },
  ]);
});

const typedLines = (...lines: JSONContent[][]): JSONContent => ({
  type: 'paragraph',
  content: lines.flatMap((line, index) => (index === 0 ? line : [{ type: 'hardBreak' }, ...line])),
});
const typed = (text: string, ...marks: JSONContent['marks'] & object): JSONContent => ({
  type: 'text',
  text,
  marks,
});

test('code typed line by line between fences is posted as it was typed, with the text around it', () => {
  const editor = edit({
    type: 'doc',
    content: [
      typedLines(
        [typed('Try *this*:')],
        [typed('```py')],
        [
          typed('def '),
          typed('init', { type: 'strong', attrs: { sourceDelimiter: '__' } }),
          typed('(*a): # <@usr_7km2xp9qa4ls>'),
        ],
        [typed('  return a_b')],
        [],
        [typed('Alex', { type: 'commentPerson', attrs: { userId: 'usr_7km2xp9qa4ls' } })],
        [typed('```')],
        [typed('Then')],
        [typed('reply')],
      ),
      {
        type: 'blockquote',
        content: [typedLines([typed('```')], [typed('  ls *.md')], [typed('```')])],
      },
    ],
  });

  const { body, mentions } = commentDraftFromEditor(editor);

  expect(body).toBe(
    'Try \\*this\\*:\n```py\ndef __init__(*a): # <@usr_7km2xp9qa4ls>\n  return a_b\n\nAlex\n```\nThen\\\nreply\n\n> ```\n>   ls *.md\n> ```',
  );
  expect(mentions).toEqual([]);
  expect(blocks(create(body), 'codeBlock')).toEqual([
    'def __init__(*a): # <@usr_7km2xp9qa4ls>\n  return a_b\n\nAlex',
    '  ls *.md',
  ]);
});

test('code typed as separate paragraphs of a quote ends at its closing fence', () => {
  const editor = edit({
    type: 'doc',
    content: [
      {
        type: 'blockquote',
        content: [
          typedLines([typed('```')]),
          typedLines([typed('a * b')], [typed('   ```')], [typed('*after* <@usr_7km2xp9qa4ls>')]),
        ],
      },
    ],
  });

  const { body, mentions } = commentDraftFromEditor(editor);

  expect(mentions).toEqual([]);
  expect(blocks(create(body), 'codeBlock')).toEqual(['\na * b']);
  expect(create(body).getText()).toContain('*after* <@usr_7km2xp9qa4ls>');
});

function typedInTheBox(...lines: string[]): Editor {
  const editor = edit({ type: 'doc', content: [{ type: 'paragraph' }] });
  const { hardBreak } = editor.schema.nodes;
  let state = EditorState.create({
    doc: editor.state.doc,
    plugins: editor.extensionManager.plugins,
  });
  for (const [index, line] of lines.entries()) {
    if (index > 0) state = state.apply(state.tr.replaceSelectionWith(hardBreak.create()));
    for (const letter of line) state = state.apply(state.tr.insertText(letter));
  }
  return edit(state.doc.toJSON());
}

test('names the box turns into links while you type stay plain in code and links in text', () => {
  const code = 'python main.py www.example.com a@example.com https://example.com/a main.py ';
  const editor = typedInTheBox('See main.py now', '```', code, '```');

  expect(marked(editor, 'link')).toHaveLength(6);
  expect(commentDraftFromEditor(editor).body).toBe(
    ['See [main.py](http://main.py) now', '```', code, '```'].join('\n'),
  );
});

test('in code, an address with bold inside it stays plain and a named link keeps its address', () => {
  const link = (href: string) => ({ type: 'link', attrs: { href } });
  const own = link('https://example.com/init.py');
  const bold = { type: 'strong', attrs: { sourceDelimiter: '__' } };
  const editor = edit({
    type: 'doc',
    content: [
      typedLines(
        [typed('```')],
        [typed('https://example.com/', own), typed('init', bold, own), typed('.py', own)],
        [typed('main', link('http://main.py'))],
        [typed('```')],
      ),
    ],
  });

  expect(commentDraftFromEditor(editor).body).toBe(
    '```\nhttps://example.com/__init__.py\n[main](http://main.py)\n```',
  );
});

test('empty lines around typed code are posted empty', () => {
  const editor = typedInTheBox('Run this:', '', '', '```', 'x', '```', '', 'Then', 'that');

  expect(commentDraftFromEditor(editor).body).toBe('Run this:\n\n\n```\nx\n```\n\nThen\\\nthat');
});

test('a shorter run of backticks does not end typed code', () => {
  const editor = typedInTheBox('````', '```', '*a*', '```', '   ````', '*c*');

  expect(commentDraftFromEditor(editor).body).toBe('````\n```\n*a*\n```\n   ````\n\\*c\\*');
});

test('a fence with four spaces neither starts nor ends code, for the box and for mentions alike', () => {
  const alex = typed('Alex', { type: 'commentPerson', attrs: { userId: 'usr_7km2xp9qa4ls' } });
  const inCode = edit({
    type: 'doc',
    content: [typedLines([typed('```')], [typed('    ```')], [alex, typed(' *')], [typed('```')])],
  });
  const belowText = edit({
    type: 'doc',
    content: [typedLines([typed('Look')], [typed('    ```')], [typed('[[notes/a.md]] <@ '), alex])],
  });

  expect(commentDraftFromEditor(inCode)).toEqual({
    body: '```\n    ```\nAlex *\n```',
    mentions: [],
  });
  expect(commentDraftFromEditor(belowText).mentions).toMatchObject([
    { userId: 'usr_7km2xp9qa4ls' },
  ]);
});

test.each(['blockquote', 'list'])('a fence left open in a %s ends with it', (type) => {
  const alex = typed('Alex', { type: 'commentPerson', attrs: { userId: 'usr_7km2xp9qa4ls' } });
  const open = typedLines([typed('```')], [typed('a * b')]);
  const content = type === 'list' ? [{ type: 'listItem', content: [open] }] : [open];
  const editor = edit({ type: 'doc', content: [{ type, content }, typedLines([alex])] });

  const { body, mentions } = commentDraftFromEditor(editor);

  expect(blocks(create(body), 'codeBlock')).toEqual(['a * b']);
  expect(mentions).toHaveLength(1);
});

test('a fence left open above a quote takes in the quote and what follows it', () => {
  const alex = typed('Alex', { type: 'commentPerson', attrs: { userId: 'usr_7km2xp9qa4ls' } });
  const line = typedLines([alex, typed(' *a*')]);
  const editor = edit({
    type: 'doc',
    content: [typedLines([typed('```')]), { type: 'blockquote', content: [line] }, line],
  });

  expect(commentDraftFromEditor(editor)).toEqual({
    body: '```\n\n> Alex *a*\n\nAlex *a*',
    mentions: [],
  });
});

test.each([
  {
    block: 'list',
    content: [{ type: 'listItem', content: [typedLines([typed('a')], [typed('```')])] }],
  },
  { block: 'codeBlock', attrs: { language: 'ts' }, content: [typed('a')] },
])('a fence left open above a $block that closes it leaves the text below alone', (closing) => {
  const { block: type, ...rest } = closing;
  const alex = typed('Alex', { type: 'commentPerson', attrs: { userId: 'usr_7km2xp9qa4ls' } });
  const draftOf = (...line: JSONContent[]) =>
    commentDraftFromEditor(
      edit({
        type: 'doc',
        content: [typedLines([typed('```')]), { type, ...rest }, typedLines(line)],
      }),
    );

  expect(draftOf(alex, typed(' *a*'))).toMatchObject({
    body: expect.stringMatching(/\n\nAlex \\\*a\\\*$/),
    mentions: [{ userId: 'usr_7km2xp9qa4ls' }],
  });
  expect(draftOf(typed('see <@ a')).body).toMatch(/\n\nsee <@ a$/);
});

test('a code block in a quote does not close a fence left open above the quote', () => {
  const alex = typed('Alex', { type: 'commentPerson', attrs: { userId: 'usr_7km2xp9qa4ls' } });
  const code = { type: 'codeBlock', attrs: { language: 'ts' }, content: [typed('a')] };
  const editor = edit({
    type: 'doc',
    content: [
      typedLines([typed('```')]),
      { type: 'blockquote', content: [code, typedLines([alex, typed(' *a*')])] },
    ],
  });

  expect(commentDraftFromEditor(editor)).toEqual({
    body: '```\n\n> ```ts\n> a\n> ```\n>\n> Alex *a*',
    mentions: [],
  });
});

test('a code block without a language opens a new fence below an open one', () => {
  const alex = typed('Alex', { type: 'commentPerson', attrs: { userId: 'usr_7km2xp9qa4ls' } });
  const editor = edit({
    type: 'doc',
    content: [
      typedLines([typed('```')]),
      { type: 'codeBlock', content: [typed('a')] },
      typedLines([alex]),
    ],
  });

  expect(commentDraftFromEditor(editor)).toEqual({
    body: '```\n\n```\na\n```\n\nAlex',
    mentions: [],
  });
});

test('a line of tildes stays text and leaves the mention below it alone', () => {
  const alex = typed('Alex', { type: 'commentPerson', attrs: { userId: 'usr_7km2xp9qa4ls' } });
  const editor = edit({
    type: 'doc',
    content: [typedLines([typed('One')], [typed('~~~~')], [alex])],
  });

  const { body, mentions } = commentDraftFromEditor(editor);

  expect(mentions).toHaveLength(1);
  expect(create(body, mentions).getText()).toBe('One\n~~~~\nAlex');
});

test('preserves file aliases, extension and anchor when formatting surrounds a file mention', () => {
  const editor = create('**Plan**', [
    { kind: 'file', target: 'notes/a plan.mdx', anchor: 'next', start: 2, end: 6 },
  ]);
  expect(save(editor)).toBe('**[Plan](/notes/a%20plan.mdx#next)**');
});

test('keeps mention identities visible when unsupported Markdown falls back to literal text', () => {
  const body = '# Heading Alex and Codex';
  const editor = create(body, [
    { userId: 'usr_7km2xp9qa4ls', start: body.indexOf('Alex'), end: body.indexOf('Alex') + 4 },
    {
      kind: 'agent',
      agentId: 'codex-acp',
      start: body.indexOf('Codex'),
      end: body.indexOf('Codex') + 5,
    },
  ]);
  expect(marked(editor, 'commentPerson')).toEqual(['Alex']);
  expect(marked(editor, 'commentAgent')).toEqual(['Codex']);
});

test('ignores invalid and overlapping restored mention ranges without crashing', () => {
  const editor = create('Alex', [
    { userId: 'usr_7km2xp9qa4ls', start: 0, end: 4 },
    { userId: 'usr_7km2xp9qa4ls', start: 0, end: 4 },
    { userId: 'usr_7km2xp9qa4ls', start: 0.5, end: 4 },
  ]);
  expect(editor.getText()).toBe('Alex');
  expect(marked(editor, 'commentPerson')).toEqual(['Alex']);
});

test('literalizes unsupported multi-block Markdown and keeps all source visible after save and reopen', () => {
  for (const source of [
    '# Heading\n\nParagraph text',
    '| first | second |\n| --- | --- |\n| cell A | cell B |',
    'before\n\n---\n\nafter',
    'see #bug and **this**',
    '**Before** <u>underlined</u>',
    '**Before** <ins>inserted</ins>',
    '**Before** <mark>highlighted</mark>',
    '**Before** ==highlighted==',
    '**Before** <img/>',
    '**Before** <video/>',
    '**Before** <audio/>',
    '**Before** <Callout>component</Callout>',
  ]) {
    const editor = create(source);
    expect(editor.getText()).toBe(source);
    const stored = save(editor);
    for (const marker of ['# Heading', '| first | second |', '---']) {
      if (source.includes(marker)) expect(stored).toContain(marker);
    }
    expect(create(stored).getText()).toBe(source);
  }
});

test('preserves a literal div tag without literalizing supported formatting around it', () => {
  const editor = create('<div>Raw HTML</div>\n\n**This stays formatted**');
  expect(editor.getText()).toBe('<div>Raw HTML</div>\n\nThis stays formatted');
  expect(blocks(editor, 'paragraph')[0]).toBe('<div>Raw HTML</div>');
  expect(marked(editor, 'strong')).toEqual(['This stays formatted']);
  const stored = save(editor);
  expect(stored).toContain('<div>Raw HTML</div>');
  const reopened = create(stored);
  expect(reopened.getText()).toBe(editor.getText());
  expect(marked(reopened, 'strong')).toEqual(['This stays formatted']);
});

test.each(['<br>', '<br />'])('keeps %s as a line break with surrounding formatting', (tag) => {
  const editor = create(`**Before**${tag}After`);
  expect(blocks(editor, 'hardBreak')).toHaveLength(1);
  expect(marked(editor, 'strong')).toEqual(['Before']);
  const draft = commentDraftFromEditor(editor);
  const reopened = create(draft.body, draft.mentions);
  expect(blocks(reopened, 'hardBreak')).toHaveLength(1);
  expect(marked(reopened, 'strong')).toEqual(['Before']);
  expect(reopened.getText()).toContain('After');
});

test('does not throw or create an agent chip for malformed restored agent IDs', () => {
  const editor = create('Codex', [{ kind: 'agent', agentId: 'bad> id', start: 0, end: 5 }]);
  expect(editor.getText()).toBe('Codex');
  expect(marked(editor, 'commentAgent')).toEqual([]);
});

test('drops only terminal hard breaks and leaves internal breaks intact', () => {
  const editor = edit({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'before' },
          { type: 'hardBreak' },
          { type: 'text', text: 'after' },
          { type: 'hardBreak' },
        ],
      },
    ],
  });
  const draft = commentDraftFromEditor(editor);
  expect(draft.body).toBe('before\\\nafter');
  expect(serializeCommentDraft(draft.body, draft.mentions)).not.toContain('<br />');
  expect(create(draft.body, draft.mentions).getText()).toBe('before\nafter');

  const breaksOnly = edit({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'hardBreak' }] }],
  });
  expect(commentDraftFromEditor(breaksOnly).body).toBe('');
  expect(save(breaksOnly)).toBe('');

  expect(commentDraftFromEditor(create('   '))).toEqual({ body: '', mentions: [] });
});

test('repeated file mentions keep their distinct literal labels and their file through edit and save', () => {
  const editor = create('__init__ and _draft_', [
    { kind: 'file', target: 'notes/file.md', start: 0, end: 8 },
    { kind: 'file', target: 'notes/file.md', start: 13, end: 20 },
  ]);
  expect(marked(editor, 'commentFile')).toEqual(['__init__', '_draft_']);
  const draft = commentDraftFromEditor(editor);
  expect(
    draft.mentions.map((mention) => [
      draft.body.slice(mention.start, mention.end),
      'target' in mention && mention.target,
    ]),
  ).toEqual([
    ['__init__', 'notes/file.md'],
    ['_draft_', 'notes/file.md'],
  ]);
  expect(serializeCommentDraft(draft.body, draft.mentions).split('/notes/file.md')).toHaveLength(3);
});

test('restores each file mention label independently across target spellings and adjacent links', () => {
  const restored = draftFromCommentMessage({
    body: '[[guides/intro.mdx|__init__]][[notes/a.md|First]][[notes/a|Second]]',
  } as CommentMessage);
  const editor = create(restored.body, restored.mentions);
  expect(marked(editor, 'commentFile')).toEqual(['__init__', 'First', 'Second']);
  expect(fileAddresses(editor)).toEqual(['#/guides/intro.mdx', '#/notes/a.md', '#/notes/a.md']);

  const draft = commentDraftFromEditor(editor);
  const stored = serializeCommentDraft(draft.body, draft.mentions);
  expect(stored).toContain('intro.mdx');
  expect(stored).not.toContain('comment-file-');
  expect(stored).not.toContain('okfilealias');
  expect(stored).not.toContain('okcommentcontrol');
  expect(marked(create(draft.body, draft.mentions), 'commentFile')).toEqual([
    '__init__',
    'First',
    'Second',
  ]);
});

test('restores labels from reference-style links without taking another mention label', () => {
  const restored = draftFromCommentMessage({
    body: '[first][doc] [[notes/a|__init__]] [second][doc]\n\n[doc]: /notes/a.md',
  } as CommentMessage);
  const editor = create(restored.body, restored.mentions);
  expect(marked(editor, 'commentFile').filter((label) => label === '__init__')).toHaveLength(1);
  expect(editor.getText()).toContain('first');
  expect(editor.getText()).toContain('second');
  expect(editor.getText()).toContain('__init__');
  const draft = commentDraftFromEditor(editor);
  expect(draft.mentions.map((mention) => draft.body.slice(mention.start, mention.end))).toContain(
    '__init__',
  );
});

test.each([
  ['Some%20Heading', 'Some Heading', 'Some%20Heading'],
  ['100%', '100%', '100%25'],
])(
  'a file mention with the anchor %s leads there and round-trips without double encoding',
  (fragment, anchor, storedFragment) => {
    const restored = draftFromCommentMessage({
      body: `[Section](/notes/a.md#${fragment})`,
    } as CommentMessage);
    expect(restored.mentions).toMatchObject([{ kind: 'file', anchor }]);
    const editor = create(restored.body, restored.mentions);
    expect(fileAddresses(editor)).toEqual([`#/notes/a.md#${storedFragment}`]);
    const stored = save(editor);
    expect(stored).toContain(`#${storedFragment}`);
    expect(draftFromCommentMessage({ body: stored } as CommentMessage).mentions).toMatchObject([
      { kind: 'file', anchor },
    ]);
  },
);

test.each(['$$', '$&', `$${String.fromCharCode(96)}`, "$'"])(
  'preserves file-label replacement text %s after editing surrounding body text',
  (marker) => {
    const label = `Budget ${marker} plan`;
    const editor = create(`${label} before`, [
      { kind: 'file', target: 'notes/file.md', start: 0, end: label.length },
    ]);
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
      type: 'text',
      text: ' edited',
    });
    const draft = commentDraftFromEditor(editor);
    expect(draft.body).toBe(`${label} before edited`);
    expect(draft.mentions.map((mention) => draft.body.slice(mention.start, mention.end))).toEqual([
      label,
    ]);
    const stored = serializeCommentDraft(draft.body, draft.mentions);
    const reopened = draftFromCommentMessage({ body: stored } as CommentMessage);
    expect(reopened.body).toBe(`${label} before edited`);
    expect(
      reopened.mentions.map((mention) => reopened.body.slice(mention.start, mention.end)),
    ).toEqual([label]);
  },
);

test('keeps math blocks and footnote definitions visible and editable as literal source', () => {
  const source = 'Before\n\n$$\nx^2 + y^2\n$$\n\n[^1]: Keep this definition\n\nAfter [^1]';
  const editor = create(source);
  expect(editor.getText()).toBe(source);
  const draft = commentDraftFromEditor(editor);
  const stored = serializeCommentDraft(draft.body, draft.mentions);
  for (const kept of ['$$', 'x^2 + y^2', '^1', 'Keep this definition']) {
    expect(stored).toContain(kept);
  }
  expect(create(draft.body, draft.mentions).getText()).toBe(source);
});
