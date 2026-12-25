import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { Editor, Extension, getSchema } from '@tiptap/core';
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
import { imageRequestsDuring } from '../../../tests/foundation/image-requests.test-helper';
import { EDITOR_BUBBLE_MENU_KEY } from '../bubble-menu/bubble-menu-key';
import { shouldShowBubbleMenu } from '../bubble-menu/bubble-menu-state';
import { mountClipboardEditor } from '../clipboard/clipboard-editor.test-helper';
import { createClipboardHtmlSerializer } from '../clipboard/serialize.ts';
import { readUndoManager } from '../editor-rig.test-helper';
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

describe('list item dragging', () => {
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
      expect(view.state.doc.child(2).child(0).attrs.sourceOrdinal).toBe(1);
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
    expect(view.state.doc.child(0).child(0).attrs.sourceOrdinal).toBe(1);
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
