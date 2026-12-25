import { describe, expect, test } from 'vitest';
import {
  DEFAULT_BOTTOM_TERMINAL_SHARE,
  DEFAULT_DOCK_TREE,
  type DockGroup,
  type DockNode,
  dockPaneArrangement,
  dockPaneDirection,
  dockPaneExtent,
  dockTreePanes,
  isDockLeaf,
  isVisibleDockLeaf,
  moveDockPane,
  moveDockPaneToEdge,
  parseDockTree,
  resizeDockGroup,
  swapDockPanes,
  type VisibleDockGroup,
  visibleDockTree,
  withDockPaneArrangement,
  withDockPaneShare,
} from './dock-tree.ts';
import type { PaneId } from './pane-visibility-store.ts';

function shape(node: DockNode): unknown {
  if (isDockLeaf(node)) return node.pane;
  return { [node.direction]: node.items.map((item) => shape(item.node)) };
}

function sizes(node: DockNode): number[] {
  return isDockLeaf(node) ? [] : node.items.map((item) => Number(item.size.toFixed(4)));
}

function only(...panes: PaneId[]) {
  return (pane: PaneId) => panes.includes(pane);
}

describe('parseDockTree', () => {
  const [editor, agents, terminal] = (['editor', 'agents', 'terminal'] as const).map((pane) => ({
    pane,
  }));
  const row = (...nodes: unknown[]) => ({
    direction: 'row',
    items: nodes.map((node) => ({ size: 1, node })),
  });
  const sizedRow = (size: unknown) => ({
    direction: 'row',
    items: [
      { size, node: editor },
      { size: 1, node: agents },
      { size: 1, node: terminal },
    ],
  });

  test.each<[string, unknown]>([
    ['a value that is not a tree', 'editor'],
    ['null', null],
    ['an unknown pane', row(editor, agents, { pane: 'graph' })],
    ['a pane listed twice', row(editor, editor, agents)],
    ['a missing pane', row(editor, agents)],
    ['an unknown direction', { ...row(editor, agents, terminal), direction: 'diagonal' }],
    ['a group with one item', row({ ...row(editor), direction: 'column' }, agents, terminal)],
    ['a size of zero', sizedRow(0)],
    ['a size that is not a number', sizedRow('1')],
    [
      'sizes too large to add up',
      {
        direction: 'row',
        items: [
          { size: 1e308, node: editor },
          { size: 1e308, node: { ...row(agents, terminal), direction: 'column' } },
        ],
      },
    ],
  ])('refuses %s', (_label, value) => {
    expect(parseDockTree(value)).toBeNull();
  });

  test('flattens a row nested in a row and keeps the proportions', () => {
    const parsed = parseDockTree({
      direction: 'row',
      items: [
        {
          size: 2,
          node: {
            direction: 'row',
            items: [
              { size: 1, node: { pane: 'editor' } },
              { size: 1, node: { pane: 'terminal' } },
            ],
          },
        },
        { size: 2, node: { pane: 'agents' } },
      ],
    });
    expect(parsed).not.toBeNull();
    if (parsed === null) return;
    expect(shape(parsed)).toEqual({ row: ['editor', 'terminal', 'agents'] });
    expect(sizes(parsed)).toEqual([0.25, 0.25, 0.5]);
  });
});

describe('visibleDockTree', () => {
  test('a hidden pane leaves the others their slots in the full tree and shares its room', () => {
    const terminalBetween = moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end');
    const visible = visibleDockTree(terminalBetween, only('editor', 'agents')) as VisibleDockGroup;
    expect(
      visible.items.map((item) => [item.slot, isVisibleDockLeaf(item.node) && item.node.pane]),
    ).toEqual([
      [0, 'editor'],
      [2, 'agents'],
    ]);
    expect(visible.items.reduce((sum, item) => sum + item.share, 0)).toBeCloseTo(1);
  });

  test('a single visible pane is the whole tree', () => {
    expect(visibleDockTree(DEFAULT_DOCK_TREE, only('agents'))).toEqual({ pane: 'agents' });
  });

  test('nothing visible gives no tree', () => {
    expect(visibleDockTree(DEFAULT_DOCK_TREE, only())).toBeNull();
  });
});

