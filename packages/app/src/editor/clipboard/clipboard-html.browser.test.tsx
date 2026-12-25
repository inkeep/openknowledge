import { setCommentThreadMark } from '@inkeep/openknowledge-core';
import { type Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import type { Editor } from '@tiptap/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page as browserPage, commands } from 'vitest/browser';
import { documentThread } from '@/comments/cached-comments.test-helper';
import { V1CommentAnchorLayer } from '@/comments/v1-anchor-decorations';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { textPosition } from '../editor-rig.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub';

const listedThreads = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock('@/comments/v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/v1-client')>()),
  listCommentThreads: async () => ({ ok: true, value: listedThreads.value }),
}));

const PUBLIC_FORMATS = ['text/html', 'text/plain'];
const PRIVATE_FORMAT = OK_INTERNAL_CLIPBOARD_MIME;

const EVERY_WAY = [
  ['Select all', (editor: Editor) => editor.commands.selectAll()],
  [
    'a drag across all the text',
    (editor: Editor) => {
      const { doc } = editor.state;
      select(editor, TextSelection.between(doc.resolve(0), doc.resolve(doc.content.size)));
    },
  ],
] as const;

function select(editor: Editor, selection: Selection): void {
  editor.view.dispatch(editor.state.tr.setSelection(selection));
}

function selectSpan(editor: Editor, from: string, to: string): void {
  const end = textPosition(editor, to) + to.length;
  select(editor, TextSelection.create(editor.state.doc, textPosition(editor, from), end));
}

function take(editor: Editor, kind: 'copy' | 'cut' = 'copy'): DataTransfer {
  editor.view.focus();
  expect(editor.state.selection.empty).toBe(false);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, kind, clipboard);
  return clipboard;
}

function formats(clipboard: DataTransfer): string[] {
  return [...clipboard.types].sort();
}

function pageOf(clipboard: DataTransfer): HTMLElement {
  const page = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => page.remove());
  page.innerHTML = clipboard.getData('text/html');
  return page;
}

function linesWithoutOurStyles(clipboard: DataTransfer): string[] {
  const page = pageOf(clipboard);
  for (const element of page.querySelectorAll('[style]')) element.removeAttribute('style');
  return page.innerText.split('\n').filter((line) => line.trim() !== '');
}

async function pasteInto(
  source: string,
  clipboard: DataTransfer,
  place: (editor: Editor) => void,
): Promise<string> {
  const editor = await mountClipboardEditor(source);
  editor.view.focus();
  place(editor);
  dispatchClipboardEvent(editor, 'paste', clipboard);
  return markdown.serialize(editor.getJSON());
}

describe.each(EVERY_WAY)('line breaks copied with %s', (_way, selectEverything) => {
  test.each([
    ['a paragraph', 'alpha\nbeta'],
    ['a quote', '> alpha\n> beta'],
    ['a list item', '- alpha\n  beta'],
    ['a paragraph with <br>', 'alpha<br>beta'],
    ['a paragraph with <br/>', 'alpha<br/>beta'],
    ['a code block', '```\nalpha\nbeta\n```'],
  ])('%s still shows its lines apart in an app that drops our styles', async (_where, source) => {
    const editor = await mountClipboardEditor(source);
    selectEverything(editor);

    expect(linesWithoutOurStyles(take(editor))).toEqual(['alpha', 'beta']);
  });

  test('two lines pasted back into a page stay two lines', async () => {
    const editor = await mountClipboardEditor('alpha\nbeta');
    selectEverything(editor);

    const pasted = await pasteInto('replace me', take(editor), (target) =>
      target.commands.selectAll(),
    );

    expect(pasted).toMatch(/^alpha\\?\nbeta\n$/);
  });
});

