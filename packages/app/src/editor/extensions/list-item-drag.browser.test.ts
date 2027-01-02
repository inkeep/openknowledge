import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import { Editor, Extension, getSchema, posToDOMRect } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { DragHandlePlugin } from '@tiptap/extension-drag-handle';
import { history, undo } from '@tiptap/pm/history';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { dropPoint } from '@tiptap/pm/transform';
import { EditorView } from '@tiptap/pm/view';
import { BubbleMenu } from '@tiptap/react/menus';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import * as Y from 'yjs';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';
import { imageRequestsDuring } from '../../../tests/foundation/image-requests.test-helper';
import {
  moveHeldPointer,
  movePointerOnto,
  pressPointerOn,
} from '../../../tests/foundation/native-pointer.test-helper';
import { EDITOR_BUBBLE_MENU_KEY } from '../bubble-menu/bubble-menu-key';
import { shouldShowBubbleMenu } from '../bubble-menu/bubble-menu-state';
import {
  markdown as clipboardMarkdown,
  mountClipboardEditor,
} from '../clipboard/clipboard-editor.test-helper';
import { createClipboardHtmlSerializer } from '../clipboard/serialize.ts';
import { documentIndexOf } from '../document-index';
import {
  insertLocal,
  joinQuickChangesIntoOneUndoStep,
  readUndoManager,
  textPosition,
} from '../editor-rig.test-helper';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache';
import { BlockMover } from './block-mover';
import { BlockDragHandle } from './drag-handle.ts';
import { createListItemDragController } from './list-item-drag';

vi.mock('@tiptap/extension-drag-handle', { spy: true });

const schema = getSchema(sharedExtensions);
const markdown = new MarkdownManager({ extensions: sharedExtensions });
const disposers: (() => void)[] = [];

function setup(text: string) {
  const controller = createListItemDragController(() => null);
  const mount = document.createElement('div');
  document.body.appendChild(mount);
  const view = new EditorView(mount, {
    state: EditorState.create({
      doc: schema.nodeFromJSON(markdown.parse(text)),
      plugins: [controller.plugin, history()],
    }),
    handleScrollToSelection: () => true,
  });
  disposers.push(() => {
    controller.destroy();
    view.destroy();
  });
  const position = (textContent: string, type = 'listItem') => {
    let found = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === type && node.textContent === textContent) found = pos;
    });
    if (found < 0) throw new Error(`Missing ${type}: ${textContent}`);
    return found;
  };
  const transfer = new DataTransfer();
  const dragImage = vi.spyOn(transfer, 'setDragImage');
  const start = (textContent: string, type = 'listItem', coordinates: MouseEventInit = {}) => {
    const pos = position(textContent, type);
    const event = new DragEvent('dragstart', {
      bubbles: true,
      ...coordinates,
      dataTransfer: transfer,
    });
    expect(controller.start(event, view, view.state.doc.nodeAt(pos), pos)).toBe(true);
  };
  const drop = (pos: number) => {
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos, inside: -1, affinity: 1 });
    const event = new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
    });
    view.dom.dispatchEvent(event);
  };
  const serialize = () => markdown.serialize(view.state.doc.toJSON());
  const select = (from: number, to: number) =>
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  return { view, position, start, drop, serialize, select, transfer, dragImage, controller };
}