describe('resizeDockGroup', () => {
  test('changes the visible slots and keeps a hidden slot for when it comes back', () => {
    const tree: DockGroup = {
      direction: 'row',
      items: [
        { size: 0.5, node: { pane: 'editor' } },
        { size: 0.25, node: { pane: 'terminal' } },
        { size: 0.25, node: { pane: 'agents' } },
      ],
    };
    const resized = resizeDockGroup(
      tree,
      [],
      new Map([
        [0, 0.25],
        [2, 0.75],
      ]),
    );
    expect(sizes(resized)).toEqual([0.1875, 0.25, 0.5625]);
    const visible = visibleDockTree(resized, only('editor', 'agents')) as VisibleDockGroup;
    expect(visible.items.map((item) => Number(item.share.toFixed(4)))).toEqual([0.25, 0.75]);
  });

  test.each<[string, number[], Map<number, number>]>([
    ['a path to a pane', [1], new Map([[0, 1]])],
    ['a path to nothing', [7], new Map([[0, 1]])],
    [
      'a share of zero',
      [],
      new Map([
        [0, 0],
        [1, 1],
      ]),
    ],
  ])('leaves the tree alone for %s', (_label, path, shares) => {
    expect(resizeDockGroup(DEFAULT_DOCK_TREE, path, shares)).toBe(DEFAULT_DOCK_TREE);
  });
});

describe('moveDockPane', () => {
  test('moves the terminal from under the editor to beside it, and back', () => {
    const beside = moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end');
    expect(shape(beside)).toEqual({ row: ['editor', 'terminal', 'agents'] });
    expect(dockPaneDirection(beside, 'terminal')).toBe('row');
    const under = moveDockPane(beside, 'terminal', 'editor', 'bottom', 0.3);
    expect(shape(under)).toEqual({ row: [{ column: ['editor', 'terminal'] }, 'agents'] });
    expect(dockPaneDirection(under, 'terminal')).toBe('column');
  });

  test('puts chat above the editor', () => {
    const moved = moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'editor', 'top');
    expect(shape(moved)).toEqual({ column: ['agents', 'editor', 'terminal'] });
  });

  test('puts chat at the start of the terminal, in a row under the editor', () => {
    const moved = moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'terminal', 'start');
    expect(shape(moved)).toEqual({ column: ['editor', { row: ['agents', 'terminal'] }] });
  });

  test('every move keeps all three panes, each once', () => {
    const edges = ['start', 'end', 'top', 'bottom'] as const;
    const panes: PaneId[] = ['editor', 'agents', 'terminal'];
    for (const pane of panes) {
      for (const target of panes) {
        for (const edge of edges) {
          const moved = moveDockPane(DEFAULT_DOCK_TREE, pane, target, edge);
          expect(dockTreePanes(moved).toSorted()).toEqual(['agents', 'editor', 'terminal']);
          expect(parseDockTree(JSON.parse(JSON.stringify(moved)))).not.toBeNull();
        }
      }
    }
  });

  test('moving a pane onto itself changes nothing', () => {
    expect(moveDockPane(DEFAULT_DOCK_TREE, 'editor', 'editor', 'end')).toBe(DEFAULT_DOCK_TREE);
  });
});

describe('moveDockPaneToEdge', () => {
  test('puts chat along the start edge, beside the editor and terminal column', () => {
    const moved = moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'agents', 'start', 0.3);
    expect(shape(moved)).toEqual({ row: ['agents', { column: ['editor', 'terminal'] }] });
    expect(sizes(moved)).toEqual([0.3, 0.7]);
  });

  test('puts the terminal along the bottom edge, under the editor and chat', () => {
    const moved = moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'terminal', 'bottom', 0.25);
    expect(shape(moved)).toEqual({ column: [{ row: ['editor', 'agents'] }, 'terminal'] });
    expect(sizes(moved)).toEqual([0.75, 0.25]);
  });

  test('a pane already along that whole edge stays put at its size, and one only at the end of a nested row still moves', () => {
    expect(moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'agents', 'end', 0.5)).toBe(DEFAULT_DOCK_TREE);
    const bottomEdgeTerminal = moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'terminal', 'bottom', 0.25);
    expect(moveDockPaneToEdge(bottomEdgeTerminal, 'terminal', 'bottom', 0.4)).toBe(
      bottomEdgeTerminal,
    );
    expect(shape(moveDockPaneToEdge(bottomEdgeTerminal, 'agents', 'end', 0.3))).toEqual({
      row: [{ column: ['editor', 'terminal'] }, 'agents'],
    });
    expect(shape(moveDockPaneToEdge(bottomEdgeTerminal, 'terminal', 'end', 0.3))).toEqual({
      row: ['editor', 'agents', 'terminal'],
    });
    expect(shape(moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'terminal', 'end', 0.3))).toEqual({
      row: ['editor', 'agents', 'terminal'],
    });
  });

  test('every edge keeps all three panes, each once, in a tree that reads back', () => {
    const edges = ['start', 'end', 'top', 'bottom'] as const;
    const panes: PaneId[] = ['editor', 'agents', 'terminal'];
    for (const pane of panes) {
      for (const edge of edges) {
        const moved = moveDockPaneToEdge(DEFAULT_DOCK_TREE, pane, edge, 1 / 3);
        expect(dockTreePanes(moved).toSorted()).toEqual(['agents', 'editor', 'terminal']);
        expect(parseDockTree(JSON.parse(JSON.stringify(moved)))).not.toBeNull();
      }
    }
  });
});

