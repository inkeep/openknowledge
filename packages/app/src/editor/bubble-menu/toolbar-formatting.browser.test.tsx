import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core';
import type { Messages } from '@lingui/core';
import { isMacOS } from '@tiptap/core';
import { Editor, EditorContent } from '@tiptap/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { Button } from '@/components/ui/base-button';
import { i18n } from '@/lib/i18n';
import french from '@/locales/fr/messages.json';
import { replaceRawBody } from '../../../../server/src/bridge-intake.ts';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { joinQuickChangesIntoOneUndoStep, readUndoManager } from '../editor-rig.test-helper';
import { buildSeededPatternDProvider, fakeClipboard } from '../pattern-d-provider.test-helper';
import { buildPatternDConstructorOptions } from '../TiptapEditor';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import { BubbleMenuBar } from './BubbleMenuBar';

const FORMATTED =
  'Plain **bold** _italic_ <u>underlined</u> ~~struck~~ `code` ==marked== [link](https://example.com) end.';
const CLEARED = 'Plain bold italic underlined struck code marked [link](https://example.com) end.';
const CLEAR_KEYS = '{ControlOrMeta>}{Alt>}\\{/Alt}{/ControlOrMeta}';
const UNDO_KEYS = '{ControlOrMeta>}z{/ControlOrMeta}';

function openEditor(markdown: string): Editor {
  const seeded = buildSeededPatternDProvider('clear-formatting', (doc) =>
    replaceRawBody(doc, `${markdown}\n`),
  );
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider: seeded.provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  editor.mount(host);
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    seeded.cleanup();
  });
  return editor;
}

function rangeOf(editor: Editor, text: string): { from: number; to: number } {
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    const index = node.isText ? (node.text ?? '').indexOf(text) : -1;
    if (from === -1 && index !== -1) from = pos + index;
  });
  if (from === -1) throw new Error(`"${text}" is not in the page`);
  return { from, to: from + text.length };
}

async function select(editor: Editor, range: number | { from: number; to: number }): Promise<void> {
  editor.chain().focus().setTextSelection(range).run();
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
}

async function selectFirstParagraph(editor: Editor): Promise<void> {
  const paragraph = editor.state.doc.firstChild;
  if (paragraph === null) throw new Error('The page is empty');
  await select(editor, { from: 1, to: paragraph.nodeSize - 1 });
}

async function selectBlockAt(editor: Editor, position: number): Promise<void> {
  editor.chain().focus().setNodeSelection(position).run();
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
}

const markdownOf = (editor: Editor): string =>
  getSharedMarkdownManager().serialize(editor.getJSON()).trim();

function commentedText(editor: Editor): string {
  let text = '';
  editor.state.doc.descendants((node) => {
    if (node.marks.some((mark) => mark.type.name === COMMENT_THREAD_MARK_NAME)) text += node.text;
  });
  return text;
}

interface KeyboardLayout {
  switchTo(backslashKeys: readonly string[]): void;
  hangReads(): void;
}

function useKeyboardLayout(backslashKeys: readonly string[] | null): KeyboardLayout {
  let layout = new Map((backslashKeys ?? []).map((code) => [code, '\\']));
  let readsHang = false;
  Object.defineProperty(navigator, 'keyboard', {
    configurable: true,
    value:
      backslashKeys === null
        ? undefined
        : {
            getLayoutMap: () => (readsHang ? new Promise(() => {}) : Promise.resolve(layout)),
          },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(navigator, 'keyboard');
  });
  return {
    switchTo: (codes) => {
      layout = new Map(codes.map((code) => [code, '\\']));
    },
    hangReads: () => {
      readsHang = true;
    },
  };
}

async function returnToWindow(): Promise<void> {
  window.dispatchEvent(new FocusEvent('focus'));
  await Promise.resolve();
}

async function pressOption(): Promise<void> {
  window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, key: 'Alt', code: 'AltLeft' }));
  await Promise.resolve();
}

