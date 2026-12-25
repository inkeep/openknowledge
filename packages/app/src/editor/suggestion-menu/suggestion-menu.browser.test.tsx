import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { cleanup } from '@testing-library/react';
import { type Editor, Extension } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { DOCUMENT_SCROLL_HOST_CLASS } from '../document-scrollports';
import { sharedExtensions } from '../extensions/shared';
import { createTriggerMatcher } from '../extensions/suggestion-ime';
import { SuggestionList } from './SuggestionList';
import { type SuggestionLookup, type SuggestionMenuProps, suggestionMenu } from './suggestion-menu';

interface Fruit {
  readonly key: string;
  readonly name: string;
}

const APPLE: Fruit = { key: 'apple', name: 'Apple' };
const PEAR: Fruit = { key: 'pear', name: 'Pear' };

afterEach(() => {
  cleanup();
});

function FruitMenu({
  query: _query,
  loading: _loading,
  notice: _notice,
  ...list
}: SuggestionMenuProps<Fruit>) {
  return <SuggestionList {...list} label="Fruit" renderItem={({ name }) => name} />;
}

type Lookup = (query: string) => SuggestionLookup<Fruit> | Promise<SuggestionLookup<Fruit>>;

async function openField(lookup: Lookup) {
  const picked = vi.fn();
  const fruitMenu = Extension.create({
    name: 'fruitMenu',
    addProseMirrorPlugins() {
      return suggestionMenu<Fruit>({
        editor: this.editor,
        pluginKey: new PluginKey('fruitMenu'),
        label: 'slash-command',
        allowedPrefixes: [' '],
        match: createTriggerMatcher(['!']),
        menu: FruitMenu,
        itemKey: ({ key }) => key,
        open: () => ({ lookup }),
        command: ({ editor, range, props }) => {
          picked(props);
          editor.chain().insertContentAt(range, props.name).run();
        },
      });
    },
  });
  function Field() {
    const editor: Editor = useEditor({
      extensions: [StarterKit, fruitMenu],
      editorProps: { attributes: { role: 'textbox', 'aria-label': 'Note' } },
    });
    return <EditorContent editor={editor} />;
  }
  renderWithI18n(<Field />);
  const field = page.getByRole('textbox', { name: 'Note' });
  await userEvent.click(field);
  return { field, picked };
}

function shown(): string[] {
  return page
    .getByRole('option')
    .elements()
    .map((option) => option.textContent ?? '');
}

const popup = () => document.querySelector('[data-suggestion-popup]');

test('an answer that comes after a newer one is dropped', async () => {
  const late = Promise.withResolvers<SuggestionLookup<Fruit>>();
  await openField((query) => (query === 'a' ? late.promise : { items: [APPLE] }));

  await userEvent.keyboard('!a');
  await userEvent.keyboard('p');
  await expect.poll(shown).toEqual(['Apple']);

  late.resolve({ items: [PEAR] });
  await late.promise;
  await new Promise(requestAnimationFrame);
  expect(shown()).toEqual(['Apple']);
});

test('a menu dismissed with Escape while its items load stays closed when they arrive', async () => {
  const late = Promise.withResolvers<SuggestionLookup<Fruit>>();
  const { field } = await openField(() => late.promise);
  await userEvent.keyboard('!a');
  await expect.poll(popup).not.toBeNull();

  await userEvent.keyboard('{Escape}');
  await expect.poll(popup).toBeNull();
  late.resolve({ items: [APPLE] });
  await late.promise;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  expect(popup()).toBeNull();
  expect(field.element().textContent).toBe('!a');
});

test('items that insert the same thing are offered once, and the arrow keys reach the rest', async () => {
  await openField(() => ({ items: [APPLE, { ...APPLE, name: 'Apple again' }, PEAR] }));

  await userEvent.keyboard('!');
  await expect.poll(shown).toEqual(['Apple', 'Pear']);

  await userEvent.keyboard('{ArrowDown}');
  await expect.element(page.getByRole('option', { selected: true })).toHaveTextContent('Pear');
});

test('the field names an item only after the list is drawn, or Safari never reads it, and none once the menu is closed', async () => {
  const { field } = await openField(() => ({ items: [APPLE, PEAR] }));
  const textbox = field.element();
  const namedAsItWasDrawn: boolean[] = [];
  const drawing = new MutationObserver(() => {
    if (document.querySelector('[role="option"]') === null) return;
    namedAsItWasDrawn.push(textbox.hasAttribute('aria-activedescendant'));
    drawing.disconnect();
  });
  drawing.observe(document.body, { childList: true, subtree: true });
  const named = () => {
    const id = textbox.getAttribute('aria-activedescendant');
    return id === null ? null : document.getElementById(id)?.textContent;
  };

  await userEvent.keyboard('!');
  await expect.poll(named).toBe('Apple');
  expect(namedAsItWasDrawn).toEqual([false]);

  await userEvent.keyboard('{ArrowDown}');
  await expect.poll(named).toBe('Pear');

  await userEvent.keyboard('{Escape}');
  await expect.element(field).not.toHaveAttribute('aria-activedescendant');
  await expect.element(field).not.toHaveAttribute('aria-controls');
});

