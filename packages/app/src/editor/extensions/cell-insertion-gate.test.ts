import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import type { Editor, JSONContent } from '@tiptap/core';
import { Fragment, type Node as ProseMirrorNode, Slice } from '@tiptap/pm/model';
import { dropPoint, ReplaceAroundStep } from '@tiptap/pm/transform';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import { createEditorClipboard } from '../clipboard/editor-clipboard';
import { headlessEditor } from '../headless-editor.test-helper';
import { CellInsertionGate } from './cell-insertion-gate';

const mdManager = new MarkdownManager({
  extensions: coreExtensions,
  unknownComponents: 'source',
});

function fakeDT(data: Record<string, string>): ClipboardEvent {
  return {
    clipboardData: { types: Object.keys(data), getData: (k: string) => data[k] ?? '' },
  } as unknown as ClipboardEvent;
}

const { handlePaste } = createEditorClipboard({}).editorProps;

function pasteInto(editor: Editor, data: Record<string, string>) {
  return handlePaste?.(editor.view, fakeDT(data), Slice.empty);
}

const TABLE_MD = '| a | b |\n| - | - |\n| c | d |\n';

const CELL_NODES = new Set(['tableCell', 'tableHeader']);

function gatedEditor(content: JSONContent): Editor {
  return headlessEditor({ content, extensions: [...coreExtensions, CellInsertionGate] });
}

function editorWithTable(): Editor {
  return gatedEditor(mdManager.parse(TABLE_MD));
}

function componentJSON(): JSONContent {
  return {
    type: 'jsxComponent',
    attrs: { componentName: 'Callout', sourceRaw: '<Callout>note</Callout>' },
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'note' }] }],
  };
}

function firstDataCellCaret(editor: Editor): number {
  let cellPos = -1;
  editor.state.doc.descendants((node, pos) => {
    if (cellPos === -1 && node.type.name === 'tableCell') {
      cellPos = pos;
      return false;
    }
    return true;
  });
  if (cellPos < 0) throw new Error('seed table has no tableCell');
  const caret = cellPos + 2;
  expect(editor.state.doc.resolve(caret).parent.type.name).toBe('paragraph');
  return caret;
}

function hasComponentInCell(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === 'jsxComponent') {
      const $pos = doc.resolve(pos);
      for (let depth = $pos.depth; depth > 0; depth--) {
        if (CELL_NODES.has($pos.node(depth).type.name)) {
          found = true;
          break;
        }
      }
    }
    return !found;
  });
  return found;
}

function countJsxComponents(doc: ProseMirrorNode): number {
  let count = 0;
  doc.descendants((node) => {
    if (node.type.name === 'jsxComponent') count += 1;
    return true;
  });
  return count;
}

function tableJsonWithComponentInCell(): JSONContent {
  const json = mdManager.parse(TABLE_MD);
  const inject = (node: JSONContent): boolean => {
    if (node.type === 'tableCell') {
      node.content = [componentJSON()];
      return true;
    }
    if (node.content) {
      for (const child of node.content) if (inject(child)) return true;
    }
    return false;
  };
  if (!inject(json)) throw new Error('failed to inject component into a cell');
  return json;
}

describe('cell-insertion gate — command routes refuse component-into-cell', () => {
  test.each<[string, (editor: Editor, caret: number) => void]>([
    [
      'insertContent at the caret',
      (editor, caret) =>
        editor.chain().setTextSelection(caret).insertContent(componentJSON()).run(),
    ],
    [
      'insertContentAt a cell position',
      (editor, caret) => editor.commands.insertContentAt(caret, componentJSON()),
    ],
    [
      'insertJsxComponent at the caret',
      (editor, caret) =>
        editor.chain().setTextSelection(caret).insertJsxComponent('<Callout>note</Callout>').run(),
    ],
  ])('%s leaves the doc unchanged', (_route, insert) => {
    const editor = editorWithTable();
    const before = editor.state.doc;

    insert(editor, firstDataCellCaret(editor));

    expect(editor.state.doc.eq(before)).toBe(true);
  });
});