async function pressChord(
  editor: Editor,
  key: Pick<KeyboardEventInit, 'key' | 'code' | 'modifierAltGraph'>,
): Promise<boolean> {
  const held = { bubbles: true, cancelable: true, ctrlKey: !isMacOS(), metaKey: isMacOS() };
  await pressOption();
  const chord = new KeyboardEvent('keydown', { ...held, altKey: true, ...key });
  return !editor.view.dom.dispatchEvent(chord);
}

test('Firefox, which reports Option as AltGraph and has no layout map, clears formatting with Command+Option+Backslash', async () => {
  useKeyboardLayout(null);
  const editor = openEditor(FORMATTED);
  await selectFirstParagraph(editor);

  const typesNothing = await pressChord(editor, {
    key: '«',
    code: 'Backslash',
    modifierAltGraph: true,
  });

  expect(typesNothing).toBe(true);
  expect(markdownOf(editor)).toBe(CLEARED);
});

const toolbar = page.getByTestId('bubble-menu-bar');

function openWithToolbar(markdown: string): Editor {
  const editor = openEditor(markdown);
  renderWithI18n(
    <PageListProvider enabled={false}>
      <EditorContent editor={editor} className="px-4" />
      <BubbleMenuBar editor={editor} />
    </PageListProvider>,
  );
  return editor;
}

async function pressFromKeyboard(name: string): Promise<void> {
  const button = toolbar.getByRole('button', { name, exact: true });
  await expect.element(button).toBeVisible();
  button.element().focus();
  await userEvent.keyboard('{Enter}');
}

test('the toolbar names its formats in the language of the app', async () => {
  i18n.load('fr', french.messages as unknown as Messages);
  i18n.activate('fr');
  onTestFinished(() => i18n.activate('en'));
  const editor = openWithToolbar('One two three');

  await select(editor, rangeOf(editor, 'two'));

  for (const name of ['Gras', 'Italique', 'Souligné', 'Barré', 'Code en ligne', 'Surlignage'])
    await expect.element(toolbar.getByRole('button', { name, exact: true })).toBeVisible();
});

test('Code Block keeps footnote references and comments, and one Undo restores the paragraph', async () => {
  const line = 'Check [[Notes]] and #draft against $x$ here[^Ref].';
  const editor = openWithToolbar(`${line}\n\n[^Ref]: Example`);
  editor
    .chain()
    .setTextSelection({ from: rangeOf(editor, 'against').from, to: rangeOf(editor, 'here').to })
    .setMeta('addToHistory', false)
    .setCommentThread('thread-1')
    .run();
  const original = editor.state.doc;
  await selectFirstParagraph(editor);
  await pressFromKeyboard('Text');
  await page.getByRole('menuitem', { name: 'Code Block' }).click();

  expect(editor.state.doc.child(0).textContent).toBe(line);
  expect(commentedText(editor)).toBe('against $x$ here');
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
  await userEvent.keyboard(UNDO_KEYS);
  expect(editor.state.doc.eq(original)).toBe(true);
});

test('Clear formatting on the toolbar removes every toolbar format from the selection only, keeps its link and comment, and is one Undo step of its own', async () => {
  await page.viewport(1000, 800);
  const editor = openWithToolbar(`${FORMATTED}\n\nNext **paragraph** stays.`);
  const formatted = `${markdownOf(editor)} More.`;
  editor.chain().setTextSelection(rangeOf(editor, 'underlined')).setCommentThread('thread-1').run();
  joinQuickChangesIntoOneUndoStep(editor);
  await select(editor, rangeOf(editor, 'stays.').to);
  await userEvent.keyboard(' More.');
  await selectFirstParagraph(editor);

  await toolbar.getByRole('button', { name: 'Clear formatting', exact: true }).click();

  expect(markdownOf(editor)).toBe(`${CLEARED}\n\nNext **paragraph** stays. More.`);
  expect(commentedText(editor)).toBe('underlined');

  await userEvent.keyboard(UNDO_KEYS);
  expect(markdownOf(editor)).toBe(formatted);
});