describe('typing goes on behind a whole note copied with Select all', () => {
  test.each([
    [
      'two paragraphs, on an empty line',
      'red\n\nblue',
      'one\n\n@\n\ntwo',
      'one\n\nred\n\nblue!\n\ntwo\n',
    ],
    ['one paragraph, on an empty line', 'blue', 'one\n\n@\n\ntwo', 'one\n\nblue!\n\ntwo\n'],
    [
      'two paragraphs, in a table cell',
      'red\n\nblue',
      '| @ | two |\n| --- | --- |',
      '| red<br />blue! | two |\n| --- | --- |\n',
    ],
  ])('%s', async (_what, note, target, typed) => {
    const source = await mountClipboardEditor(note);
    source.commands.selectAll();
    const clipboard = take(source);
    const editor = await mountClipboardEditor(target);
    selectSpan(editor, '@', '@');
    editor.commands.deleteSelection();
    editor.view.focus();

    dispatchClipboardEvent(editor, 'paste', clipboard);
    editor.view.dispatch(editor.state.tr.insertText('!'));

    expect(markdown.serialize(editor.getJSON())).toBe(typed);
  });
});

test('a copied table keeps the two lines of a cell inside that cell', async () => {
  const editor = await mountClipboardEditor('| a |\n| - |\n| left<br>right |');
  editor.commands.selectAll();

  const cell = pageOf(take(editor)).querySelector('td');

  expect(cell?.innerText).toBe('left\nright');
});

test('a copied code block keeps its newlines as text, for an app that reads it as code', async () => {
  const editor = await mountClipboardEditor('```\nalpha\nbeta\n```');
  editor.commands.selectAll();

  expect(pageOf(take(editor)).querySelector('pre')?.textContent).toBe('alpha\nbeta');
});

test('a ticked task is copied ticked and an open one open', async () => {
  const editor = await mountClipboardEditor('- [x] done\n- [ ] todo');
  editor.commands.selectAll();

  const boxes = pageOf(take(editor)).querySelectorAll('input');

  expect(Array.from(boxes, (box) => box.checked)).toEqual([true, false]);
});

test('a code block showing its live preview is copied as its source, without the preview', async () => {
  const source = '```html preview\n<h1>Hi</h1>\n<script>document.title="x"</script>\n```\n';
  const editor = await mountClipboardEditor(source);
  await expect.poll(() => editor.view.dom.querySelector('iframe')).not.toBeNull();
  editor.commands.selectAll();

  const page = pageOf(take(editor));

  expect(page.querySelector('iframe, button')).toBeNull();
  expect(page.innerHTML).not.toContain('preview-frame');
  expect(page.innerText.trim()).toBe(source.trim());
});

const FAR_BELOW = 'line\n\n'.repeat(300);

function wordsOf(text: string): string[] {
  return text
    .replace(/[\\*]/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== 'line' && !/^<\/?Callout/.test(line));
}

describe('an image file in a copied sentence', () => {
  async function expectKeptInPlace(editor: Editor, source: string, bold: number): Promise<void> {
    editor.commands.selectAll();

    const clipboard = take(editor);

    expect(clipboard.getData('text/plain')).toBe(source);
    const copied = pageOf(clipboard).querySelectorAll('p:has(.mdx-inline)');
    expect(copied).toHaveLength(1);
    expect(copied[0]?.querySelector('img, pre, br')).toBeNull();
    expect(copied[0]?.querySelectorAll('strong')).toHaveLength(bold);
    expect(wordsOf(copied[0]?.textContent ?? '')).toEqual(wordsOf(source).slice(-1));
    const pasted = await pasteInto('replace me', clipboard, (target) =>
      target.commands.selectAll(),
    );
    expect(wordsOf(pasted)).toEqual(wordsOf(source));
  }

  test.each([
    ['in a paragraph', 'See the ![alt](./x.jpg) image.\n', 0],
    ['between bold words', '**bold ![alt](./x.jpg) tail** end.\n', 1],
    [
      'in a callout',
      '<Callout type="note">\n\nFirst words.\n\nSee the ![alt](./x.jpg) image.\n\n</Callout>\n',
      0,
    ],
  ])(
    'not yet loaded %s, keeps its place in another app and in another page',
    async (_where, sentence, bold) => {
      window.scrollTo(0, 0);
      const source = `${FAR_BELOW}${sentence}`;
      const editor = await mountClipboardEditor(source);
      await expect
        .element(browserPage.getByRole('status', { name: 'Loading image' }))
        .toBeInTheDocument();

      await expectKeptInPlace(editor, source, bold);
    },
  );

  test('that did not load, keeps its place in another app and in another page', async () => {
    onTestFinished(() => commands.stopServingPathBytes());
    await commands.servePathBytes({
      pathname: new URL('./x.jpg', document.baseURI).pathname,
      contentType: 'image/jpeg',
      body: 'Undecodable image',
    });
    const source = 'See the ![alt](./x.jpg) image.\n';
    const editor = await mountClipboardEditor(source);
    await expect
      .element(browserPage.getByTestId('image-slot'))
      .toHaveAttribute('data-image-error', 'true');

    await expectKeptInPlace(editor, source, 0);
  });
});

