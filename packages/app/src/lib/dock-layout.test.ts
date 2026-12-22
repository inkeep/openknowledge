import { describe, expect, test } from 'vitest';
import {
  clampDockSeam,
  type DockExtent,
  type DockLayout,
  type DockRect,
  dockPaneLength,
  dockSeamPercent,
  dockSeamShares,
  EMPTY_DOCK_LAYOUT,
  fitDockLengths,
  layoutDock,
  minDockExtent,
  withDockPaneLength,
} from './dock-layout.ts';
import {
  DEFAULT_DOCK_TREE,
  type DockNode,
  moveDockPane,
  moveDockPaneToEdge,
  resizeDockGroup,
  swapDockPanes,
  visibleDockTree,
} from './dock-tree.ts';
import type { PaneId } from './pane-visibility-store.ts';

const MINS: Record<PaneId, DockExtent> = {
  editor: { width: 340, height: 180 },
  agents: { width: 290, height: 170 },
  terminal: { width: 325, height: 120 },
};
const minOf = (pane: PaneId) => MINS[pane];
const GAP = 8;
const BOUNDS: DockRect = { x: 0, y: 0, width: 1200, height: 800 };
const everyPane = () => true;

describe('fitDockLengths', () => {
  test('keeps lengths that already meet their minimums', () => {
    expect(fitDockLengths([600, 400], [100, 100], 1000)).toEqual([600, 400]);
  });

  test('raises an item to its minimum and takes the difference from the others in proportion', () => {
    const lengths = fitDockLengths([900, 50, 50], [100, 200, 0], 1000);
    expect(lengths[1]).toBe(200);
    expect(lengths[0]).toBeCloseTo((900 / 950) * 800);
    expect(lengths[2]).toBeCloseTo((50 / 950) * 800);
    expect(lengths.reduce((sum, length) => sum + length, 0)).toBeCloseTo(1000);
  });

  test('raises an item that raising another pushed under its own minimum', () => {
    const lengths = fitDockLengths([300, 400, 300], [340, 325, 290], 1000);
    expect(lengths[0]).toBe(340);
    expect(lengths[2]).toBe(290);
    expect(lengths[1]).toBeCloseTo(1000 - 340 - 290);
  });

  test('shares the room by minimum when every minimum cannot fit', () => {
    expect(fitDockLengths([500, 500], [300, 100], 200)).toEqual([150, 50]);
  });

  test('gives nothing when there is no room', () => {
    expect(fitDockLengths([0, 0], [0, 0], 0)).toEqual([0, 0]);
  });
});

describe('minDockExtent', () => {
  test('adds minimums along a group and takes the largest across it', () => {
    const tree = visibleDockTree(DEFAULT_DOCK_TREE, everyPane);
    if (tree === null) throw new Error('expected a tree');
    expect(minDockExtent(tree, minOf, GAP)).toEqual({
      width: 340 + GAP + 290,
      height: 180 + GAP + 120,
    });
  });
});