describe('giving space back when a pane leaves', () => {
  const sized = (node: DockNode): unknown =>
    isDockLeaf(node)
      ? node.pane
      : {
          [node.direction]: node.items.map((item) => [
            Number(item.size.toFixed(9)),
            sized(item.node),
          ]),
        };

  test('a pane docked along a whole edge gives its space back to every other pane, also after the tree is read back', () => {
    const atEdge = moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'terminal', 'end', 0.3);
    const readBack = parseDockTree(JSON.parse(JSON.stringify(atEdge)));
    if (readBack === null) throw new Error('expected the tree to read back');
    for (const tree of [atEdge, readBack]) {
      const back = moveDockPane(
        tree,
        'terminal',
        'editor',
        'bottom',
        DEFAULT_BOTTOM_TERMINAL_SHARE,
      );
      expect(sized(back)).toEqual(sized(DEFAULT_DOCK_TREE));
    }
  });

  test('a pane docked beside another gives its space back to it, even when it ends up at the end of the window', () => {
    const besideEditor = moveDockPane(
      moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'agents', 'start', 0.3),
      'terminal',
      'editor',
      'end',
      0.4,
    );
    expect(shape(besideEditor)).toEqual({ row: ['agents', 'editor', 'terminal'] });
    const back = moveDockPane(besideEditor, 'terminal', 'editor', 'bottom', 0.5);
    expect(sizes(back)).toEqual([0.3, 0.7]);
  });

  test('dropping a pane on the far half of its neighbour changes only those two panes', () => {
    const rightTerminal = moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end', 0.4);
    const moved = moveDockPane(rightTerminal, 'editor', 'terminal', 'end');
    expect(shape(moved)).toEqual({ row: ['terminal', 'editor', 'agents'] });
    expect(sizes(moved)[2]).toBe(sizes(rightTerminal)[2]);
  });
});

describe('swapDockPanes', () => {
  test('trades the places of two panes and keeps every size', () => {
    const sizeShape = (node: DockNode): unknown =>
      isDockLeaf(node)
        ? null
        : node.items.map((item) => [Number(item.size.toFixed(4)), sizeShape(item.node)]);
    const swapped = swapDockPanes(DEFAULT_DOCK_TREE, 'editor', 'agents');
    expect(shape(swapped)).toEqual({ row: [{ column: ['agents', 'terminal'] }, 'editor'] });
    expect(sizeShape(swapped)).toEqual(sizeShape(DEFAULT_DOCK_TREE));
  });
});

describe('where the chat pane sits from the editor', () => {
  const inTerminalRow = moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'terminal', 'start', 0.5);

  test('names the side of the editor, and the side of a terminal on that same side', () => {
    expect(dockPaneArrangement(DEFAULT_DOCK_TREE, 'agents')).toEqual({
      edge: 'end',
      terminalEdge: null,
    });
    expect(dockPaneArrangement(inTerminalRow, 'agents')).toEqual({
      edge: 'bottom',
      terminalEdge: 'start',
    });
    const underEditor = moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'editor', 'bottom', 0.5);
    expect(dockPaneArrangement(underEditor, 'agents')).toEqual({
      edge: 'bottom',
      terminalEdge: 'top',
    });
  });

  test('moves chat to the wanted side from another edge or from beside the terminal, keeping every pane', () => {
    for (const tree of [DEFAULT_DOCK_TREE, inTerminalRow]) {
      const wanted = { edge: 'start', terminalEdge: null } as const;
      const placed = withDockPaneArrangement(tree, 'agents', wanted);
      expect(dockPaneArrangement(placed, 'agents')).toEqual(wanted);
      expect(dockTreePanes(placed).sort()).toEqual(['agents', 'editor', 'terminal']);
    }
  });

  test('leaves a dock alone when chat already sits there', () => {
    for (const tree of [DEFAULT_DOCK_TREE, inTerminalRow]) {
      const current = dockPaneArrangement(tree, 'agents');
      if (current === null) throw new Error('expected chat beside the editor');
      expect(withDockPaneArrangement(tree, 'agents', current)).toBe(tree);
    }
  });

  test('resizes chat against the editor and scales the rest to fill the window', () => {
    const resized = withDockPaneShare(DEFAULT_DOCK_TREE, 'agents', 'editor', 0.4);
    expect(dockPaneExtent(resized, 'agents', 'row')).toBeCloseTo(0.4);
    expect(dockPaneExtent(resized, 'editor', 'row')).toBeCloseTo(0.6);
    expect(dockPaneExtent(resized, 'terminal', 'column')).toBeCloseTo(
      dockPaneExtent(DEFAULT_DOCK_TREE, 'terminal', 'column') ?? Number.NaN,
    );
  });
});