test('Command+Option+Backslash clears the same formats as the toolbar, and one Undo brings them back without taking the words typed just before', async () => {
  const editor = openEditor(FORMATTED);
  joinQuickChangesIntoOneUndoStep(editor);
  await select(editor, rangeOf(editor, ' end.').to);
  await userEvent.keyboard(' More.');
  await selectFirstParagraph(editor);

  await userEvent.keyboard(CLEAR_KEYS);
  expect(markdownOf(editor)).toBe(`${CLEARED} More.`);

  await userEvent.keyboard(UNDO_KEYS);
  expect(markdownOf(editor)).toBe(`${FORMATTED} More.`);
});

const chord = (keys: string) => `{ControlOrMeta>}${keys}{/ControlOrMeta}`;

test.each([
  { name: 'Bold', keys: chord('b'), becomes: '**One two three**' },
  { name: 'Strikethrough', keys: chord('{Shift>}x{/Shift}'), becomes: '~~One two three~~' },
  { name: 'Heading 2', keys: chord('{Alt>}2{/Alt}'), becomes: '## One two three' },
  { name: 'Bullet list', keys: chord('{Shift>}8{/Shift}'), becomes: '- One two three' },
])(
  '$name from the keyboard is undone without the words typed just before or after it',
  async ({ keys, becomes }) => {
    const editor = openEditor('One two');
    joinQuickChangesIntoOneUndoStep(editor);
    await select(editor, rangeOf(editor, 'two').to);
    await userEvent.keyboard(' three');
    await selectFirstParagraph(editor);

    await userEvent.keyboard(keys);
    await select(editor, rangeOf(editor, 'three').to);
    await userEvent.keyboard(' four');
    expect(markdownOf(editor)).toBe(becomes.replace('three', 'three four'));

    const undone: string[] = [];
    for (let step = 0; step < 3; step += 1) {
      await userEvent.keyboard(UNDO_KEYS);
      undone.push(markdownOf(editor));
    }
    expect(undone).toEqual([becomes, 'One two three', 'One two']);
  },
);

test('text deleted by one Command or Ctrl Backspace after another comes back in one Undo', async () => {
  const editor = openEditor('One two\n\nthree four five');
  joinQuickChangesIntoOneUndoStep(editor);
  await select(editor, rangeOf(editor, 'five').to);

  await userEvent.keyboard(chord('{Backspace}{Backspace}{Backspace}'));
  expect(editor.getText()).not.toContain('four');
  await userEvent.keyboard(UNDO_KEYS);

  expect(markdownOf(editor)).toBe('One two\n\nthree four five');
});

test('at a caret, Command+Option+Backslash turns off every format for the next typed text', async () => {
  const editor = openEditor('Plain ***both*** end.');
  await select(editor, rangeOf(editor, 'th').from);

  await userEvent.keyboard(CLEAR_KEYS);
  await userEvent.keyboard('X');

  const runs: [string, string[]][] = [];
  editor.state.doc.firstChild?.forEach((run) => {
    runs.push([run.text ?? '', run.marks.map((mark) => mark.type.name).sort()]);
  });
  expect(runs).toEqual([
    ['Plain ', []],
    ['bo', ['emphasis', 'strong']],
    ['X', []],
    ['th', ['emphasis', 'strong']],
    [' end.', []],
  ]);
});

const BRITISH_PC = ['Backquote'];
const US = ['Backslash'];

test('Command+Option+Backslash follows a British PC layout, where Option turns the backslash key into a dead key', async () => {
  useKeyboardLayout(BRITISH_PC);
  const editor = openEditor(FORMATTED);
  await pressOption();
  await selectFirstParagraph(editor);

  const typesNothing = await pressChord(editor, { key: 'Dead', code: 'Backquote' });

  expect(typesNothing).toBe(true);
  expect(markdownOf(editor)).toBe(CLEARED);
});