describe('layoutDock', () => {
  test('lays the default tree out edge to edge with a gap between units', () => {
    const layout = layoutDock(visibleDockTree(DEFAULT_DOCK_TREE, everyPane), BOUNDS, GAP, minOf);
    const editor = layout.panes.get('editor');
    const terminal = layout.panes.get('terminal');
    const agents = layout.panes.get('agents');
    if (editor === undefined || terminal === undefined || agents === undefined) {
      throw new Error('expected every pane');
    }
    expect(editor.x).toBe(0);
    expect(editor.y).toBe(0);
    expect(terminal.x).toBe(0);
    expect(terminal.y).toBe(editor.height + GAP);
    expect(terminal.y + terminal.height).toBe(BOUNDS.height);
    expect(agents.x).toBe(editor.width + GAP);
    expect(agents.x + agents.width).toBe(BOUNDS.width);
    expect(agents.height).toBe(BOUNDS.height);
    expect(editor.width / agents.width).toBeCloseTo(2.5, 1);
    expect(editor.height / terminal.height).toBeCloseTo(2.3, 1);
    expect(layout.seams).toHaveLength(2);
  });

  test('puts each seam in the gap between the units it separates', () => {
    const layout = layoutDock(visibleDockTree(DEFAULT_DOCK_TREE, everyPane), BOUNDS, GAP, minOf);
    const editor = layout.panes.get('editor');
    const row = layout.seams.find((seam) => seam.direction === 'row');
    const column = layout.seams.find((seam) => seam.direction === 'column');
    if (editor === undefined || row === undefined || column === undefined) {
      throw new Error('expected both seams');
    }
    expect(row.rect).toEqual({ x: editor.width, y: 0, width: GAP, height: BOUNDS.height });
    expect(row.after).toEqual(['agents']);
    expect(column.rect).toEqual({ x: 0, y: editor.height, width: editor.width, height: GAP });
    expect(column.path).toEqual([0]);
  });

  test('gives a lone pane the whole workspace and no seams', () => {
    const layout = layoutDock(
      visibleDockTree(DEFAULT_DOCK_TREE, (pane) => pane === 'agents'),
      BOUNDS,
      GAP,
      minOf,
    );
    expect(layout.panes.get('agents')).toEqual(BOUNDS);
    expect(layout.seams).toHaveLength(0);
  });

  test('lays out nothing without a tree or without room', () => {
    expect(layoutDock(null, BOUNDS, GAP, minOf)).toBe(EMPTY_DOCK_LAYOUT);
    expect(
      layoutDock(
        visibleDockTree(DEFAULT_DOCK_TREE, everyPane),
        { ...BOUNDS, width: 0 },
        GAP,
        minOf,
      ),
    ).toBe(EMPTY_DOCK_LAYOUT);
  });

  test('keeps each pane at its minimum when the stored share is smaller', () => {
    const squeezed = resizeDockGroup(
      DEFAULT_DOCK_TREE,
      [],
      new Map([
        [0, 0.97],
        [1, 0.03],
      ]),
    );
    const layout = layoutDock(visibleDockTree(squeezed, everyPane), BOUNDS, GAP, minOf);
    expect(layout.panes.get('agents')?.width).toBe(290);
  });
});

describe('dock seams', () => {
  const layout = layoutDock(visibleDockTree(DEFAULT_DOCK_TREE, everyPane), BOUNDS, GAP, minOf);
  const rowSeam = layout.seams.find((seam) => seam.direction === 'row');
  if (rowSeam === undefined) throw new Error('expected a row seam');

  test('a drag past a minimum stops at it', () => {
    expect(clampDockSeam(rowSeam, 10)).toBe(340);
    const pair = (rowSeam.lengths[0] ?? 0) + (rowSeam.lengths[1] ?? 0);
    expect(clampDockSeam(rowSeam, pair)).toBe(pair - 290);
  });

  test('moving a seam keeps the other units and lands where it was dropped', () => {
    const shares = dockSeamShares(rowSeam, 700);
    expect([...shares.values()].reduce((sum, share) => sum + share, 0)).toBeCloseTo(1);
    const resized = resizeDockGroup(DEFAULT_DOCK_TREE, rowSeam.path, shares);
    const after = layoutDock(visibleDockTree(resized, everyPane), BOUNDS, GAP, minOf);
    expect(after.panes.get('editor')?.width).toBe(700);
    expect(after.panes.get('agents')?.width).toBe(BOUNDS.width - 700 - GAP);
  });

  test('reports the share of the pane after it as a percentage within its limits', () => {
    const value = dockSeamPercent(rowSeam);
    const pair = (rowSeam.lengths[0] ?? 0) + (rowSeam.lengths[1] ?? 0);
    expect(value.now).toBe(Math.round(((rowSeam.lengths[1] ?? 0) / pair) * 100));
    expect(value.min).toBeLessThanOrEqual(value.now);
    expect(value.now).toBeLessThanOrEqual(value.max);
    expect(value.max).toBeLessThanOrEqual(100);
    expect(value.min).toBeGreaterThanOrEqual(0);
  });
});