describe('cell-insertion gate — permitted transactions', () => {
  test('the same component inserts normally at a top-level caret (control)', () => {
    const editor = gatedEditor(mdManager.parse('hello'));

    editor.chain().setTextSelection(1).insertContent(componentJSON()).run();

    expect(countJsxComponents(editor.state.doc)).toBe(1);
    expect(hasComponentInCell(editor.state.doc)).toBe(false);
  });

  test('ordinary text typing at a top-level caret is never filtered', () => {
    const editor = gatedEditor(mdManager.parse('hello'));
    const before = editor.state.doc;

    editor.chain().setTextSelection(3).insertContent({ type: 'text', text: 'X' }).run();

    expect(editor.state.doc.eq(before)).toBe(false);
    expect(editor.state.doc.textContent).toContain('X');
  });

  test('a component-into-cell transaction carrying ySync meta is applied, not filtered', () => {
    const editor = editorWithTable();

    editor
      .chain()
      .setTextSelection(firstDataCellCaret(editor))
      .insertContent(componentJSON())
      .command(({ tr }) => {
        tr.setMeta(ySyncPluginKey, { isChangeOrigin: true });
        return true;
      })
      .run();

    expect(hasComponentInCell(editor.state.doc)).toBe(true);
  });

  test('typing inside an existing component-in-cell (legacy state) is not filtered', () => {
    const editor = gatedEditor(tableJsonWithComponentInCell());
    expect(hasComponentInCell(editor.state.doc)).toBe(true);
    const before = editor.state.doc;

    let componentPos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (componentPos === -1 && node.type.name === 'jsxComponent') {
        componentPos = pos;
        return false;
      }
      return true;
    });
    const interiorCaret = componentPos + 2;

    editor.chain().setTextSelection(interiorCaret).insertContent({ type: 'text', text: 'Z' }).run();

    expect(editor.state.doc.eq(before)).toBe(false);
    expect(editor.state.doc.textContent).toContain('Z');
    expect(hasComponentInCell(editor.state.doc)).toBe(true);
  });
});

describe('cell-insertion gate — paste route refuses component-into-cell', () => {
  const COMPONENT_CLIPBOARD = {
    'text/plain': '<Callout>\n\nnote\n\n</Callout>\n',
    'text/html':
      '<div data-pm-slice="0 0 paragraph"><p>&lt;Callout&gt;note&lt;/Callout&gt;</p></div>',
  };

  test('pasting a block component with the caret in a cell claims the event and leaves the doc unchanged', () => {
    const editor = editorWithTable();
    editor.commands.setTextSelection(firstDataCellCaret(editor));
    const before = editor.state.doc;

    const handled = pasteInto(editor, COMPONENT_CLIPBOARD);

    expect(handled).toBe(true);
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(countJsxComponents(editor.state.doc)).toBe(0);
  });

  test('an unknown component stays out of a cell and arrives as one source block beside the table', () => {
    const block = '<UnknownWidget>\n\nnote\n\n</UnknownWidget>';
    const editor = gatedEditor(mdManager.parse(`Before the table.\n\n${TABLE_MD}`));
    const before = editor.state.doc;
    editor.commands.setTextSelection(firstDataCellCaret(editor));

    expect(pasteInto(editor, { 'text/plain': block })).toBe(true);
    expect(editor.state.doc.eq(before)).toBe(true);

    editor.commands.setTextSelection(1 + 'Before the table.'.length);
    expect(pasteInto(editor, { 'text/plain': block })).toBe(true);
    const sourceBlocks: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'rawMdxFallback') sourceBlocks.push(node.textContent);
    });
    expect(sourceBlocks).toEqual([block]);
    expect(mdManager.serialize(editor.getJSON())).toBe(
      `Before the table.\n\n${block}\n\n${TABLE_MD}`,
    );
  });

  test('a mixed paste (component plus surrounding markdown) at a cell caret is refused whole', () => {
    const editor = editorWithTable();
    editor.commands.setTextSelection(firstDataCellCaret(editor));
    const before = editor.state.doc;

    const handled = pasteInto(editor, {
      'text/plain': '# heading before\n\n<Callout>\n\nnote\n\n</Callout>\n\n- item after\n',
      'text/html': '<div data-pm-slice="0 0 paragraph"><p>mixed</p></div>',
    });

    expect(handled).toBe(true);
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(editor.state.doc.textContent).not.toContain('heading before');
    expect(editor.state.doc.textContent).not.toContain('item after');
  });

  test('the same component paste at a top-level caret inserts normally (control)', () => {
    const editor = gatedEditor(mdManager.parse(''));
    editor.commands.setTextSelection(1);

    const handled = pasteInto(editor, COMPONENT_CLIPBOARD);

    expect(handled).toBe(true);
    expect(countJsxComponents(editor.state.doc)).toBe(1);
    expect(hasComponentInCell(editor.state.doc)).toBe(false);
  });

  test('pasting plain multi-block markdown without a component into a cell is not blocked', () => {
    const editor = editorWithTable();
    editor.commands.setTextSelection(firstDataCellCaret(editor));
    const before = editor.state.doc;

    const handled = pasteInto(editor, { 'text/plain': '**bold**\n\nsecond paragraph' });

    expect(handled).toBe(true);
    expect(editor.state.doc.eq(before)).toBe(false);
    expect(editor.state.doc.textContent).toContain('bold');
    expect(editor.state.doc.textContent).toContain('second paragraph');
    expect(countJsxComponents(editor.state.doc)).toBe(0);
  });
});