function items(node: PmNode): string[] {
  const result: string[] = [];
  node.forEach((item) => {
    result.push(item.textContent);
  });
  return result;
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
  vi.mocked(DragHandlePlugin).mockClear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('dragging into another page', () => {
  function blockWith(editor: Editor, words: string): Element {
    const block = [...editor.view.dom.querySelectorAll('p, h2')].find((element) =>
      element.textContent.includes(words),
    );
    if (!block) throw new Error(`No block says ${words}`);
    return block;
  }

  async function dragAcross(
    source: string,
    gripName: string,
    {
      target = 'Studio notes.\n\nInstall lights.\n',
      dropOnto,
      documents = [],
      beforeDrag,
      duringDrag,
    }: {
      target?: string;
      dropOnto?: string;
      documents?: readonly Y.Doc[];
      beforeDrag?: (editor: Editor, other: Editor) => void;
      duringDrag?: (editor: Editor, other: Editor) => void;
    } = {},
  ) {
    const first = await mountClipboardEditor(source, 'Field/workshop.md', { shared: documents[0] });
    const second = await mountClipboardEditor(target, 'Review/studio.md', { shared: documents[1] });
    beforeDrag?.(first, second);
    const dataTransfer = new DataTransfer();
    let firstMenu: unknown;
    first.on('transaction', ({ transaction }) => {
      firstMenu = transaction.getMeta(EDITOR_BUBBLE_MENU_KEY) ?? firstMenu;
    });
    const grip = page.getByRole('button', { name: gripName }).first();
    await expect
      .poll(async () => {
        await movePointerOnto(blockWith(first, 'boards'));
        return grip.query();
      })
      .toBeVisible();
    const handle = grip.element();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    handle.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));

    const { bottom, right } = dropOnto
      ? second.view.coordsAtPos(textPosition(second, dropOnto))
      : blockWith(second, 'Install').getBoundingClientRect();
    const place = { bubbles: true, cancelable: true, clientX: right - 1, clientY: bottom - 1 };
    second.view.dom.dispatchEvent(new DragEvent('dragover', { ...place, dataTransfer }));
    duringDrag?.(first, second);
    second.view.dom.dispatchEvent(new DragEvent('drop', { ...place, dataTransfer }));
    handle.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
    vi.advanceTimersByTime(50);
    return {
      first: clipboardMarkdown.serialize(first.getJSON()),
      second: clipboardMarkdown.serialize(second.getJSON()),
      focused: second.view.hasFocus(),
      firstMenu,
    };
  }

  test('a step dropped between numbered steps is counted with them', async () => {
    const { second } = await dragAcross('1. Saw\n2. Cut boards\n', 'Select list item', {
      target: '1. Sweep\n2. Install lights\n3. Lock up\n',
    });

    expect(second).toBe('1. Sweep\n2. Install lights\n3. Cut boards\n4. Lock up\n');
  });

  test('a paragraph dropped between two items keeps its signs, and one types on behind it', async () => {
    let studio: Editor | undefined;
    const source = 'Cut \\_\\_both\\_\\_ boards.\n';
    const { first, second } = await dragAcross(source, 'Select paragraph', {
      target: '- Sweep\n- Install lights\n- Lock up\n',
      beforeDrag(_from, other) {
        studio = other;
      },
    });
    const list = `- Sweep\n- Install lights\n- ${source}- Lock up\n`;
    expect([first, second]).toEqual([source, list]);

    studio?.commands.insertContent(' Then oil them.');
    expect(studio && clipboardMarkdown.serialize(studio.getJSON())).toBe(
      list.replace('boards.', 'boards. Then oil them.'),
    );
  });

  test('a picture brings its address along, and a comment stays with its page', async () => {
    const source = 'Cut the ![Oak][k] boards.\n\nTools.\n\n[k]: oak.png\n';
    let copied: PmNode | undefined;
    const { first, second } = await dragAcross(source, 'Select paragraph', {
      beforeDrag({ state, view }, other) {
        const thread = state.schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId: 'first' });
        view.dispatch(state.tr.addMark(1, 4, thread));
        other.on('update', () => {
          copied = other.state.doc;
        });
      },
    });

    expect(first).toBe(source);
    expect(second).toBe('Studio notes.\n\nInstall lights.\n\nCut the ![Oak](oak.png) boards.\n');
    expect(copied?.textContent).toContain('Cut the');
    expect(JSON.stringify(copied)).not.toContain(COMMENT_THREAD_MARK_NAME);
  });

  test('a picture in a callout brings its address along', async () => {
    const callout = '<Callout type="info">\n  Cut the ![Oak][k] boards.\n</Callout>\n';

    const { second } = await dragAcross(`${callout}\n[k]: oak.png\n`, 'Select Callout');

    expect(second).toBe(
      `Studio notes.\n\nInstall lights.\n\n${callout.replace('[k]', '(oak.png)')}`,
    );
  });

  function listPages(): Y.Doc[] {
    const paths = ['Field/workshop.md', 'Field/Timber.md', 'Review/studio.md'];
    const pages = new Set(paths.map(storedDocumentPath));
    setPageListCache({
      pages,
      folderPaths: new Set(['Field', 'Review']),
      pagesBySlug: new Map(),
      pagesByDocId: new Map([['workshop', 'Field/workshop.md']]),
      documentIndex: documentIndexOf(pages, true),
      scope: brainDirectoryScope(),
      confirmed: true,
    });
    disposers.push(__resetPageListCacheForTests);
    const documents = [new Y.Doc(), new Y.Doc()];
    documents[0].getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'workshop');
    return documents;
  }

  test.each([
    [
      'keeps leading there when dropped above one of the same name',
      'Studio notes.\n\nInstall lights.\n\n## Boards\n',
      'lights',
      '#boards',
    ],
    [
      'leads back to its page when dropped onto one of the same name, which stays first',
      'Studio notes.\n\n## Boards\n',
      'ds',
      '../Field/workshop.md#boards',
    ],
  ])('a link to a heading in the same callout %s', async (_what, target, dropOnto, address) => {
    const callout = '<Callout type="info">\n  ## Boards\n\n  Cut [boards](#boards).\n</Callout>\n';

    const { second } = await dragAcross(callout, 'Select Callout', {
      documents: listPages(),
      target,
      dropOnto,
    });

    const copy = callout.replace('#boards', address);
    const [above, below = ''] = target.split(/(?<=lights\.\n)\n/);
    expect(second).toBe([above, copy, below].filter(Boolean).join('\n'));
  });

  test('links lead where they did, and one Undo takes the copy back and no typing', async () => {
    const documents = listPages();
    let studio: Editor | undefined;
    const type = (text: string) => {
      if (!studio) throw new Error('The receiving page did not mount');
      insertLocal(studio, text, textPosition(studio, 'Studio'));
    };

    const { second } = await dragAcross(
      'Cut [oak](Timber.md) boards to [size](#sizes).\n\n## Sizes\n',
      'Select paragraph',
      {
        documents,
        beforeDrag(_from, other) {
          studio = other;
          joinQuickChangesIntoOneUndoStep(other);
          readUndoManager(other)?.clear();
          type('Old ');
        },
      },
    );
    type('Our ');

    const page = () => studio && clipboardMarkdown.serialize(studio.getJSON());
    const copy = 'Cut [oak](../Field/Timber.md) boards to [size](../Field/workshop.md#sizes).\n';
    expect(second).toBe(`Old Studio notes.\n\nInstall lights.\n\n${copy}`);
    studio?.commands.undo();
    expect(page()).toBe(second);
    studio?.commands.undo();
    expect(page()).toBe('Old Studio notes.\n\nInstall lights.\n');
    studio?.commands.undo();
    expect(page()).toBe('Studio notes.\n\nInstall lights.\n');
  });

  test('the browser hands an item taken by its handle to the other page as a copy, and to its own as a move', async () => {
    const first = await mountClipboardEditor('- Saw\n- Cut boards\n- Sand\n', 'workshop');
    const second = await mountClipboardEditor('Studio notes.\n', 'studio');
    for (const { view } of [first, second])
      if (view.dom.parentElement) view.dom.parentElement.style.paddingInline = '80px';
    const saved = (editor: Editor) => clipboardMarkdown.serialize(editor.getJSON());
    const effects: (string | undefined)[] = [];
    const note = ({ dataTransfer }: DragEvent) => effects.push(dataTransfer?.dropEffect);
    document.addEventListener('dragend', note);
    disposers.push(() => document.removeEventListener('dragend', note));
    const wait = { timeout: 10_000 };
    const drag = async (words: string, onto: Element) => {
      await page.elementLocator(blockWith(first, words)).hover();
      const grip = page.getByRole('button', { name: 'Select list item' }).first();
      await expect.element(grip).toBeVisible();
      const release = await pressPointerOn(grip.element(), 'left', 0, wait);
      const { left, top, width, height } = onto.getBoundingClientRect();
      const ended = effects.length + 1;
      const isOver = vi.fn();
      onto.addEventListener('dragover', isOver);
      await expect
        .poll(async () => {
          await moveHeldPointer({ clientX: left + width / 2, clientY: top + height / 2 });
          return isOver.mock.calls.length;
        }, wait)
        .toBeGreaterThan(0);
      await release(onto);
      await expect.poll(() => effects).toHaveLength(ended);
      await expect.poll(() => document.querySelector('[class*=dropcursor]')).toBeNull();
    };

    await drag('boards', blockWith(second, 'Studio'));
    await drag('boards', blockWith(first, 'Sand'));

    expect({ effects, first: saved(first), second: saved(second) }).toEqual({
      effects: ['copy', 'move'],
      first: '- Saw\n- Sand\n- Cut boards\n',
      second: 'Studio notes.\n\n- Cut boards\n',
    });
  });

  test('a page that somebody changes under the piece does not become the page it comes from', async () => {
    const { second } = await dragAcross('Cut the boards.\n\nTools.\n', 'Select paragraph', {
      duringDrag(_from, other) {
        expect(other.view.dragging).not.toBeNull();
        other.commands.insertContentAt(1, 'New ');
        other.view.dom.dispatchEvent(new DragEvent('dragleave', { bubbles: true }));
        expect(other.view.dragging).toBeNull();
      },
    });

    expect(second).toBe('New Studio notes.\n\nInstall lights.\n\nCut the boards.\n');
  });

  test('deleting the item during the drag cancels the copy into the other page', async () => {
    const { first, second } = await dragAcross(
      '- screws\n- boards\n- nails\n',
      'Select list item',
      {
        duringDrag(editor) {
          editor.commands.deleteSelection();
        },
      },
    );
    expect(first).toBe('- screws\n- nails\n');
    expect(second).toBe('Studio notes.\n\nInstall lights.\n');
  });

  test.each([
    ['a paragraph', 'Cut [oak boards](Timber.md) to size.', 'Select paragraph'],
    ['a heading', '## Oak boards', 'Select heading'],
    ['a to-do', '- [x] Sand [both boards](Timber.md)', 'Select list item'],
    [
      'a paragraph whose links are named like addresses',
      'Cut [example.com](https://example.com/pricing) boards, see [Map.md](Map.md).',
      'Select paragraph',
    ],
  ])('%s taken by its handle arrives whole and stays where it was', async (_kind, block, grip) => {
    const source = `Materials.\n\n${block}\n\nTools.\n`;

    const { first, second, focused, firstMenu } = await dragAcross(source, grip);

    expect(focused).toBe(true);
    expect(firstMenu).toBe('hide');

    expect(first).toBe(source);
    expect(second).toBe(`Studio notes.\n\nInstall lights.\n\n${block}\n`);
  });
});

