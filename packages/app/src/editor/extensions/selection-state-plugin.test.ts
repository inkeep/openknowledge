import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { NodeSelection, type Selection, TextSelection } from '@tiptap/pm/state';
import { expect, test } from 'vitest';
import { headlessEditor } from '../headless-editor.test-helper';
import { BridgeIdPlugin } from './bridge-id-plugin.ts';
import { getBlockSelection, SelectionStatePlugin } from './selection-state-plugin.ts';

const manager = new MarkdownManager({ extensions: sharedExtensions });

function pageWith(markdown: string) {
  const editor = headlessEditor({
    extensions: [...sharedExtensions, BridgeIdPlugin, SelectionStatePlugin],
    content: manager.parse(markdown),
  });
  const { doc } = editor.state;
  const positionOf = (label: string) => {
    let found = -1;
    doc.descendants((node, pos) => {
      if (node.attrs.componentName === label || (node.isText && node.text === label)) found = pos;
    });
    if (found < 0) throw new Error(`no ${label} in the page`);
    return found;
  };
  const select = (selection: Selection) => {
    editor.view.dispatch(editor.state.tr.setSelection(selection));
    return getBlockSelection(editor);
  };
  return {
    editor,
    positionOf,
    selectBlock: (name: string) => select(NodeSelection.create(doc, positionOf(name))),
    selectText: (from: number, to = from) => select(TextSelection.create(doc, from, to)),
  };
}

const NESTED =
  'Before\n\n<Callout>\n\n<Accordion title="A">\n\n<Tabs>\n\n<Tab label="T">\n\ninside\n\n</Tab>\n\n</Tabs>\n\n</Accordion>\n\n</Callout>\n';

test('a caret or a selected component names the components around it, from the outside in', () => {
  const { positionOf, selectBlock, selectText } = pageWith(NESTED);
  const names = ({ ancestorChain }: ReturnType<typeof selectText>) =>
    ancestorChain.map(({ componentName }) => componentName);

  expect(names(selectText(positionOf('inside')))).toEqual(['Callout', 'Accordion', 'Tabs', 'Tab']);
  const tabs = selectBlock('Tabs');
  expect(names(tabs)).toEqual(['Callout', 'Accordion', 'Tabs']);
  expect(tabs.ancestorChain.at(-1)).toMatchObject({
    bridgeId: tabs.selectedBlockId,
    pos: positionOf('Tabs'),
  });
  expect(selectText(positionOf('Before'))).toMatchObject({
    selectedBlockId: null,
    ancestorChain: [],
  });
});

test('a range names the components it covers whole, and only those', () => {
  const { editor, positionOf, selectBlock, selectText } = pageWith(
    'Before\n\n<Callout>\n\nfirst\n\n</Callout>\n\nBetween\n\n<Accordion title="A">\n\nsecond\n\n</Accordion>\n\nAfter\n',
  );
  const covered = (from: string, to: string) =>
    selectText(positionOf(from), positionOf(to)).rangeEncompassedBlockIds;
  const accordion = selectBlock('Accordion');
  expect(accordion.rangeEncompassedBlockIds).toEqual(new Set());
  const ids = [selectBlock('Callout').selectedBlockId, accordion.selectedBlockId];

  expect(covered('Before', 'After')).toEqual(new Set(ids));
  expect(covered('Before', 'second')).toEqual(new Set(ids.slice(0, 1)));
  expect(covered('first', 'After')).toEqual(new Set(ids.slice(1)));
  expect(covered('Before', 'Between')).toEqual(new Set(ids.slice(0, 1)));
  expect(covered('Between', 'After')).toEqual(new Set(ids.slice(1)));

  const unchanged = getBlockSelection(editor);
  editor.view.dispatch(editor.state.tr.setMeta('unrelated', true));
  expect(getBlockSelection(editor)).toBe(unchanged);
});