describe('cell-insertion gate — drop and nested-table routes', () => {
  test('an internal drag-move of a top-level component onto a cell is refused; the component stays at origin', () => {
    const tableDoc = mdManager.parse(TABLE_MD);
    const seed: JSONContent = {
      type: 'doc',
      content: [...(tableDoc.content ?? []), componentJSON()],
    };
    const editor = gatedEditor(seed);
    const before = editor.state.doc;
    expect(countJsxComponents(before)).toBe(1);
    expect(hasComponentInCell(before)).toBe(false);

    const comps: Array<{ node: ProseMirrorNode; from: number }> = [];
    before.forEach((node, offset) => {
      if (node.type.name === 'jsxComponent') comps.push({ node, from: offset });
    });
    const moved = comps[0];
    if (!moved) throw new Error('seed lost its top-level component');
    const cellCaret = firstDataCellCaret(editor);

    const slice = new Slice(Fragment.from(moved.node), 0, 0);
    const tr = editor.state.tr.delete(moved.from, moved.from + moved.node.nodeSize);
    const dropPos = dropPoint(tr.doc, tr.mapping.map(cellCaret), slice);
    if (dropPos == null) throw new Error('dropPoint found no position for the component');
    const $drop = tr.doc.resolve(dropPos);
    let dropInCell = false;
    for (let depth = $drop.depth; depth > 0; depth--) {
      if (CELL_NODES.has($drop.node(depth).type.name)) dropInCell = true;
    }
    expect(dropInCell).toBe(true);
    tr.replaceRange(dropPos, dropPos, slice);
    editor.view.dispatch(tr);

    expect(editor.state.doc.eq(before)).toBe(true);
    expect(hasComponentInCell(editor.state.doc)).toBe(false);
    expect(countJsxComponents(editor.state.doc)).toBe(1);
  });

  test('inserting a table whose cell already holds a component is refused (nested shape)', () => {
    const editor = gatedEditor(mdManager.parse('hi'));
    const before = editor.state.doc;

    editor.chain().setTextSelection(1).insertContent(tableJsonWithComponentInCell()).run();

    expect(editor.state.doc.eq(before)).toBe(true);
    expect(hasComponentInCell(editor.state.doc)).toBe(false);
    expect(countJsxComponents(editor.state.doc)).toBe(0);
  });

  test('wrapping an existing component into a fresh table cell is refused (ReplaceAroundStep)', () => {
    const seed: JSONContent = { type: 'doc', content: [componentJSON()] };
    const buildWrapStep = (doc: ProseMirrorNode) => {
      const schema = doc.type.schema;
      let compPos = -1;
      let compNode: ProseMirrorNode | null = null;
      doc.forEach((node, offset) => {
        if (compNode === null && node.type.name === 'jsxComponent') {
          compPos = offset;
          compNode = node;
        }
      });
      if (compNode === null) throw new Error('seed lost its component');
      const cell = schema.nodes.tableCell.create();
      const row = schema.nodes.tableRow.create(null, cell);
      const table = schema.nodes.table.create(null, row);
      const from = compPos;
      const to = compPos + (compNode as ProseMirrorNode).nodeSize;
      return new ReplaceAroundStep(
        from,
        to,
        from,
        to,
        new Slice(Fragment.from(table), 0, 0),
        3,
        true,
      );
    };

    const control = headlessEditor({ content: seed, extensions: coreExtensions });
    const controlTr = control.state.tr.step(buildWrapStep(control.state.doc));
    control.view.dispatch(controlTr);
    expect(hasComponentInCell(control.state.doc)).toBe(true);

    const editor = gatedEditor(seed);
    const before = editor.state.doc;
    const tr = editor.state.tr.step(buildWrapStep(editor.state.doc));
    editor.view.dispatch(tr);

    expect(editor.state.doc.eq(before)).toBe(true);
    expect(hasComponentInCell(editor.state.doc)).toBe(false);
  });
});