describe('list item dragging', () => {
  test.each([
    [
      '- [x] Paint\n- [ ] Hang\n\nFrame\n',
      'Hang',
      'start',
      '- [x] Paint\n- [ ] Frame\n- [ ] Hang\n',
    ],
    ['Frame\n\n5. Paint\n6. Hang\n', 'Paint', 'end', '5. Paint\n6. Frame\n7. Hang\n'],
    ['Frame\n\n1. Paint\n1. Hang\n', 'Paint', 'end', '1. Paint\n1. Frame\n1. Hang\n'],
    ['- Paint\n- Hang\n\n[[Frame]]\n', 'Hang', 'start', '- Paint\n- [[Frame]]\n- Hang\n'],
    [
      '- [ ] Paint\n  - [x] Prime\n- [ ] Hang\n\nFrame\n',
      'Prime',
      'end',
      '- [ ] Paint\n  - [x] Prime\n  - [ ] Frame\n- [ ] Hang\n',
    ],
    ['- Paint\n\n  Twice\n\nFrame\n', 'Paint', 'end', '- Paint\n\n  Frame\n\n  Twice\n'],
    ['- [x] Paint\n\nFrame\n', 'Paint', 'start', 'Frame\n\n- [x] Paint\n'],
    [
      'Frame\n\n- Hang\n  - [x] Nail\n\nDone\n',
      'Nail',
      'end',
      '- Hang\n  - [x] Nail\n\nFrame\n\nDone\n',
    ],
  ] as const)(
    'a paragraph dropped on a list is an item between two items and a paragraph at its ends (#%#)',
    async (source, row, place, expected) => {
      const editor = await mountClipboardEditor(source, 'gallery.md', { shared: new Y.Doc() });
      const { view } = editor;
      const { doc } = view.state;
      const pos = source.startsWith('Frame')
        ? 0
        : doc.content.size - (doc.lastChild?.nodeSize ?? 0);
      const paragraph = NodeSelection.create(doc, pos);
      view.dispatch(view.state.tr.setSelection(paragraph));
      view.dragging = { slice: paragraph.content(), move: true };
      const from = textPosition(editor, row);
      const { left, right, top, bottom } = posToDOMRect(view, from, from + row.length);
      view.dom.dispatchEvent(
        new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          clientX: place === 'start' ? left + 1 : right - 1,
          clientY: (top + bottom) / 2,
          dataTransfer: new DataTransfer(),
        }),
      );
      expect(clipboardMarkdown.serialize(editor.getJSON())).toBe(expected);
      editor.commands.undo();
      expect(clipboardMarkdown.serialize(editor.getJSON())).toBe(source);
    },
  );

  test('dragging an item by its handle asks only for the shown address of its image and exports the written one', async () => {
    const written = './assets/dragged.svg';
    const shown = '/journal/assets/dragged.svg';
    const dataTransfer = new DataTransfer();

    const requested = await imageRequestsDuring({ written, shown }, async () => {
      await mountClipboardEditor(`- Alpha ![Plan](${written})\n`, 'journal/today');
      const image = page.getByRole('img', { name: 'Plan' });
      await expect.element(image).toHaveProperty('naturalWidth', 8);
      await image.hover();
      const grip = page.getByRole('button', { name: 'Select list item' });
      await expect.element(grip).toBeVisible();
      grip.element().dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
    });

    expect(requested).toEqual([shown]);
    expect(dataTransfer.getData('text/html')).toContain(`src="${written}"`);
  });

  test('exports whole selected items with slice boundaries for a different editor', () => {
    const source = setup('- Alpha\n- Bravo %%private note%%\n- Charlie\n- Delta\n');
    const destination = setup('Before\n\nAfter\n');
    const clipboard = createClipboardHtmlSerializer({ mdManager: markdown });
    clipboard.setView(source.view);
    source.view.setProps({ clipboardSerializer: clipboard.serializer });
    source.select(source.position('Bravo private note') + 4, source.position('Charlie') + 5);
    const originalSelection = source.view.state.selection;
    source.start('Bravo private note');
    expect(source.view.state.selection).toEqual(originalSelection);
    const html = source.transfer.getData('text/html');
    expect(html).toContain('data-pm-slice="1 1 []"');
    expect(html).toContain('Bravo');
    expect(html).toContain('Charlie');
    expect(html).not.toContain('private note');
    expect(html).not.toContain('Alpha');
    vi.spyOn(destination.view, 'posAtCoords').mockReturnValue({
      pos: destination.position('After', 'paragraph'),
      inside: -1,
      affinity: 1,
    });
    const event = new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      dataTransfer: source.transfer,
    });
    destination.view.dom.dispatchEvent(event);
    destination.view.state.doc.check();
    expect(destination.serialize()).toBe('Before\n\n- Bravo\n- Charlie\n\nAfter\n');
    expect(source.serialize()).toBe('- Alpha\n- Bravo %%private note%%\n- Charlie\n- Delta\n');
  });

  test.each([
    [
      'above the first point',
      'C',
      'before A',
      'Before\n\n1. C\n2. A\n3. B\n\nBetween\n\n1. X\n2. Y\n',
    ],
    [
      'below the last point',
      'A',
      'behind C',
      'Before\n\n1. B\n2. C\n3. A\n\nBetween\n\n1. X\n2. Y\n',
    ],
    [
      'above another list',
      'B',
      'before X',
      'Before\n\n1. A\n2. C\n\nBetween\n\n1. B\n2. X\n3. Y\n',
    ],
    [
      'beside its own place',
      'A',
      'before A',
      'Before\n\n1. A\n2. B\n3. C\n\nBetween\n\n1. X\n2. Y\n',
    ],
  ])(
    'a point dropped %s of a numbered list counts on with it',
    (_where, moved, place, expected) => {
      const { start, drop, position, serialize } = setup(
        'Before\n\n1. A\n2. B\n3. C\n\nBetween\n\n1. X\n2. Y\n',
      );
      const [side, neighbor] = place.split(' ');
      const at = side === 'before' ? position(neighbor) - 1 : position(neighbor) + 6;

      start(moved);
      drop(at);

      expect(serialize()).toBe(expected);
    },
  );

  test('keeps task previews out of focus navigation and the accessibility tree', () => {
    const { start, dragImage } = setup('- [ ] First\n- [x] Second\n');
    start('Second');
    const preview = dragImage.mock.calls[0][0];
    expect(preview.querySelector('input[type="checkbox"]')).not.toBeNull();
    expect(preview.hasAttribute('inert')).toBe(true);
    expect(preview.getAttribute('aria-hidden')).toBe('true');
  });

  test('preserves a nested bullet marker in the drag preview', () => {
    const { view, start, dragImage } = setup('- Parent\n  - Child\n  - Sibling\n');
    const nestedList = view.dom.querySelector('ul ul');
    if (!(nestedList instanceof HTMLElement)) throw new Error('Nested list must exist');
    nestedList.style.listStyleType = 'circle';
    start('Child');
    const preview = dragImage.mock.calls[0][0];
    expect(preview.querySelector('ul')?.style.listStyleType).toBe('circle');
  });

  test('scrubs comments only from outbound data while internal moves retain them', () => {
    const { view, start, drop, position, transfer, serialize } = setup(
      '- A\n- Visible %%private note%%\n- C\n',
    );
    start('Visible private note');
    expect(transfer.getData('text/plain')).toBe('Visible ');
    const html = transfer.getData('text/html');
    expect(html).toContain('Visible');
    expect(html).not.toContain('private note');
    expect(html).not.toContain('data-comment-mark');
    expect(view.dragging?.slice.content.textBetween(0, view.dragging.slice.content.size)).toContain(
      'private note',
    );
    drop(position('A'));
    expect(serialize()).toBe('- Visible %%private note%%\n- A\n- C\n');
  });

  test('an item of a hidden block moves in the page and carries nothing to other apps', () => {
    const { start, drop, position, transfer, serialize } = setup('%%\n\n- A\n- B\n\n%%\n');
    start('B');
    expect(transfer.getData('text/plain')).toBe('');
    expect(transfer.getData('text/html')).toBe('');
    drop(position('A'));
    expect(serialize()).toBe('%%\n\n- B\n- A\n\n%%\n');
  });

  test('previews just the moved row and anchors its hotspot to that row', () => {
    const { view, position, start, dragImage } = setup('- A\n- B\n- C\n');
    view.dom.style.lineHeight = '30px';
    const list = view.dom.querySelector('ul');
    const item = view.nodeDOM(position('C'));
    if (!list || !(item instanceof HTMLElement)) throw new Error('Expected a mounted list item');
    list.style.cssText = 'position: fixed; left: 100px; top: 100px; width: 500px; margin: 0';
    item.style.cssText = 'position: absolute; top: 60px; margin: 0';
    expect(list.getBoundingClientRect().left).toBe(100);
    expect(item.getBoundingClientRect().top).toBe(160);
    start('C', 'listItem', { clientX: 80, clientY: 171 });
    const preview = dragImage.mock.calls[0][0];
    expect(preview.querySelectorAll('li')).toHaveLength(1);
    expect(preview.textContent).toBe('C');
    expect(preview.getBoundingClientRect().width).toBe(list.getBoundingClientRect().width);
    expect(dragImage).toHaveBeenCalledWith(preview, -20, 11);
  });

  test('applying a speculative transaction leaves the live drag and old state intact', () => {
    const { view, position, start, controller } = setup('- A\n- B\n- C\n');
    start('B');
    const initial = controller.plugin.getState(view.state);
    const dragging = view.dragging;
    const previewCount = document.body.childElementCount;
    const next = view.state.apply(view.state.tr.deleteRange(position('B'), position('C')));
    expect(controller.plugin.getState(next)).toEqual({ status: 'canceled' });
    expect(controller.plugin.getState(view.state)).toBe(initial);
    expect(initial?.status).toBe('active');
    expect(view.dragging).toBe(dragging);
    expect(document.body.childElementCount).toBe(previewCount);
    view.updateState(next);
    expect(view.dragging).toBeNull();
    expect(document.body.childElementCount).toBe(previewCount - 1);
  });

  test('cleans up a failed drag image and permits the next drag', () => {
    const { view, start, dragImage, controller, drop, position } = setup('- A\n- B\n- C\n');
    dragImage.mockImplementationOnce(() => {
      throw new Error('drag image failed');
    });
    expect(() => start('B')).toThrow('drag image failed');
    expect(document.body.childElementCount).toBe(1);
    expect(view.dragging).toBeNull();
    expect(controller.plugin.getState(view.state)).toEqual({ status: 'idle' });
    start('C');
    drop(position('B'));
    expect(items(view.state.doc.child(0))).toEqual(['A', 'C', 'B']);
  });

  test('cleans up a failed drop dispatch without retaining an active drag', () => {
    const { view, start, position, controller } = setup('- A\n- B\n- C\n');
    start('C');
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: position('B'), inside: -1, affinity: 1 });
    vi.spyOn(view, 'dispatch').mockImplementationOnce(() => {
      throw new Error('drop dispatch failed');
    });
    const event = new DragEvent('drop', { cancelable: true });
    expect(() =>
      controller.plugin.props.handleDOMEvents?.drop?.call(controller.plugin, view, event),
    ).toThrow('drop dispatch failed');
    expect(document.body.childElementCount).toBe(1);
    expect(view.dragging).toBeNull();
    expect(controller.plugin.getState(view.state)).toEqual({ status: 'idle' });
  });

  test('ends the cancellation tombstone on dragend before a later external drop', () => {
    const { view, position, start, controller } = setup('- A\n- B\n- C\n');
    start('B');
    view.dispatch(view.state.tr.deleteRange(position('B'), position('C')));
    view.dispatch(view.state.tr.insertText('Updated ', position('A') + 2));
    expect(view.dragging).toBeNull();
    expect(controller.plugin.getState(view.state)).toEqual({ status: 'canceled' });
    document.dispatchEvent(new Event('dragend'));
    const event = new DragEvent('drop', { cancelable: true });
    expect(
      controller.plugin.props.handleDOMEvents?.drop?.call(controller.plugin, view, event),
    ).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  test.each([
    ['bullet', '- A\n- B\n- C\n'],
    ['ordered', '1. A\n2. B\n3. C\n'],
    ['task', '- [ ] A\n- [x] B\n- [ ] C\n'],
  ])('reorders one %s item and undo restores it in one step', (_kind, input) => {
    const { view, start, drop, position } = setup(input);
    const before = view.state.doc;
    start('C');
    drop(position('B'));
    expect(items(view.state.doc.child(0))).toEqual(['A', 'C', 'B']);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.eq(before)).toBe(true);
  });

  test('persists sequential ordinals after reorder and preserves unrelated source numbering', () => {
    const { start, drop, position, serialize } = setup('1. A\n2. B\n3. C\n\nBreak\n\n7. X\n9. Y\n');
    start('C');
    drop(position('B'));
    expect(serialize()).toContain('1. A\n2. C\n3. B');
    expect(serialize()).toContain('7. X\n9. Y');
  });

  test('moves selected items together', () => {
    const { view, select, position, start, drop } = setup('- A\n- B\n- C\n- D\n');
    select(position('B') + 2, position('C') + 3);
    start('B');
    drop(position('A'));
    expect(items(view.state.doc.child(0))).toEqual(['B', 'C', 'A', 'D']);
  });

  test('ignores a selection that does not cover the hovered item', () => {
    const { view, select, position, start, drop } = setup('- A\n- B\n- C\n- D\n');
    select(position('A') + 2, position('B') + 3);
    start('D');
    drop(position('C'));
    expect(items(view.state.doc.child(0))).toEqual(['A', 'B', 'D', 'C']);
  });

  test.each([
    ['ordered', '4. A\n5. B\n6. C\n', true, null],
    ['task', '- [ ] A\n- [x] B\n- [ ] C\n', false, true],
  ])('preserves %s list kind and item state outside its list', (_kind, input, ordered, checked) => {
    const { view, start, drop, position } = setup(`${input}\nGap\n\nEnd\n`);
    start('B');
    drop(position('End', 'paragraph'));
    const moved = view.state.doc.child(2);
    expect(moved.type.name).toBe('list');
    expect(moved.attrs.ordered).toBe(ordered);
    expect(moved.firstChild?.attrs.checked).toBe(checked);
    expect(items(moved)).toEqual(['B']);
    expect(items(view.state.doc.child(0))).toEqual(['A', 'C']);
  });

  test('moves a whole selected list as one block', () => {
    const { view, start, drop, position, select } = setup('- A\n- B\n- C\n\nGap\n\nEnd\n');
    select(position('A') + 2, position('C') + 3);
    start('B');
    drop(position('End', 'paragraph'));
    expect(view.state.doc.firstChild?.textContent).toBe('Gap');
    expect(items(view.state.doc.child(1))).toEqual(['A', 'B', 'C']);
  });

  test('moves a selected list and adjacent paragraph together', () => {
    const { view, start, drop, position, select } = setup('- A\n- B\n\nIncluded\n\nGap\n\nEnd\n');
    select(position('A') + 2, position('Included', 'paragraph') + 4);
    start('A');
    drop(position('End', 'paragraph'));
    expect(view.state.doc.firstChild?.textContent).toBe('Gap');
    expect(items(view.state.doc.child(1))).toEqual(['A', 'B']);
    expect(view.state.doc.child(2).textContent).toBe('Included');
  });

  test.each([
    ['Gamma', 'listItem'],
    ['Included', 'paragraph'],
  ])(
    'moves only trailing selected items with the following paragraph using the %s grip',
    (gripText, gripType) => {
      const { view, start, drop, position, select } = setup(
        '1. Alpha\n2. Beta\n3. Gamma\n\nIncluded\n\nGap\n\nEnd\n',
      );
      select(position('Gamma') + 2, position('Included', 'paragraph') + 4);
      start(gripText, gripType);
      drop(position('End', 'paragraph'));
      expect(items(view.state.doc.child(0))).toEqual(['Alpha', 'Beta']);
      expect(view.state.doc.child(1).textContent).toBe('Gap');
      expect(items(view.state.doc.child(2))).toEqual(['Gamma']);
      expect(view.state.doc.child(3).textContent).toBe('Included');
    },
  );

  test('moves a selected paragraph and only the leading selected items of the following list', () => {
    const { view, start, drop, position, select } = setup(
      'Included\n\n1. Alpha\n2. Beta\n3. Gamma\n\nGap\n\nEnd\n',
    );
    select(position('Included', 'paragraph') + 2, position('Beta') + 4);
    start('Beta');
    drop(position('End', 'paragraph'));
    expect(items(view.state.doc.child(0))).toEqual(['Gamma']);
    expect(view.state.doc.child(1).textContent).toBe('Gap');
    expect(view.state.doc.child(2).textContent).toBe('Included');
    expect(items(view.state.doc.child(3))).toEqual(['Alpha', 'Beta']);
  });

  test.each([
    [
      'Child',
      'Included',
      'paragraph',
      '- Parent\n\nGap\n\n- Child\n- Sibling\n- Outer\n\nIncluded\n\nEnd\n',
    ],
    [
      'Sibling',
      'Included',
      'paragraph',
      '- Parent\n  - Child\n\nGap\n\n- Sibling\n- Outer\n\nIncluded\n\nEnd\n',
    ],
    [
      'Child',
      'Outer',
      'listItem',
      '- Parent\n\nIncluded\n\nGap\n\n- Child\n- Sibling\n- Outer\n\nEnd\n',
    ],
    [
      'Sibling',
      'Outer',
      'listItem',
      '- Parent\n  - Child\n\nIncluded\n\nGap\n\n- Sibling\n- Outer\n\nEnd\n',
    ],
  ])(
    'moves nested mixed selection from %s through %s without invalid wrappers',
    (fromText, toText, toType, expected) => {
      const { view, start, drop, position, select, serialize } = setup(
        '- Parent\n  - Child\n  - Sibling\n- Outer\n\nIncluded\n\nGap\n\nEnd\n',
      );
      select(position(fromText) + 2, position(toText, toType) + 4);
      start(fromText);
      const dragging = view.dragging;
      if (!dragging) throw new Error('Expected active drag');
      dragging.slice.content.forEach((node) => {
        node.check();
      });
      drop(position('End', 'paragraph'));
      expect(() => view.state.doc.check()).not.toThrow();
      const output = serialize();
      for (const token of ['Parent', 'Child', 'Sibling', 'Outer', 'Included', 'Gap', 'End']) {
        expect(output.split(token)).toHaveLength(2);
      }
      expect(output).toBe(expected);
      expect(markdown.serialize(markdown.parse(output))).toBe(expected);
      expect(view.state.doc.child(0).child(0).child(0).textContent).toBe('Parent');
      const movedList = view.state.doc.child(
        view.state.doc.childCount - (toText === 'Included' ? 3 : 2),
      );
      expect(items(movedList)).toEqual(
        fromText === 'Child' ? ['Child', 'Sibling', 'Outer'] : ['Sibling', 'Outer'],
      );
      if (fromText === 'Sibling') {
        expect(view.state.doc.child(0).child(0).lastChild?.textContent).toBe('Child');
      }
    },
  );

  test('moving to its own range is a no-op', () => {
    const { view, start, drop, position } = setup('- A\n- B\n- C\n');
    const before = view.state.doc;
    start('B');
    drop(position('B'));
    expect(view.state.doc.eq(before)).toBe(true);
  });

  test('moves nested children with their parent item', () => {
    const { view, start, drop, position } = setup('- A\n  - Child\n- B\n- C\n');
    start('AChild');
    drop(position('C') + view.state.doc.child(0).child(2).nodeSize);
    expect(items(view.state.doc.child(0))).toEqual(['B', 'C', 'AChild']);
    expect(view.state.doc.firstChild?.lastChild?.lastChild?.type.name).toBe('list');
  });

  test('moving the only item removes its empty source list without touching unrelated ordinals', () => {
    const { view, start, drop, position, serialize } = setup(
      '1. A\n\nSeparator\n\n7. X\n9. Y\n\nGap\n\nEnd\n',
    );
    start('A');
    drop(position('End', 'paragraph'));
    expect(items(view.state.doc.child(1))).toEqual(['X', 'Y']);
    expect(serialize()).toContain('7. X\n9. Y');
  });

  test('normalizes both ordered lists when moving between them', () => {
    const { view, start, drop, position, serialize } = setup(
      '1. A\n2. B\n3. C\n\nGap\n\n5. X\n6. Y\n',
    );
    start('B');
    drop(position('Y'));
    expect(items(view.state.doc.child(0))).toEqual(['A', 'C']);
    expect(items(view.state.doc.child(2))).toEqual(['X', 'B', 'Y']);
    expect(serialize()).toContain('1. A\n2. C');
    expect(serialize()).toContain('5. X\n6. B\n7. Y');
  });

  test('moves a nested child independently', () => {
    const { view, start, drop, position } = setup('- A\n  - Child\n  - Sibling\n- B\n- C\n');
    start('Child');
    drop(position('B'));
    expect(items(view.state.doc.child(0))).toEqual(['ASibling', 'Child', 'B', 'C']);
  });

  test('shows a block drop target outside the source list', () => {
    const { view, start, position } = setup('- A\n- B\n- C\n\nOutside\n');
    start('B');
    const dragging = view.dragging;
    if (!dragging) throw new Error('Expected active drag');
    const paragraph = position('Outside', 'paragraph');
    expect(dropPoint(view.state.doc, paragraph + 2, dragging.slice)).toBe(paragraph);
  });

  test('consumes a canceled drag after another edit deletes its source', () => {
    const { view, start, drop, position } = setup('- A\n- B\n- C\n');
    const fallbackDrop = vi.fn(() => false);
    view.setProps({ handleDrop: fallbackDrop });
    start('B');
    expect(document.body.childElementCount).toBe(2);
    view.dispatch(view.state.tr.deleteRange(position('B'), position('C')));
    expect(view.dragging).toBeNull();
    expect(document.body.childElementCount).toBe(1);
    drop(position('A'));
    expect(fallbackDrop).not.toHaveBeenCalled();
    expect(items(view.state.doc.child(0))).toEqual(['A', 'C']);
    start('C');
    drop(position('A'));
    expect(items(view.state.doc.child(0))).toEqual(['C', 'A']);
  });
});

