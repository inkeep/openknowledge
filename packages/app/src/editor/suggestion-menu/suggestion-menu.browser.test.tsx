import { cleanup } from '@testing-library/react';
import { type Editor, Extension } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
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

test('items that insert the same thing are offered once, and the arrow keys reach the rest', async () => {
  await openField(() => ({ items: [APPLE, { ...APPLE, name: 'Apple again' }, PEAR] }));

  await userEvent.keyboard('!');
  await expect.poll(shown).toEqual(['Apple', 'Pear']);

  await userEvent.keyboard('{ArrowDown}');
  await expect.element(page.getByRole('option', { selected: true })).toHaveTextContent('Pear');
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