test.each([
  {
    where: 'inside the window',
    switchLayout: async (layout: KeyboardLayout) => layout.switchTo(US),
  },
  {
    where: 'in another app, even when the read at the Option key is slow',
    switchLayout: async (layout: KeyboardLayout) => {
      layout.switchTo(US);
      await returnToWindow();
      layout.hangReads();
    },
  },
])(
  'after a layout switch $where, the first Command+Option+Backslash uses the new layout',
  async ({ switchLayout }) => {
    const layout = useKeyboardLayout(BRITISH_PC);
    const editor = openEditor(FORMATTED);
    await pressOption();
    await selectFirstParagraph(editor);

    await switchLayout(layout);
    const typesNothing = await pressChord(editor, { key: '«', code: 'Backslash' });

    expect(typesNothing).toBe(true);
    expect(markdownOf(editor)).toBe(CLEARED);
  },
);

test('a key that types a backslash only with AltGr, as on a German layout, types it and does not clear formatting', async () => {
  useKeyboardLayout([]);
  const editor = openEditor(FORMATTED);
  await pressOption();
  await selectFirstParagraph(editor);

  const typesNothing = await pressChord(editor, {
    key: '\\',
    code: 'Minus',
    modifierAltGraph: true,
  });

  expect(typesNothing).toBe(false);
  expect(markdownOf(editor)).toBe(FORMATTED);
});

test('the toolbar names a heading that is marked up to the start of the next line', async () => {
  const editor = openWithToolbar('## One\n\ntwo');
  await select(editor, { from: rangeOf(editor, 'One').from, to: rangeOf(editor, 'two').from });
  await expect.element(toolbar.getByRole('button', { name: 'Heading 2' })).toBeVisible();
});

test('the toolbar names a task that is marked up to the empty line below its list', async () => {
  const editor = openWithToolbar('- [ ] One');
  const end = editor.state.doc.content.size;
  editor.commands.insertContentAt(end, { type: 'paragraph' });
  await select(editor, { from: rangeOf(editor, 'One').from, to: end + 1 });
  await expect.element(toolbar.getByRole('button', { name: 'Task List' })).toBeVisible();
});