function setupWithPeer(input: string) {
  const docs = [new Y.Doc(), new Y.Doc()];
  const controller = createListItemDragController(() => null);
  const editors = docs.map((doc, index) => {
    const element = document.createElement('div');
    document.body.appendChild(element);
    return new Editor({
      element,
      extensions: [
        ...sharedExtensions,
        BlockMover,
        Collaboration.configure({ document: doc }),
        ...(index === 0
          ? [
              Extension.create({
                name: 'testListDrag',
                addProseMirrorPlugins: () => [controller.plugin],
              }),
            ]
          : []),
      ],
      editorProps: { handleScrollToSelection: () => true },
    });
  });
  const [local, peer] = editors;
  local.on('destroy', controller.destroy);
  local.commands.setContent(markdown.parse(input));
  Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]));
  docs.forEach((doc, index) => {
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'test-peer') Y.applyUpdate(docs[1 - index], update, 'test-peer');
    });
  });
  const undoManager = readUndoManager(local);
  if (!undoManager) throw new Error('Collaboration must provide the production undo manager');
  undoManager.clear();
  undoManager.captureTimeout = 60_000;
  disposers.push(() => {
    for (const editor of editors) editor.destroy();
    for (const doc of docs) doc.destroy();
  });
  const position = (editor: Editor, text: string, type = 'listItem') => {
    let result = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === type && node.textContent === text) result = pos;
    });
    if (result < 0) throw new Error(`Missing ${type}: ${text}`);
    return result;
  };
  const transfer = new DataTransfer();
  const start = (text: string) => {
    const pos = position(local, text);
    const event = new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer });
    expect(controller.start(event, local.view, local.state.doc.nodeAt(pos), pos)).toBe(true);
  };
  const drop = (text: string, type = 'listItem') => {
    vi.spyOn(local.view, 'posAtCoords').mockReturnValue({
      pos: position(local, text, type),
      inside: -1,
      affinity: 1,
    });
    const event = new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
    });
    local.view.dom.dispatchEvent(event);
  };
  const expectConverged = (expected: string) => {
    expect(markdown.serialize(local.getJSON())).toBe(expected);
    expect(peer.getJSON()).toEqual(local.getJSON());
  };
  return { local, peer, position, start, drop, undoManager, expectConverged, controller };
}