test('a callout is copied with its icon as a character, which stays out of a page it is pasted into', async () => {
  const editor = await mountClipboardEditor(
    FAR_BELOW +
      ['warning', 'caution']
        .map((type) => `<Callout type="${type}">\n\n${type}\n\n</Callout>`)
        .join('\n\n'),
  );
  editor.commands.selectAll();

  const clipboard = take(editor);

  const page = pageOf(clipboard);
  expect(wordsOf(page.innerText.replace(/\s+/g, '\n'))).toEqual(['⚠', 'warning', '⛔', 'caution']);
  expect(page.querySelector('svg')).toBeNull();
  const pasted = await pasteInto('replace me', clipboard, (target) => target.commands.selectAll());
  expect(wordsOf(pasted)).toEqual(['warning', 'caution']);
});

const NOTE_BYTES = /hidden note|%%|<!--|&lt;!--|&#x3C;!--/;

describe('a private note in copied text', () => {
  const FORMS = [
    ['a %%…%% note', 'Prose before %%hidden note%% and after.', 'Prose before  and after.'],
    ['an HTML comment', 'Prose before <!-- hidden note --> and after.', 'Prose before  and after.'],
    ['a %% block', 'Visible paragraph.\n\n%%\n\nhidden note\n\n%%', 'Visible paragraph.'],
    ['nothing but a note', '%%hidden note%%', ''],
  ] as const;

  test.each(
    FORMS.flatMap(([form, source, visible]) =>
      EVERY_WAY.map(([way, selectEverything]) => ({
        form,
        source,
        visible,
        way,
        selectEverything,
      })),
    ),
  )(
    '$form, copied with $way, reaches other apps in no format and comes back when pasted here',
    async ({ source, visible, selectEverything }) => {
      const editor = await mountClipboardEditor(source);
      selectEverything(editor);

      const clipboard = take(editor);

      expect(formats(clipboard)).toEqual([PRIVATE_FORMAT, ...PUBLIC_FORMATS]);
      for (const format of PUBLIC_FORMATS)
        expect(clipboard.getData(format), format).not.toMatch(NOTE_BYTES);
      expect(clipboard.getData('text/plain').trimEnd()).toBe(visible);
      expect(pageOf(clipboard).textContent?.trim()).toBe(visible);
      expect(clipboard.getData(PRIVATE_FORMAT)).toBe(`${source}\n`);

      const pasted = await pasteInto('replace me', clipboard, (target) =>
        target.commands.selectAll(),
      );
      expect(pasted).toBe(`${source}\n`);
    },
  );

  test('a cut carries what a copy carries, and removes the note with its text', async () => {
    const editor = await mountClipboardEditor('Prose before %%hidden note%% and after.');
    editor.commands.selectAll();
    const copied = take(editor);

    const cut = take(editor, 'cut');

    expect(formats(cut)).toEqual(formats(copied));
    for (const format of formats(copied)) expect(cut.getData(format)).toBe(copied.getData(format));
    expect(markdown.serialize(editor.getJSON()).trim()).toBe('');
  });

  test('table cells leave it out of both public formats and offer no private one', async () => {
    const editor = await mountClipboardEditor(
      '| a | b |\n| --- | --- |\n| %%hidden note%% x | d |',
    );
    const cell = editor.state.doc.resolve(textPosition(editor, ' x')).before(-1);
    select(editor, CellSelection.create(editor.state.doc, cell));

    const clipboard = take(editor);

    expect(formats(clipboard)).toEqual(PUBLIC_FORMATS);
    for (const format of PUBLIC_FORMATS) {
      expect(clipboard.getData(format), format).toContain('x');
      expect(clipboard.getData(format), format).not.toMatch(NOTE_BYTES);
    }
  });

  test('part of a quote keeps it in the private format without the quote mark', async () => {
    const editor = await mountClipboardEditor('> Quoted %%hidden note%% text tail');
    selectSpan(editor, 'oted ', ' text');

    const clipboard = take(editor);

    expect(clipboard.getData(PRIVATE_FORMAT)).toBe('oted %%hidden note%% text\n');
    expect(clipboard.getData('text/plain')).toBe('oted  text\n');
  });
});