describe('a pane held at a length in pixels', () => {
  function layoutIn(bounds: DockRect, isVisible: (pane: PaneId) => boolean = everyPane) {
    return (tree: DockNode, opened: readonly PaneId[] = []): DockLayout =>
      layoutDock(
        visibleDockTree(tree, (pane) => isVisible(pane) || opened.includes(pane)),
        bounds,
        GAP,
        minOf,
      );
  }
  const wide = layoutIn(BOUNDS);
  const narrow = layoutIn({ ...BOUNDS, width: 1000 });
  const onLeft = moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'agents', 'start', 0.3);

  test('reads the side and width the pane takes on screen', () => {
    expect(dockPaneLength(wide, onLeft, 'agents')).toEqual({
      edge: 'start',
      lengthPx: wide(onLeft).panes.get('agents')?.width,
    });
    expect(dockPaneLength(() => EMPTY_DOCK_LAYOUT, onLeft, 'agents')).toBeNull();
  });

  test('a dock of another width shows the pane at the same width', () => {
    const held = { edge: 'start' as const, lengthPx: 439 };
    const fitted = withDockPaneLength(onLeft, 'agents', held, narrow);
    expect(dockPaneLength(narrow, fitted, 'agents')).toEqual(held);
    const back = withDockPaneLength(fitted, 'agents', held, wide);
    expect(dockPaneLength(wide, back, 'agents')).toEqual(held);
  });

  test('moves the pane to the side it is held on', () => {
    const held = { edge: 'start' as const, lengthPx: 400 };
    const fitted = withDockPaneLength(DEFAULT_DOCK_TREE, 'agents', held, wide);
    expect(dockPaneLength(wide, fitted, 'agents')).toEqual(held);
  });

  test('a pane held on the bottom edge keeps its height in docks of two sizes', () => {
    const noTerminal = (pane: PaneId) => pane !== 'terminal';
    const tall = layoutIn(BOUNDS, noTerminal);
    const short = layoutIn({ ...BOUNDS, width: 1000, height: 600 }, noTerminal);
    const atBottom = moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'agents', 'bottom', 0.5);
    const held = { edge: 'bottom' as const, lengthPx: 300 };

    const inTall = withDockPaneLength(atBottom, 'agents', held, tall);
    expect(tall(inTall).panes.get('agents')).toMatchObject({ width: 1200, height: 300 });
    expect(dockPaneLength(tall, inTall, 'agents')).toMatchObject(held);

    const inShort = withDockPaneLength(inTall, 'agents', held, short);
    expect(short(inShort).panes.get('agents')).toMatchObject({ width: 1000, height: 300 });
    expect(dockPaneLength(short, inShort, 'agents')).toMatchObject(held);
  });

  test('counts only the panes on screen', () => {
    const agentsAndEditor = layoutIn(BOUNDS, (pane) => pane !== 'terminal');
    const held = { edge: 'end' as const, lengthPx: 500 };
    const fitted = withDockPaneLength(DEFAULT_DOCK_TREE, 'agents', held, agentsAndEditor);
    expect(dockPaneLength(agentsAndEditor, fitted, 'agents')).toEqual(held);
  });

  test('a dock too small for the width leaves the other panes their minimum', () => {
    const editorAndAgents = layoutIn({ ...BOUNDS, width: 800 }, (pane) => pane !== 'terminal');
    const fitted = withDockPaneLength(
      DEFAULT_DOCK_TREE,
      'agents',
      { edge: 'end', lengthPx: 700 },
      editorAndAgents,
    );
    expect(dockPaneLength(editorAndAgents, fitted, 'agents')).toEqual({
      edge: 'end',
      lengthPx: 800 - GAP - MINS.editor.width,
    });
  });

  test('leaves the tree alone while the pane is off screen', () => {
    const agentsHidden = layoutIn(BOUNDS, (pane) => pane !== 'agents');
    expect(
      withDockPaneLength(onLeft, 'agents', { edge: 'start', lengthPx: 400 }, agentsHidden),
    ).toBe(onLeft);
  });

  describe('held on its side of the editor', () => {
    const closed = layoutIn(BOUNDS, (pane) => pane !== 'terminal');
    const agentsIn = (layout: DockLayout) => layout.panes.get('agents');
    const terminalOnRight = moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end', 0.4);

    test.each<[string, DockNode]>([
      ['left of the editor', moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'editor', 'start', 0.4)],
      ['right of the editor', moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'editor', 'end', 0.4)],
      ['above the editor', moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'editor', 'top', 0.4)],
      ['below the editor', moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'editor', 'bottom', 0.4)],
      ['swapped with the editor', swapDockPanes(DEFAULT_DOCK_TREE, 'agents', 'editor')],
    ])(
      'dropped %s while the terminal is closed, it takes the same place in a dock with its terminal below or on the right',
      (_place, dropped) => {
        const held = dockPaneLength(closed, dropped, 'agents');
        if (held === null) throw new Error('The dropped pane has no place');
        for (const next of [DEFAULT_DOCK_TREE, terminalOnRight]) {
          const landed = withDockPaneLength(next, 'agents', held, closed);
          expect(agentsIn(closed(landed))).toEqual(agentsIn(closed(dropped)));
        }
      },
    );

    const besideTerminal = {
      edge: 'bottom' as const,
      lengthPx: 260,
      terminal: { edge: 'end' as const, lengthPx: 420 },
    };

    test('reads the height of the row it shares with the terminal and its width in that row', () => {
      const tree = moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'terminal', 'end', 0.5);
      const agents = agentsIn(wide(tree));
      expect(dockPaneLength(wide, tree, 'agents')).toEqual({
        edge: 'bottom',
        lengthPx: agents?.height,
        terminal: { edge: 'end', lengthPx: agents?.width },
      });
    });

    test('stays above a terminal below the editor once that terminal opens', () => {
      const dropped = moveDockPane(DEFAULT_DOCK_TREE, 'agents', 'editor', 'bottom', 0.4);
      const held = dockPaneLength(closed, dropped, 'agents');
      if (held === null) throw new Error('The dropped pane has no place');
      const { panes } = wide(withDockPaneLength(DEFAULT_DOCK_TREE, 'agents', held, closed));
      expect(panes.get('agents')?.y).toBeGreaterThan(panes.get('editor')?.y ?? Number.NaN);
      expect(panes.get('terminal')?.y).toBeGreaterThan(panes.get('agents')?.y ?? Number.NaN);
    });

    test('keeps a width narrower than the terminal minimum while it is stacked with a closed terminal', () => {
      const stacked = moveDockPane(terminalOnRight, 'agents', 'terminal', 'top', 0.5);
      const held = {
        edge: 'end' as const,
        lengthPx: 300,
        terminal: { edge: 'top' as const, lengthPx: 400 },
      };
      const landed = withDockPaneLength(stacked, 'agents', held, closed);
      expect(agentsIn(closed(landed))).toMatchObject({ width: 300 });
      expect(dockPaneLength(closed, landed, 'agents')).toMatchObject({
        edge: 'end',
        lengthPx: 300,
      });
    });

    test('joins the row of a terminal below the editor, and fills it while that terminal is closed', () => {
      const landed = withDockPaneLength(DEFAULT_DOCK_TREE, 'agents', besideTerminal, wide);
      expect(agentsIn(wide(landed))).toEqual({ x: 780, y: 540, width: 420, height: 260 });
      expect(wide(landed).panes.get('terminal')).toMatchObject({ x: 0, y: 540, height: 260 });
      expect(agentsIn(closed(landed))).toEqual({ x: 0, y: 540, width: 1200, height: 260 });
    });

    test('stays below the editor and leaves alone a terminal on the right', () => {
      const landed = withDockPaneLength(terminalOnRight, 'agents', besideTerminal, wide);
      expect(agentsIn(wide(landed))).toEqual({ x: 0, y: 540, width: 1200, height: 260 });
      expect(wide(landed).panes.get('terminal')).toMatchObject({ y: 0, height: 532 });
    });

    test('leaves a terminal across the whole bottom where it is', () => {
      const tree = moveDockPaneToEdge(DEFAULT_DOCK_TREE, 'terminal', 'bottom', 0.3);
      const landed = withDockPaneLength(tree, 'agents', { edge: 'end', lengthPx: 400 }, wide);
      expect(wide(landed).panes.get('terminal')).toEqual(wide(tree).panes.get('terminal'));
      expect(agentsIn(wide(landed))).toMatchObject({ x: 800, y: 0, width: 400 });
    });
  });
});