describe('list dragging with the production collaboration binding', () => {
  test('cancels the drag without losing a peer edit when its binding mapping is incomplete', () => {
    const { local, peer, position, start, expectConverged } = setupWithPeer('- A\n- B\n- C\n');
    start('C');
    const sync = ySyncPluginKey.getState(local.state);
    const list = sync.type.get(0);
    if (!(list instanceof Y.XmlElement)) throw new Error('Expected a shared list');
    const item = list.get(0);
    if (!(item instanceof Y.XmlElement)) throw new Error('Expected a shared list item');
    const mapped = sync.binding.mapping.get(item);
    if (!mapped) throw new Error('Expected an existing node mapping');
    const dispatch = local.view.dispatch.bind(local.view);
    vi.spyOn(local.view, 'dispatch').mockImplementation((tr) => {
      if (!tr.docChanged || !tr.getMeta(ySyncPluginKey)) return dispatch(tr);
      sync.binding.mapping.delete(item);
      try {
        dispatch(tr);
      } finally {
        sync.binding.mapping.set(item, mapped);
      }
    });
    expect(local.view.dragging).not.toBeNull();
    expect(document.querySelector('[inert][aria-hidden="true"]')).not.toBeNull();
    peer.view.dispatch(peer.state.tr.insertText(' edited', position(peer, 'B') + 3));
    expectConverged('- A\n- B edited\n- C\n');
    expect(local.view.dragging).toBeNull();
    expect(document.querySelector('[inert][aria-hidden="true"]')).toBeNull();
  });

  test('cancels a mixed selection when an affected-list anchor no longer resolves', () => {
    const { local, peer, position, start, drop, expectConverged, controller } = setupWithPeer(
      '1. A\n2. B\n3. C\n\nSelected\n\nDestination\n',
    );
    local.view.dispatch(
      local.state.tr.setSelection(
        TextSelection.create(
          local.state.doc,
          position(local, 'C') + 2,
          position(local, 'Selected', 'paragraph') + 5,
        ),
      ),
    );
    start('C');
    const active = controller.plugin.getState(local.state);
    if (active?.status !== 'active' || !active.relative) throw new Error('Expected active anchors');
    expect(active.range.listPos).toBeNull();
    expect(active.relative.lists).toHaveLength(1);
    const sync = ySyncPluginKey.getState(local.state);
    const detached = sync.doc.getXmlFragment('invalidated-drag-anchor');
    const element = new Y.XmlElement('list');
    detached.push([element]);
    const invalidated = Y.createRelativePositionFromTypeIndex(element, 0);
    detached.delete(0, 1);
    active.relative.lists[0] = invalidated;
    expect(local.view.dragging).not.toBeNull();
    peer.view.dispatch(peer.state.tr.insertText(' edited', position(peer, 'B') + 3));
    expect(local.view.dragging).toBeNull();
    expect(document.querySelector('[inert][aria-hidden="true"]')).toBeNull();
    drop('Destination', 'paragraph');
    expectConverged('1. A\n2. B edited\n3. C\n\nSelected\n\nDestination\n');
  });

  test('composes local and remote edits while retaining the dragged range', () => {
    const { local, peer, position, start, drop, expectConverged } =
      setupWithPeer('- A\n- B\n- C\n');
    start('C');
    local.view.dispatch(local.state.tr.insertText(' local', position(local, 'A') + 3));
    peer.view.dispatch(peer.state.tr.insertText(' remote', position(peer, 'B') + 3));
    drop('B remote');
    expectConverged('- A local\n- C\n- B remote\n');
  });

  test.each([false, true])(
    'normalizes the source after a peer prepend and a mixed=%s move',
    (mixed) => {
      const { local, peer, position, start, drop, expectConverged } = setupWithPeer(
        '1. A\n2. B\n3. C\n\nSelected\n\nGap\n\nDestination\n',
      );
      if (mixed) {
        local.view.dispatch(
          local.state.tr.setSelection(
            TextSelection.create(
              local.state.doc,
              position(local, 'C') + 2,
              position(local, 'Selected', 'paragraph') + 5,
            ),
          ),
        );
      }
      start('C');
      peer.view.dispatch(
        peer.state.tr.insert(
          1,
          peer.schema.nodes.listItem.create(
            { sourceOrdinal: 7 },
            peer.schema.nodes.paragraph.create(null, peer.schema.text('Prepended')),
          ),
        ),
      );
      drop('Destination', 'paragraph');
      expectConverged(
        mixed
          ? '1. Prepended\n2. A\n3. B\n\nGap\n\n1. C\n\nSelected\n\nDestination\n'
          : '1. Prepended\n2. A\n3. B\n\nSelected\n\nGap\n\n1. C\n\nDestination\n',
      );
      local.state.doc.check();
    },
  );

  test('isolates keyboard movement from adjacent typing in collaboration', () => {
    const { local, position, undoManager, expectConverged } = setupWithPeer(
      '- A\n- B\n- C\n\nAfter\n',
    );
    local.view.dispatch(
      local.state.tr.insertText(' before', position(local, 'After', 'paragraph') + 6),
    );
    local.commands.setTextSelection(position(local, 'C') + 2);
    const key = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      code: 'ArrowUp',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    local.view.dom.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    local.view.dispatch(
      local.state.tr.insertText(' after', position(local, 'After before', 'paragraph') + 13),
    );
    expect(undoManager.undoStack).toHaveLength(3);
    local.commands.undo();
    expectConverged('- A\n- C\n- B\n\nAfter before\n');
    local.commands.undo();
    expectConverged('- A\n- B\n- C\n\nAfter before\n');
    local.commands.undo();
    expectConverged('- A\n- B\n- C\n\nAfter\n');
  });

  test('keeps its source when a peer inserts before the list during a drag', () => {
    const { local, peer, start, drop, expectConverged } = setupWithPeer('1. A\n2. B\n3. C\n');
    start('C');
    peer.view.dispatch(
      peer.state.tr.insert(0, peer.schema.nodes.paragraph.create(null, peer.schema.text('Before'))),
    );
    expect(local.state.doc.firstChild?.textContent).toBe('Before');
    drop('B');
    expectConverged('Before\n\n1. A\n2. C\n3. B\n');
  });

  test('moves the latest content when a peer edits the dragged item', () => {
    const { peer, position, start, drop, expectConverged } = setupWithPeer('- A\n- B\n- C\n');
    start('C');
    peer.view.dispatch(peer.state.tr.insertText(' updated', position(peer, 'C') + 3));
    drop('B');
    expectConverged('- A\n- C updated\n- B\n');
  });

  test('does not resurrect an item deleted by a peer during a drag', () => {
    const { local, peer, position, start, drop, expectConverged } =
      setupWithPeer('- A\n- B\n- C\n');
    start('C');
    const pos = position(peer, 'C');
    const node = peer.state.doc.nodeAt(pos);
    if (!node) throw new Error('Source must exist before remote deletion');
    peer.view.dispatch(peer.state.tr.delete(pos, pos + node.nodeSize));
    drop('B');
    expectConverged('- A\n- B\n');
    expect(local.view.dragging).toBeNull();
  });

  test('keeps a selected group across a peer edit outside the selection', () => {
    const { local, peer, position, start, drop, expectConverged } = setupWithPeer(
      '- A\n- B\n- C\n- D\n\nAfter\n',
    );
    local.view.dispatch(
      local.state.tr.setSelection(
        TextSelection.create(local.state.doc, position(local, 'B') + 2, position(local, 'C') + 3),
      ),
    );
    start('B');
    peer.view.dispatch(
      peer.state.tr.insertText(' updated', position(peer, 'After', 'paragraph') + 6),
    );
    drop('A');
    expectConverged('- B\n- C\n- A\n- D\n\nAfter updated\n');
  });

  test('isolates the move from typing immediately before and after it', () => {
    const { local, position, start, drop, undoManager, expectConverged } = setupWithPeer(
      '- A\n- B\n- C\n\nAfter\n',
    );
    local.view.dispatch(
      local.state.tr.insertText(' before', position(local, 'After', 'paragraph') + 6),
    );
    start('C');
    drop('B');
    local.view.dispatch(
      local.state.tr.insertText(' after', position(local, 'After before', 'paragraph') + 13),
    );
    expect(undoManager.undoStack).toHaveLength(3);
    local.commands.undo();
    expectConverged('- A\n- C\n- B\n\nAfter before\n');
    local.commands.undo();
    expectConverged('- A\n- B\n- C\n\nAfter before\n');
    local.commands.undo();
    expectConverged('- A\n- B\n- C\n\nAfter\n');
  });

  test('undoing the move preserves a peer edit made during the drag', () => {
    const { local, peer, position, start, drop, expectConverged } =
      setupWithPeer('- A\n- B\n- C\n');
    start('C');
    peer.view.dispatch(peer.state.tr.insertText(' updated', position(peer, 'A') + 3));
    drop('B');
    expectConverged('- A updated\n- C\n- B\n');
    local.commands.undo();
    expectConverged('- A updated\n- B\n- C\n');
  });
});

