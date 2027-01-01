import {
  MarkdownManager,
  PREVIEW_EMBED_STARTERS,
  type PreviewEmbedStarter,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { afterEach, assert, describe, expect, test, vi } from 'vitest';
import { SLASH_ITEM_SOURCES } from '../extensions/shared';
import { buildSlashMenuItems } from '../extensions/slash-command';
import { headlessEditor } from '../headless-editor.test-helper';
import { applySlashCommandItem } from './apply-item';
import {
  _resetPendingAutoOpenForTest,
  consumeAutoOpen,
  getComponentItems,
  selectForAutoOpen,
  setPendingAutoOpen,
} from './component-items';
import { getEmbedStarterItems } from './embed-starter-items';
import type { SlashCommandItem } from './items';

const manager = new MarkdownManager({ extensions: sharedExtensions });

afterEach(() => {
  _resetPendingAutoOpenForTest();
  vi.restoreAllMocks();
});

function editorWithCaretAfter(markdown: string, text: string): Editor {
  const editor = headlessEditor({
    content: manager.parse(markdown),
    extensions: sharedExtensions,
  });
  let end: number | undefined;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === text) end = pos + node.nodeSize;
  });
  assert(end !== undefined, `the page has no text "${text}"`);
  editor.commands.setTextSelection(end);
  return editor;
}

function offered({ state }: Editor, query = ''): SlashCommandItem[] {
  return buildSlashMenuItems({
    sources: [...SLASH_ITEM_SOURCES],
    categoryOrder: ['basic', 'insert', 'content', 'layout', 'media', 'data', 'embed'],
    query,
    state,
  });
}

function pick(editor: Editor, item: SlashCommandItem, typed: string): void {
  const to = editor.state.selection.from;
  applySlashCommandItem({ editor, item, range: { from: to - typed.length, to } });
}

const labels = (items: readonly SlashCommandItem[]) => items.map(({ label }) => label);

describe('what the slash menu offers', () => {
  const page = () => editorWithCaretAfter('Notes', 'Notes');

  test('finds commands by their label, their name or another word for them, whatever the case, the block of that name and its group first', () => {
    const queries = ['h1', 'HEADING', 'bulletList', 'toggle', 'embed', ':', 'nothing like this'];

    expect(
      Object.fromEntries(queries.map((query) => [query, labels(offered(page(), query))])),
    ).toEqual({
      h1: ['Heading 1'],
      HEADING: [1, 2, 3, 4, 5, 6].map((level) => `Heading ${level}`),
      bulletList: ['Bullet List'],
      toggle: ['Accordion'],
      embed: ['Embed', 'HTML', 'Chart', 'Stat cards', 'Custom SVG', 'Mirror', 'PDF'],
      ':': ['Emoji'],
      'nothing like this': [],
    });
  });

  test.each([
    ['Chart', 'Chart'],
    ['html', 'HTML'],
    ['math', 'Math'],
    ['ordered', 'Ordered List'],
    ['li', 'Bullet List'],
    ['block', 'Code Block'],
    ['note', 'Callout'],
  ])('/%s offers %s first', (query, label) => {
    expect(labels(offered(page(), query))[0]).toBe(label);
  });

  test('offers both spellings of a translated name with the exact one first', () => {
    const items = offered(page())
      .slice(0, 2)
      .map((item, index) => ({
        ...item,
        label: index === 0 ? 'Résumé' : 'Resume',
      }));
    const found = buildSlashMenuItems({
      sources: [() => items],
      categoryOrder: ['basic'],
      query: 'resume',
      state: page().state,
    });
    expect(labels(found)).toEqual(['Resume', 'Résumé']);
  });

  test('/ordered offers the numbered list first where the names of the lists are translated', () => {
    const { state } = page();
    const inSpanish: Record<string, string> = {
      bulletList: 'Lista con viñetas',
      orderedList: 'Lista numerada',
    };
    const items = offered(page()).map((item) => ({
      ...item,
      label: inSpanish[item.name] ?? item.label,
    }));

    const found = buildSlashMenuItems({
      sources: [() => items],
      categoryOrder: ['basic'],
      query: 'ordered',
      state,
    });

    expect(labels(found)[0]).toBe('Lista numerada');
  });

  test('every command says under its preview what it inserts, and no two share a name', () => {
    const commands = offered(page());

    expect(labels(commands.filter(({ preview }) => !preview?.description))).toEqual([]);
    expect(new Set(commands.map(({ name }) => name)).size).toBe(commands.length);
  });

  test.each([
    ['header cell', 'head'],
    ['data cell', 'data'],
  ])('a %s is offered what a cell can hold, no block component and no preview', (_cell, text) => {
    const inCell = labels(offered(editorWithCaretAfter('| head |\n| - |\n| data |\n', text)));

    expect(inCell).toEqual(expect.arrayContaining(['Heading 1', 'Table', 'Link', 'Tag']));
    const elsewhere = labels(offered(page()));
    expect(elsewhere).toEqual(expect.arrayContaining(inCell));
    expect(elsewhere.filter((label) => !inCell.includes(label)).toSorted()).toEqual(
      labels([...getComponentItems(), ...getEmbedStarterItems()]).toSorted(),
    );
  });
  test('a hidden note is offered nothing that writes a block', () => {
    const inNote = labels(
      offered(editorWithCaretAfter('Price. %%ask **Ana** about it%% end.', 'Ana')),
    );

    expect(inNote.join(', ')).toBe(
      'Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6, ' +
        'Bullet List, Ordered List, Task List, Quote, Emoji, Inline Math, Link, Tag',
    );
  });
});