describe('from the keyboard, the toolbar', () => {
  test('keeps the text and its selection through Tab, the block menu, arrow keys and Escape', async () => {
    const editor = openWithToolbar('One two three');
    const undoSteps = () => readUndoManager(editor)?.undoStack.length;
    const word = rangeOf(editor, 'two');
    await select(editor, word);
    const block = toolbar.getByRole('button', { name: 'Text', exact: true });
    await expect.element(block).toBeVisible();
    await userEvent.tab();
    await expect.element(block).toHaveFocus();
    await userEvent.tab({ shift: true });
    await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
    await userEvent.tab();
    await expect.element(block).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(page.getByRole('menuitem', { name: 'Text', exact: true })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(block).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    await expect.element(toolbar.getByRole('button', { name: 'Italic' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
    expect(editor.state.selection).toMatchObject(word);
    expect(markdownOf(editor)).toBe('One two three');
    expect(undoSteps()).toBe(0);
    await userEvent.tab();
    await expect.element(toolbar.getByRole('button', { name: 'Italic' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(markdownOf(editor)).toBe('One *two* three');
    expect(undoSteps()).toBe(1);
    await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
    expect(editor.state.selection).toMatchObject(word);
    await userEvent.keyboard('{ArrowRight}');
    await userEvent.tab();
    await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
  });

  test.each([
    { where: 'the first item of a list', markdown: '- One\n- two', from: 'One', to: 'One' },
    {
      where: 'an item that is already indented',
      markdown: '- One\n  - two',
      from: 'two',
      to: 'two',
    },
    {
      where: 'a paragraph and the list after it',
      markdown: 'One\n\n- two',
      from: 'One',
      to: 'two',
    },
    {
      where: 'a table between two paragraphs',
      markdown: 'One\n\n| two | three |\n| --- | --- |\n| four | five |\n\nsix',
      from: 'One',
      to: 'six',
    },
    {
      where: 'a paragraph and the code after it',
      markdown: 'One\n\n```\ntwo\n```',
      from: 'One',
      to: 'two',
    },
  ])('leaves Tab to the text when the selection holds $where', async ({ markdown, from, to }) => {
    const editor = openWithToolbar(markdown);
    const before = markdownOf(editor);
    const selected = { from: rangeOf(editor, from).from, to: rangeOf(editor, to).to };
    await select(editor, selected);
    await expect.element(toolbar.getByRole('button', { name: 'Bold', exact: true })).toBeVisible();

    await userEvent.tab();

    await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
    expect(editor.state.selection).toMatchObject(selected);
    expect(markdownOf(editor)).toBe(before);
  });

  test('keeps the arrow keys in the link field and reaches Apply with Tab', async () => {
    const clipboard = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('');
    onTestFinished(() => clipboard.mockRestore());
    const editor = openWithToolbar('One two three');
    await select(editor, rangeOf(editor, 'two'));
    await pressFromKeyboard('Insert link');
    const field = toolbar.getByRole('combobox', { name: 'Link URL' });
    await expect.element(field).toHaveFocus();

    await userEvent.keyboard('hps://example.om{ArrowRight}');
    await expect.element(field).toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}c{Home}{ArrowLeft}');
    await expect.element(field).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}tt');
    await userEvent.tab();
    await expect.element(toolbar.getByRole('button', { name: 'Apply link' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    expect(markdownOf(editor)).toBe('One [two](https://example.com) three');
  });

  test('closes the link form with Escape on Apply, and the shortcut opens it again', async () => {
    const clipboard = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('');
    onTestFinished(() => clipboard.mockRestore());
    const editor = openWithToolbar('- One\n- two');
    const word = rangeOf(editor, 'One');
    await select(editor, word);
    await expect.element(toolbar.getByRole('button', { name: 'Insert link' })).toBeVisible();
    const field = toolbar.getByRole('combobox', { name: 'Link URL' });
    await userEvent.keyboard(chord('k'));
    await expect.element(field).toHaveFocus();
    await userEvent.keyboard('https://example.com');
    await expect.element(field).toHaveValue('https://example.com');
    await userEvent.tab();
    await expect.element(toolbar.getByRole('button', { name: 'Apply link' })).toHaveFocus();

    await userEvent.keyboard('{Escape}');

    await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
    await expect.element(field).not.toBeInTheDocument();
    expect(editor.state.selection).toMatchObject(word);
    await userEvent.keyboard(chord('k'));
    await expect.element(field).toHaveFocus();
    expect(field.element()).toHaveValue('');
  });

  test('gives each selected word the format of its button', async () => {
    const editor = openWithToolbar('One two three four five six and **seven** and eight');

    for (const [button, word] of [
      ['Bold', 'One'],
      ['Italic', 'two'],
      ['Underline', 'three'],
      ['Strikethrough', 'four'],
      ['Inline code', 'five'],
      ['Highlight', 'six'],
      ['Clear formatting', 'seven'],
      ['Convert selection to footnote', 'eight'],
    ] as const) {
      await select(editor, rangeOf(editor, word));
      await pressFromKeyboard(button);
    }

    await expect
      .poll(() => markdownOf(editor))
      .toBe('**One** *two* <u>three</u> ~~four~~ `five` ==six== and seven and [^1]\n\n[^1]: eight');
  });

  test('the block menu shows and changes the list in a cell inside a task', async () => {
    const source = '- [x] Count\n\n  | Fruit | Grams |\n  | - | - |\n  | Fig | 80 |';
    const editor = openWithToolbar(source);
    await select(editor, rangeOf(editor, 'Fig'));

    await pressFromKeyboard('Text');
    await page.getByRole('menuitem', { name: 'Bullet List' }).click();

    expect(markdownOf(editor)).toBe(source.replace('Fig', '- Fig'));
    await expect.element(toolbar.getByRole('button', { name: 'Bullet List' })).toBeVisible();
  });

  test('turns each paragraph, marked up to the start of the next, into the block its menu item names', async () => {
    const editor = openWithToolbar('One\n\nTwo\n\nThree\n\nFour\n\nFive\n\nSix\n\nLast');

    for (const [item, word, next] of [
      ['Heading 3', 'One', 'Two'],
      ['Bullet List', 'Two', 'Three'],
      ['Quote', 'Three', 'Four'],
      ['Ordered List', 'Four', 'Five'],
      ['Code Block', 'Five', 'Six'],
      ['Task List', 'Six', 'Last'],
    ] as const) {
      await select(editor, { from: rangeOf(editor, word).from, to: rangeOf(editor, next).from });
      await pressFromKeyboard('Text');
      const choice = page.getByRole('menuitem', { name: item });
      await expect.element(choice).toBeVisible();
      await expect.poll(() => page.getByRole('menu').element().matches(':focus-within')).toBe(true);
      await userEvent.keyboard(item);
      await expect.element(choice).toHaveFocus();
      await userEvent.keyboard('{Enter}');
      await expect.element(choice).not.toBeInTheDocument();
    }

    await expect
      .poll(() => markdownOf(editor))
      .toBe('### One\n\n- Two\n\n> Three\n\n1. Four\n\n```\nFive\n```\n\n- [ ] Six\n\nLast');
  });

  test.each([
    { reader: 'any reader', motion: 'no-preference' },
    { reader: 'a reader who asked for less motion, at once', motion: 'reduce' },
  ])(
    'aligns the selected image or video, also an image not chosen yet, for $reader',
    async ({ motion }) => {
      onTestFinished(async () => {
        await cdp().send('Emulation.setEmulatedMedia', { features: [] });
      });
      await cdp().send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: motion }],
      });
      const editor = openWithToolbar(
        '<img src="" />\n\n![A dot](/dot.png)\n\n<video src="/clip.mp4" />',
      );

      let position = 0;
      for (let index = 0; index < 3; index += 1) {
        await selectBlockAt(editor, position);
        await pressFromKeyboard('Align right');
        position += editor.state.doc.child(index).nodeSize;
      }

      await expect
        .poll(() => markdownOf(editor))
        .toBe(
          '<img src="" align="right" />\n\n<img src="/dot.png" alt="A dot" align="right" />\n\n<video src="/clip.mp4" align="right" />',
        );
      if (motion !== 'reduce') return;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      expect(document.querySelector('.ok-video')?.getAnimations()).toEqual([]);
    },
  );

  test('moves between the align buttons, and one is always on, also after a press on it', async () => {
    const editor = openWithToolbar('![A dot](/dot.png)');
    await selectBlockAt(editor, 0);
    const align = (side: string) => toolbar.getByRole('button', { name: `Align ${side}` });
    await expect.element(align('center')).toHaveAttribute('aria-pressed', 'true');

    for (let press = 0; press < 2; press += 1) {
      await align('left').click();
      await expect.element(align('left')).toHaveAttribute('aria-pressed', 'true');
      await expect.element(editor.view.dom).toHaveFocus();
    }
    expect(markdownOf(editor)).toBe('<img src="/dot.png" alt="A dot" align="left" />');

    align('left').element().focus();
    await userEvent.keyboard('{ArrowRight}{Enter}');
    await expect.element(align('center')).toHaveAttribute('aria-pressed', 'true');
    await expect.element(align('left')).toHaveAttribute('aria-pressed', 'false');
  });

  test.each([
    { selection: 'words that already hold a footnote', from: 'One', to: 'two' },
    { selection: 'words in two paragraphs', from: 'two', to: 'three' },
  ])('offers no footnote for $selection', async ({ from, to }) => {
    const editor = openWithToolbar('One[^1] two\n\nthree\n\n[^1]: Note');
    await select(editor, { from: rangeOf(editor, from).from, to: rangeOf(editor, to).to });

    await expect
      .element(toolbar.getByRole('button', { name: 'Convert selection to footnote' }))
      .toBeDisabled();
    renderWithI18n(<Button>After selection</Button>);
    const link = toolbar.getByRole('button', { name: 'Insert link' });
    link.element().focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect
      .element(toolbar.getByRole('button', { name: 'View in source markdown' }))
      .toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}');
    await expect.element(link).toHaveFocus();
    await userEvent.tab();
    await expect.element(page.getByRole('button', { name: 'After selection' })).toHaveFocus();
  });
});