test.each([
  'dragend',
  'no-op',
  'invalid',
  'success',
  'failed-start',
  'destroy',
  'reconfigure',
  'reconfigure-success',
  'restart',
  'collapsed-caret',
])('keeps bubble visibility consistent after %s without changing the selection', async (ending) => {
  const successfulDrop = ending === 'success' || ending === 'reconfigure-success';
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    content: markdown.parse('- Alpha\n- Beta\n- Gamma\n- Delta\n'),
    extensions: [...sharedExtensions, BlockDragHandle],
    editorProps: { handleScrollToSelection: () => true },
  });
  disposers.push(() => editor.destroy());
  editor.view.focus();
  const options = vi.mocked(DragHandlePlugin).mock.calls.at(-1)?.[0];
  if (!options) throw new Error('Drag controls must mount');
  let from = 0;
  let to = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'listItem' && node.textContent === 'Beta') from = pos;
    if (node.type.name === 'listItem' && node.textContent === 'Gamma') to = pos + 4;
  });
  editor.commands.setTextSelection(
    ending === 'collapsed-caret' ? from + 2 : { from: from + 2, to },
  );
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  disposers.unshift(() => act(() => root.unmount()));
  const menuRef = createRef<HTMLDivElement>();
  await act(async () =>
    root.render(
      createElement(
        BubbleMenu,
        {
          editor,
          ref: menuRef,
          pluginKey: EDITOR_BUBBLE_MENU_KEY,
          shouldShow: shouldShowBubbleMenu,
          updateDelay: 250,
          appendTo: document.body,
          getReferencedVirtualElement: () => ({
            getBoundingClientRect: () => new DOMRect(20, 20, 100, 20),
          }),
        },
        'Formatting',
      ),
    ),
  );
  const menu = menuRef.current;
  if (!menu) throw new Error('Bubble menu must mount');
  expect(menu.isConnected).toBe(ending !== 'collapsed-caret');
  editor.commands.setTextSelection(
    ending === 'collapsed-caret' ? from + 3 : { from: from + 3, to },
  );
  const transfer = new DataTransfer();
  const start = () => {
    options.onNodeChange?.({ editor, node: editor.state.doc.nodeAt(from), pos: from });
    const event = new DragEvent('dragstart', {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
    });
    options.element.dispatchEvent(event);
  };
  if (ending === 'failed-start') {
    const failure = new Error('drag image failed');
    const report = vi.fn((event: ErrorEvent) => event.preventDefault());
    let menuVisibleAtFallback = true;
    const fallback = vi.fn(() => {
      menuVisibleAtFallback = menu.isConnected;
      editor.view.dragging = { slice: editor.state.doc.slice(from, to), move: true };
      editor.view.dispatch(
        editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, from)),
      );
    });
    vi.spyOn(transfer, 'setDragImage').mockImplementationOnce(() => {
      throw failure;
    });
    window.addEventListener('error', report);
    options.element.addEventListener('dragstart', fallback);
    try {
      start();
      expect(report).toHaveBeenCalledOnce();
      expect(report.mock.calls[0][0].error).toBe(failure);
      expect(menuVisibleAtFallback).toBe(false);
      expect(fallback).toHaveBeenCalledOnce();
      expect(editor.view.dragging).not.toBeNull();
      expect(menu.isConnected).toBe(false);
      await vi.advanceTimersByTimeAsync(300);
      expect(menu.isConnected).toBe(false);
      document.dispatchEvent(new Event('dragend'));
      expect(editor.view.dragging).toBeNull();
      expect(menu.isConnected).toBe(true);
    } finally {
      window.removeEventListener('error', report);
      options.element.removeEventListener('dragstart', fallback);
    }
    return;
  }
  start();
  if (ending === 'restart') start();
  expect(editor.view.dragging).not.toBeNull();
  const originalSelection = editor.state.selection.toJSON();
  const originalDoc = editor.state.doc;
  expect(menu.isConnected).toBe(false);
  await vi.advanceTimersByTimeAsync(300);
  expect(menu.isConnected).toBe(false);
  if (ending === 'destroy') {
    editor.destroy();
    document.dispatchEvent(new Event('dragend'));
    await vi.advanceTimersByTimeAsync(300);
    expect(menu.isConnected).toBe(false);
    return;
  }
  if (ending === 'reconfigure' || ending === 'reconfigure-success') {
    const key = new PluginKey('runtimeDecoration');
    editor.registerPlugin(new Plugin({ key }));
    editor.unregisterPlugin(key);
    expect(menu.isConnected).toBe(false);
    expect(editor.view.dragging).not.toBeNull();
  }
  if (['dragend', 'reconfigure', 'restart', 'collapsed-caret'].includes(ending)) {
    document.dispatchEvent(new Event('dragend'));
  } else {
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue(
      ending === 'invalid' ? null : { pos: successfulDrop ? 1 : from, inside: -1, affinity: 1 },
    );
    const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer });
    editor.view.dom.dispatchEvent(drop);
  }
  expect(editor.view.dragging).toBeNull();
  expect(menu.isConnected).toBe(!successfulDrop);
  await vi.advanceTimersByTimeAsync(300);
  expect(menu.isConnected).toBe(!successfulDrop);
  if (successfulDrop) {
    expect(editor.state.selection.empty).toBe(true);
    expect(markdown.serialize(editor.getJSON())).toBe('- Beta\n- Gamma\n- Alpha\n- Delta\n');
  } else {
    expect(editor.state.selection.toJSON()).toEqual(originalSelection);
    expect(editor.state.doc.eq(originalDoc)).toBe(true);
  }
});