test('Shift+Enter starts a new line and picks nothing; Enter picks', async () => {
  const { field, picked } = await openField(() => ({ items: [APPLE] }));

  await userEvent.keyboard('!');
  await expect.poll(shown).toEqual(['Apple']);
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  expect(picked).not.toHaveBeenCalled();
  expect(field.element().querySelectorAll('br:not(.ProseMirror-trailingBreak)')).toHaveLength(1);

  await userEvent.keyboard(' !');
  await expect.poll(shown).toEqual(['Apple']);
  await userEvent.keyboard('{Enter}');
  expect(picked).toHaveBeenCalledExactlyOnceWith(APPLE);
});

test('undo takes back the text typed after a pick, then the pick, and leaves what was typed', async () => {
  const { field } = await openField(() => ({ items: [APPLE] }));

  await userEvent.keyboard('!ap');
  await expect.poll(shown).toEqual(['Apple']);
  await userEvent.keyboard('{Enter}');
  await userEvent.keyboard('?');
  const written = () => field.element().textContent;
  await expect.poll(written).toBe('Apple?');

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await expect.poll(written).toBe('Apple');
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await expect.poll(written).toBe('!ap');
  expect(shown()).toEqual([]);
});

async function openNote(markdown: string, caretAfter: string): Promise<HTMLElement> {
  await page.viewport(1000, 800);
  const content = new MarkdownManager({ extensions: sharedExtensions }).parse(markdown);
  let opened: Editor | undefined;
  function Pane() {
    const editor = useEditor({ extensions: sharedExtensions, content });
    opened = editor;
    return (
      <div className={DOCUMENT_SCROLL_HOST_CLASS} style={{ width: 900 }}>
        <EditorContent editor={editor} style={{ maxWidth: 800 }} />
      </div>
    );
  }
  renderWithI18n(<Pane />);
  await expect.poll(() => opened?.view.dom.textContent).toContain(caretAfter);
  const editor = opened as Editor;
  editor.state.doc.descendants((node, pos) => {
    const at = node.text?.indexOf(caretAfter) ?? -1;
    if (at !== -1) editor.commands.setTextSelection(pos + at + caretAfter.length);
  });
  editor.view.focus();
  return editor.view.dom;
}

const COLUMNS = Array.from({ length: 16 }, (_, index) => `Column number ${index + 1}`);
const WIDE_TABLE = [COLUMNS, COLUMNS.map(() => '---'), COLUMNS.map((_, index) => `cell ${index}.`)]
  .map((cells) => `| ${cells.join(' | ')} |`)
  .join('\n');

test('an open list stays under its text when the table around it scrolls sideways, and drops its preview when the page narrows', async () => {
  const note = await openNote(WIDE_TABLE, 'cell 2.');
  await userEvent.keyboard(' /');
  await expect.poll(shown).toContain('Heading 1');
  const list = popup();
  const table = note.querySelector('.tableWrapper');
  const pane = note.closest<HTMLElement>(`.${DOCUMENT_SCROLL_HOST_CLASS}`);
  if (!list || !table || !pane) throw new Error('setup: the list, table or page did not render');
  const listLeft = () => Math.round(list.getBoundingClientRect().left);
  const textLeft = () =>
    Math.round(note.querySelector('[data-decoration-id]')?.getBoundingClientRect().left ?? NaN);
  await document.fonts.ready;
  await expect.poll(listLeft).toBe(textLeft());
  const textBefore = textLeft();

  table.scrollLeft = 120;

  await expect.poll(textLeft).toBe(textBefore - 120);
  await expect.poll(listLeft).toBe(textBefore - 120);

  const preview = list.querySelector('.ok-suggestion-preview');
  if (!preview) throw new Error('setup: the highlighted item has no preview');
  expect(preview).toBeVisible();
  pane.style.width = '450px';

  await expect.poll(() => preview.checkVisibility()).toBe(false);
  expect(list).toBeVisible();
  expect(textLeft()).toBe(textBefore - 120);
});

async function openListInLowPage() {
  const note = await openNote(WIDE_TABLE, 'cell 2.');
  const table = note.querySelector('.tableWrapper');
  const pane = note.closest<HTMLElement>(`.${DOCUMENT_SCROLL_HOST_CLASS}`);
  if (!table || !pane) throw new Error('setup: the table or page did not render');
  pane.style.height = '300px';
  await userEvent.keyboard(' /');
  await expect.poll(shown).toContain('Heading 1');
  await document.fonts.ready;
  const options = page.getByRole('option');
  const left = () => Math.round(options.first().element().getBoundingClientRect().left);
  return {
    options,
    async moveText() {
      const before = left();
      table.scrollLeft = 120;
      await expect.poll(left).toBe(before - 120);
    },
  };
}

test('in a low page the arrow keys keep the highlighted item in view, also while the list follows its text', async () => {
  const { options, moveText } = await openListInLowPage();

  await userEvent.keyboard('{ArrowUp}');
  await expect.element(options.last()).toHaveAttribute('aria-selected', 'true');
  await expect.element(options.last()).toBeInViewport({ ratio: 1 });

  await moveText();
  await expect.element(options.last()).toBeInViewport({ ratio: 1 });
});

test('a list scrolled by hand stays there while it follows its text', async () => {
  const { options, moveText } = await openListInLowPage();
  options.last().element().scrollIntoView({ block: 'nearest' });

  await moveText();

  await expect.element(options.first()).toHaveAttribute('aria-selected', 'true');
  await expect.element(options.last()).toBeInViewport({ ratio: 1 });
});
