/**
 * Precedent #typed-transaction-origins (typed transaction origins) exists because three shipped three observer-bridge
 * correctness bugs that all hinged on whether a CRDT sync transaction was properly identified and
 * skipped.
 */

import { MarkdownManager } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { EditorState, type Plugin, type Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import { sharedExtensions } from './shared';
import { applyWithAppend, getSourceDirtyPlugin } from './source-dirty-observer.test-helper';

const schema = getSchema(sharedExtensions);

function buildInitialState(plugin: Plugin): EditorState {
  const doc = schema.node('doc', null, [
    schema.node(
      'jsxComponent',
      {
        content: '',
        componentName: 'Callout',
        kind: 'element',
        attributes: [],
        sourceRaw: '<Callout title="A">\n\nA body\n\n</Callout>',
        sourceDirty: false,
        props: { title: 'A' },
      },
      [schema.node('paragraph', null, [schema.text('A body')])],
    ),
    schema.node(
      'jsxComponent',
      {
        content: '',
        componentName: 'Callout',
        kind: 'element',
        attributes: [],
        sourceRaw: '<Callout title="B">\n\nB body\n\n</Callout>',
        sourceDirty: false,
        props: { title: 'B' },
      },
      [schema.node('paragraph', null, [schema.text('B body')])],
    ),
  ]);

  return EditorState.create({ schema, doc, plugins: [plugin] });
}

function firstComponentPos(state: EditorState): number {
  let pos = -1;
  state.doc.descendants((node, p) => {
    if (pos !== -1) return false;
    if (node.type.name === 'jsxComponent') pos = p;
  });
  if (pos === -1) throw new Error('No jsxComponent in doc');
  return pos;
}

function isDirty(state: EditorState, pos: number): boolean {
  const node = state.doc.nodeAt(pos);
  if (!node) throw new Error(`No node at pos ${pos}`);
  return Boolean(node.attrs.sourceDirty);
}

function componentPositions(state: EditorState): number[] {
  const positions: number[] = [];
  state.doc.descendants((node, p) => {
    if (node.type.name === 'jsxComponent') positions.push(p);
  });
  return positions;
}

function editInteriorText(state: EditorState, text: string, syncMeta?: unknown): EditorState {
  const innerTextPos = firstComponentPos(state) + 2;
  return applyWithAppend(state, (tr) => {
    if (syncMeta !== undefined) tr.setMeta(ySyncPluginKey, syncMeta);
    return tr.insertText(text, innerTextPos);
  });
}

describe('SourceDirtyObserver origin guard', () => {
  test('user-intent prop edit marks only the mutated jsxComponent dirty', () => {
    const plugin = getSourceDirtyPlugin();
    const initial = buildInitialState(plugin);
    const targetPos = firstComponentPos(initial);
    const secondPos = targetPos + (initial.doc.nodeAt(targetPos)?.nodeSize ?? 0);

    expect(isDirty(initial, targetPos)).toBe(false);
    expect(isDirty(initial, secondPos)).toBe(false);

    const next = applyWithAppend(initial, (tr) => {
      const node = initial.doc.nodeAt(targetPos);
      if (!node) throw new Error('Target vanished');
      return tr.setNodeMarkup(targetPos, null, { ...node.attrs, props: { title: 'A-new' } });
    });

    expect(isDirty(next, targetPos)).toBe(true);
    expect(isDirty(next, secondPos)).toBe(false);
  });

  test.each([
    ['a CRDT-origin transaction with ySyncPluginKey meta', { isChangeOrigin: true }],
    ["the tab's own undo or redo", { isChangeOrigin: true, isUndoRedoOperation: true }],
  ])('%s does NOT mark dirty', (_origin, syncMeta) => {
    const plugin = getSourceDirtyPlugin();
    const initial = buildInitialState(plugin);
    const targetPos = firstComponentPos(initial);

    const next = applyWithAppend(initial, (tr) => {
      const node = initial.doc.nodeAt(targetPos);
      if (!node) throw new Error('Target vanished');
      tr.setMeta(ySyncPluginKey, syncMeta);
      return tr.setNodeMarkup(targetPos, null, { ...node.attrs, props: { title: 'A-crdt' } });
    });

    const nodeAfter = next.doc.nodeAt(targetPos);
    expect(nodeAfter?.attrs.props).toEqual({ title: 'A-crdt' });
    expect(isDirty(next, targetPos)).toBe(false);
  });

  test('insertion of a new non-CRDT jsxComponent marks only the insertion dirty', () => {
    const plugin = getSourceDirtyPlugin();
    const initial = buildInitialState(plugin);
    const targetPos = firstComponentPos(initial);

    const next = applyWithAppend(initial, (tr) => {
      const node = schema.node(
        'jsxComponent',
        {
          content: '',
          componentName: 'Callout',
          kind: 'element',
          attributes: [],
          sourceRaw: '',
          sourceDirty: false,
          props: { title: 'NEW' },
        },
        [schema.node('paragraph', null, [schema.text('new body')])],
      );
      return tr.insert(0, node);
    });

    expect(isDirty(next, 0)).toBe(true);
    const shifted = targetPos + (next.doc.firstChild?.nodeSize ?? 0);
    expect(isDirty(next, shifted)).toBe(false);
  });

  test('fresh-insert with authoritative sourceRaw stays pristine (I12 guard positive path)', () => {
    const plugin = getSourceDirtyPlugin();
    const initial = buildInitialState(plugin);
    const insertPos = initial.doc.content.size;

    const next = applyWithAppend(initial, (tr) => {
      const node = schema.node(
        'jsxComponent',
        {
          content: '',
          componentName: 'Callout',
          kind: 'element',
          attributes: [],
          sourceRaw: '<Callout type="info">\ntext\n</Callout>',
          sourceDirty: false,
          props: { type: 'info' },
        },
        [schema.node('paragraph', null, [schema.text('text')])],
      );
      return tr.insert(insertPos, node);
    });

    expect(isDirty(next, insertPos)).toBe(false);
  });

  test('deny-list gates the interior-content route by origin, not by content', () => {
    const plugin = getSourceDirtyPlugin();

    {
      const initial = buildInitialState(plugin);
      const next = editInteriorText(initial, 'X');
      const [firstPos, secondPos] = componentPositions(next);
      expect(isDirty(next, firstPos)).toBe(true);
      expect(isDirty(next, secondPos)).toBe(false);
    }

    {
      const initial = buildInitialState(plugin);
      const next = editInteriorText(initial, 'X', { isChangeOrigin: true });
      const [firstPos] = componentPositions(next);
      expect(isDirty(next, firstPos)).toBe(false);
    }
  });

  test('freshly-inserted component stays pristine on insert, but its first interior edit flips', () => {
    const plugin = getSourceDirtyPlugin();
    const initial = buildInitialState(plugin);
    const insertPos = initial.doc.content.size;

    const afterInsert = applyWithAppend(initial, (tr) => {
      const node = schema.node(
        'jsxComponent',
        {
          content: '',
          componentName: 'Callout',
          kind: 'element',
          attributes: [],
          sourceRaw: '<Callout type="info">\n\nfresh\n\n</Callout>',
          sourceDirty: false,
          props: { type: 'info' },
        },
        [schema.node('paragraph', null, [schema.text('fresh')])],
      );
      return tr.insert(insertPos, node);
    });
    expect(isDirty(afterInsert, insertPos)).toBe(false);

    const afterEdit = applyWithAppend(afterInsert, (tr) => tr.insertText('!', insertPos + 2));
    expect(isDirty(afterEdit, insertPos)).toBe(true);
  });
});

describe('SourceDirtyObserver and a table column made wider', () => {
  const markdown = new MarkdownManager({ extensions: sharedExtensions });
  const table = '| Crop | Bed |\n| --- | --- |\n| Peas | East |\n';

  function widenFirstColumn(tr: Transaction, width = 225): Transaction {
    tr.doc.descendants((node, pos, parent, column) => {
      if (parent?.type.name === 'tableRow' && column === 0)
        tr.setNodeMarkup(pos, null, { ...node.attrs, colwidth: [width] });
    });
    return tr;
  }

  test.each([
    ['an alert', `> [!NOTE]\n${table.replaceAll(/^(?=.)/gm, '> ')}`],
    ['a folded section', `<details><summary>Seeds</summary>\n\n${table}\n</details>\n`],
  ])('leaves %s around it as written, until something in it is edited', (_where, source) => {
    const doc = schema.nodeFromJSON(markdown.parse(source));
    const initial = EditorState.create({ schema, doc, plugins: [getSourceDirtyPlugin()] });

    const widened = applyWithAppend(initial, widenFirstColumn);
    expect(JSON.stringify(widened.doc)).toContain('"colwidth":[225]');
    expect(markdown.serialize(widened.doc.toJSON())).toBe(source);

    const widenedAgain = applyWithAppend(widened, (tr) => widenFirstColumn(tr, 300));
    expect(JSON.stringify(widenedAgain.doc)).toContain('"colwidth":[300]');
    expect(markdown.serialize(widenedAgain.doc.toJSON())).toBe(source);

    let peas = -1;
    initial.doc.descendants((node, pos) => {
      if (node.text === 'Peas') peas = pos;
    });
    const typed = applyWithAppend(initial, (tr) => widenFirstColumn(tr).insertText('Sweet ', peas));
    expect(markdown.serialize(typed.doc.toJSON())).toContain('Sweet Peas');

    const bold = schema.marks.strong.create();
    const formatted = applyWithAppend(widened, (tr) =>
      widenFirstColumn(tr, 300).addMark(peas, peas + 'Peas'.length, bold),
    );
    expect(markdown.serialize(formatted.doc.toJSON())).toContain('**Peas**');
  });
});