describe('what a slash command writes', () => {
  const OPENS_A_PICKER = ['Emoji', 'File'];

  function starter(id: PreviewEmbedStarter['id']): string {
    const found = PREVIEW_EMBED_STARTERS.find((candidate) => candidate.id === id);
    assert(found);
    return `\`\`\`html preview\n${found.html}\n\`\`\`\n`;
  }

  test('each command puts its own block or text where its name was typed', () => {
    const commands = offered(editorWithCaretAfter('Notes', 'Notes'));
    expect(labels(commands)).toEqual(expect.arrayContaining(OPENS_A_PICKER));
    const written = commands
      .filter(({ label }) => !OPENS_A_PICKER.includes(label))
      .map((item) => {
        const editor = editorWithCaretAfter('## Plans\n\n/typed', '/typed');
        pick(editor, item, '/typed');
        return [item.label, manager.serialize(editor.getJSON()).replace('## Plans\n\n', '')];
      });

    expect(Object.fromEntries(written)).toEqual({
      'Heading 1': '#\n',
      'Heading 2': '##\n',
      'Heading 3': '###\n',
      'Heading 4': '####\n',
      'Heading 5': '#####\n',
      'Heading 6': '######\n',
      'Bullet List': '- \n',
      'Ordered List': '1. \n',
      'Task List': '- [ ] \n',
      Quote: '>\n',
      'Code Block': '```\n\n```\n',
      Table: '|  |  |  |\n| - | - | - |\n|  |  |  |\n|  |  |  |\n',
      Separator: '---\n\n',
      Footnote: '[^1]\n\n[^1]: \n',
      'Inline Math': '$$$$\n',
      Link: '[link]()\n',
      Tag: '#\n',
      Callout: '> [!NOTE]\n',
      Accordion: '<Accordion defaultOpen={false}>\n\n</Accordion>\n',
      Tabs: '<Tabs>\n  <Tab label="Tab 1">\n\n  </Tab>\n\n  <Tab label="Tab 2">\n\n  </Tab>\n</Tabs>\n',
      'Align block': '<div align="center">\n\n\n\n</div>\n',
      Math: '<Math />\n',
      Mermaid: '```mermaid\n\n```\n',
      Mirror: '<Mirror />\n',
      'Mirror Source': '<MirrorSource name="plans">\n\n</MirrorSource>\n',
      Image: '<img src="" />\n',
      Video: '<video src="" />\n',
      Audio: '<audio src="" />\n',
      PDF: '<Pdf src="" />\n',
      Embed: '<Embed src="" />\n',
      Excalidraw: '<Excalidraw />\n',
      HTML: expect.stringMatching(/^```html preview\n[\s\S]*Hello, world![\s\S]*\n```\n$/),
      Chart: starter('chart'),
      'Stat cards': starter('stat-cards'),
      'Custom SVG': starter('custom-svg'),
    });
  });

  test.each([
    ['/callout', '!Note'],
    ['/warning', '!WARNING'],
  ])('%s remains a callout when its marker is already a link label', (typed, label) => {
    const definition = `[${label}]: /notes`;
    const editor = editorWithCaretAfter(`${definition}\n\n${typed}`, typed);
    const command = offered(editor).find(({ label }) => label === 'Callout');
    assert(command);
    pick(editor, command, typed);
    const saved = manager.serialize(editor.getJSON());
    expect(saved).toContain(definition);
    expect(manager.parse(saved).content?.at(-1)?.attrs?.componentName).toBe('Callout');
  });

  test.each([
    ['Bullet List', '- Plans\n'],
    ['Ordered List', '1. Plans\n'],
    ['Task List', '- [ ] Plans\n'],
  ])('%s turns the heading it was typed in into an item', (name, written) => {
    const editor = editorWithCaretAfter('## Plans/typed', 'Plans/typed');
    const command = offered(editor).find(({ label }) => label === name);
    assert(command);

    pick(editor, command, '/typed');

    expect(manager.serialize(editor.getJSON())).toBe(written);
  });

  test.each([
    ['a quote', '> A quote./footnote', 'A quote./footnote', 'blockquote'],
    ['a list', '- An item/footnote', 'An item/footnote', 'list'],
  ])(
    'Footnote puts the note after the last one when %s below it holds the caret',
    (_block, block, text, type) => {
      const editor = editorWithCaretAfter(`Intro.[^1]\n\n[^1]: First note.\n\n${block}\n`, text);
      const footnote = offered(editor).find(({ label }) => label === 'Footnote');
      assert(footnote);

      pick(editor, footnote, '/footnote');

      expect(editor.state.doc.children.map((node) => node.type.name)).toEqual([
        'paragraph',
        'footnoteDefinition',
        'footnoteDefinition',
        type,
      ]);
    },
  );

  test('an update that lands while a command is applied does not push the new block onto another', () => {
    const editor = editorWithCaretAfter('<img src="/prior.png" />\n\n/image', '/image');
    const image = offered(editor).find(({ label }) => label === 'Image');
    assert(image);
    let interrupted = false;
    editor.on('transaction', ({ transaction }) => {
      if (interrupted || !transaction.docChanged) return;
      interrupted = true;
      const { state, dispatch } = editor.view;
      dispatch(state.tr.setSelection(NodeSelection.create(state.doc, 0)));
    });

    pick(editor, image, '/image');

    expect(interrupted).toBe(true);
    expect(manager.serialize(editor.getJSON())).toBe(
      '<img src="/prior.png" />\n\n<img src="" />\n',
    );
  });

  test('a command that fails keeps what it had written, still runs its later steps, and is reported', () => {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    const editor = editorWithCaretAfter('Notes /typed', 'Notes /typed');
    const laterStep = vi.fn();
    const failure = new Error('the command failed');
    const stepFailure = new Error('a later step failed');

    pick(
      editor,
      {
        name: 'failing',
        label: 'Failing',
        icon: () => null,
        category: 'basic',
        command: ({ chain, afterCommit }) => {
          chain().insertContent({ type: 'text', text: 'kept' }).run();
          afterCommit(() => {
            throw stepFailure;
          });
          afterCommit(laterStep);
          throw failure;
        },
      },
      '/typed',
    );

    expect(editor.state.doc.textContent).toBe('Notes kept');
    expect(laterStep).toHaveBeenCalledOnce();
    expect(reported).toHaveBeenCalledWith(expect.any(String), failure);
    expect(reported).toHaveBeenCalledWith(expect.any(String), stepFailure);
  });
});

describe('the block whose properties open by themselves', () => {
  test('is the new one, and only once', () => {
    setPendingAutoOpen(5);

    expect(consumeAutoOpen(6)).toBe(false);
    expect(consumeAutoOpen(5)).toBe(true);
    expect(consumeAutoOpen(5)).toBe(false);
  });

  test('is none in the next page when this one closes first', async () => {
    const closed = editorWithCaretAfter('Notes', 'Notes');
    expect(closed.isDestroyed).toBe(true);
    selectForAutoOpen(closed, 5);
    await new Promise(requestAnimationFrame);

    expect(consumeAutoOpen(5)).toBe(false);
  });
});