describe('comment markers on copied words', () => {
  const THREAD_ID = 'thread-c0ffee';
  const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et073';

  test.each(
    EVERY_WAY.flatMap(([way, selectEverything]) =>
      (['copy', 'cut'] as const).map((kind) => ({ kind, way, selectEverything })),
    ),
  )('stay out of every format of a $kind made with $way', async ({ kind, selectEverything }) => {
    const editor = await mountClipboardEditor(
      'Before the commented words and %%hidden note%% after.',
    );
    selectSpan(editor, 'commented words', 'commented words');
    expect(setCommentThreadMark(THREAD_ID)(editor.state, editor.view.dispatch)).toBe(true);
    listedThreads.value = [
      { ...documentThread(DOC_ID, THREAD_ID), target: { kind: 'text', quote: 'commented words' } },
    ];
    renderWithI18n(<V1CommentAnchorLayer editor={editor} docId={DOC_ID} />);
    await expect
      .poll(() => editor.view.dom.querySelector(`[data-comment-thread="${THREAD_ID}"]`))
      .not.toBeNull();
    selectEverything(editor);

    const clipboard = take(editor, kind);

    expect(formats(clipboard)).toEqual([PRIVATE_FORMAT, ...PUBLIC_FORMATS]);
    for (const format of formats(clipboard)) {
      expect(clipboard.getData(format), format).toContain('commented words');
      expect(clipboard.getData(format), format).not.toMatch(/c0ffee|thread/i);
    }
  });
});

describe('a word or two copied out of a block', () => {
  test.each([
    {
      block: 'a heading',
      source: '# run command now',
      span: ['command', 'command'],
      wrapper: 'h1',
      pasted: 'target commandparagraph here\n',
    },
    {
      block: 'a quote',
      source: '> alpha here\n>\n> beta there',
      span: ['alpha', 'beta'],
      wrapper: 'blockquote',
      pasted: 'target alpha here\n\nbetaparagraph here\n',
    },
    {
      block: 'a code block',
      source: '```\ncommand line\n```',
      span: ['command', 'command'],
      wrapper: 'pre, code',
      pasted: 'target commandparagraph here\n',
    },
    {
      block: 'a table cell',
      source: '| run command now |\n| --- |',
      span: ['command', 'command'],
      wrapper: 'table',
      pasted: 'target commandparagraph here\n',
    },
  ] as const)(
    'leaves $block behind, in the rich format and when pasted into a sentence',
    async ({ source, span, wrapper, pasted }) => {
      const editor = await mountClipboardEditor(source);
      expect(editor.view.dom.querySelector(wrapper)).not.toBeNull();
      selectSpan(editor, span[0], span[1]);

      const clipboard = take(editor);

      const page = pageOf(clipboard);
      expect(page.querySelector(wrapper)).toBeNull();
      expect(page.querySelector('[data-pm-slice]')).not.toBeNull();
      expect(
        await pasteInto('target paragraph here', clipboard, (target) => {
          target.commands.setTextSelection(textPosition(target, 'paragraph'));
        }),
      ).toBe(pasted);
    },
  );
});
