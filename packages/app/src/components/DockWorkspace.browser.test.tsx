import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { DockExtent, DockLayout, DockPaneLength } from '@/lib/dock-layout';
import { DEFAULT_DOCK_TREE, type DockNode, moveDockPane } from '@/lib/dock-tree';
import type { PaneId } from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { type DockHeldPane, DockWorkspace } from './DockWorkspace';

withAppStylesheet();

const WIDTH = 1200;
const HEIGHT = 800;
const GAP = 8;
const MINS: Record<PaneId, DockExtent> = {
  editor: { width: 340, height: 180 },
  agents: { width: 290, height: 170 },
  terminal: { width: 325, height: 120 },
};
const LABELS: Record<PaneId, string> = { editor: 'Editor', agents: 'Agents', terminal: 'Terminal' };
const EVERY_PANE: Record<PaneId, boolean> = { editor: true, agents: true, terminal: true };

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement('div');
  host.style.cssText = 'display:flex;position:fixed;inset:0 auto auto 0';
  host.style.width = `${WIDTH}px`;
  host.style.height = `${HEIGHT}px`;
  document.body.append(host);
});

afterEach(() => {
  cleanup();
  host.remove();
});

function render(ui: Parameters<typeof renderWithI18n>[0]) {
  return renderWithI18n(ui, { container: host });
}

function unit(pane: PaneId): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-dock-unit="${pane}"]`);
  if (element === null) throw new Error(`no ${pane} unit`);
  return element;
}

function px(
  element: HTMLElement,
  property: 'width' | 'height' | 'insetInlineStart' | 'insetBlockStart',
) {
  return Number.parseFloat(getComputedStyle(element)[property]);
}

function Workspace({
  tree,
  visible = EVERY_PANE,
  onTreeChange = () => {},
  onLayoutChange,
  units,
  redockable,
  heldPane,
}: {
  tree: DockNode;
  visible?: Record<PaneId, boolean>;
  onTreeChange?: (update: (tree: DockNode) => DockNode) => void;
  onLayoutChange?: (layout: DockLayout) => void;
  units?: Record<PaneId, ReactNode>;
  redockable?: boolean;
  heldPane?: DockHeldPane;
}) {
  return (
    <DockWorkspace
      tree={tree}
      visible={visible}
      units={units ?? { editor: 'editor', agents: 'agents', terminal: 'terminal' }}
      gap={GAP}
      minExtent={(pane) => MINS[pane]}
      paneLabel={(pane) => LABELS[pane]}
      onTreeChange={onTreeChange}
      onLayoutChange={onLayoutChange}
      redockable={redockable}
      heldPane={heldPane}
    />
  );
}

const HEADED_UNITS: Record<PaneId, ReactNode> = {
  editor: (
    <header data-dock-handle="" data-testid="editor-handle">
      Editor tabs
    </header>
  ),
  agents: (
    <header data-dock-handle="" data-testid="agents-handle">
      Agent chats
      <button type="button">New chat</button>
    </header>
  ),
  terminal: (
    <header data-dock-handle="" data-testid="terminal-handle">
      Terminal sessions
    </header>
  ),
};

function RedockHarness({ visible }: { visible?: Record<PaneId, boolean> }) {
  const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
  return (
    <Workspace
      tree={tree}
      visible={visible}
      onTreeChange={setTree}
      units={HEADED_UNITS}
      redockable
    />
  );
}

interface Box {
  readonly start: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function box(pane: PaneId): Box {
  return boxOf(unit(pane));
}

function boxOf(element: HTMLElement): Box {
  return {
    start: px(element, 'insetInlineStart'),
    top: px(element, 'insetBlockStart'),
    width: px(element, 'width'),
    height: px(element, 'height'),
  };
}

function dragHeader(
  pane: PaneId,
  to: { clientX: number; clientY: number },
  { release = true }: { release?: boolean } = {},
) {
  const from = box(pane);
  const handle = screen.getByTestId(`${pane}-handle`);
  const start = { clientX: from.start + 20, clientY: from.top + 10 };
  fireEvent.pointerDown(handle, { button: 0, buttons: 1, pointerId: 7, ...start });
  fireEvent.pointerMove(handle, { buttons: 1, pointerId: 7, ...to });
  if (release) fireEvent.pointerUp(handle, { pointerId: 7, ...to });
}

function chip(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('[data-dock-drag-chip]');
}

function dropZone(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-dock-drop-zone]');
}

describe('DockWorkspace', () => {
  test('places each unit from the tree, with the gap between them', () => {
    render(<Workspace tree={DEFAULT_DOCK_TREE} />);
    const editor = unit('editor');
    const terminal = unit('terminal');
    const agents = unit('agents');
    expect(px(editor, 'insetInlineStart')).toBe(0);
    expect(px(agents, 'insetInlineStart')).toBe(px(editor, 'width') + GAP);
    expect(px(agents, 'insetInlineStart') + px(agents, 'width')).toBe(WIDTH);
    expect(px(terminal, 'insetBlockStart')).toBe(px(editor, 'height') + GAP);
    expect(px(terminal, 'insetBlockStart') + px(terminal, 'height')).toBe(HEIGHT);
  });

  test('lays the units out again when the workspace is resized, keeping their shares', async () => {
    render(<Workspace tree={DEFAULT_DOCK_TREE} />);
    const agentsShare = px(unit('agents'), 'width') / (WIDTH - GAP);

    host.style.width = '1100px';
    host.style.height = '600px';
    await waitFor(() => expect(px(unit('agents'), 'height')).toBe(600));

    expect(px(unit('agents'), 'insetInlineStart') + px(unit('agents'), 'width')).toBe(1100);
    expect(px(unit('agents'), 'height')).toBe(600);
    expect(px(unit('terminal'), 'insetBlockStart') + px(unit('terminal'), 'height')).toBe(600);
    expect(px(unit('agents'), 'width') / (1100 - GAP)).toBeCloseTo(agentsShare, 2);
  });

  test('keeps a pane that is off inside the workspace when the workspace narrows', async () => {
    const { rerender } = render(<Workspace tree={DEFAULT_DOCK_TREE} />);
    rerender(<Workspace tree={DEFAULT_DOCK_TREE} visible={{ ...EVERY_PANE, agents: false }} />);
    const agents = unit('agents');
    expect(px(agents, 'insetInlineStart')).toBeGreaterThan(600);

    host.style.width = '600px';
    host.style.height = '500px';
    await waitFor(() => expect(px(unit('editor'), 'width')).toBe(600));

    expect(getComputedStyle(agents).visibility).toBe('hidden');
    expect(px(agents, 'insetInlineStart') + px(agents, 'width')).toBeLessThanOrEqual(600);
    expect(px(agents, 'insetBlockStart') + px(agents, 'height')).toBeLessThanOrEqual(500);
    expect(px(unit('editor'), 'insetInlineStart') + px(unit('editor'), 'width')).toBe(600);
  });

  test('hides a pane that was never on and gives its room to the others', () => {
    render(<Workspace tree={DEFAULT_DOCK_TREE} visible={{ ...EVERY_PANE, terminal: false }} />);
    expect(unit('terminal').hidden).toBe(true);
    expect(unit('terminal').hasAttribute('inert')).toBe(true);
    expect(px(unit('editor'), 'height')).toBe(HEIGHT);
    expect(screen.getAllByRole('separator')).toHaveLength(1);
  });

  test('keeps a pane that turns off at its last size, invisible and inert, so its content does not reflow', () => {
    const { rerender } = render(<Workspace tree={DEFAULT_DOCK_TREE} />);
    const width = px(unit('editor'), 'width');
    const height = px(unit('editor'), 'height');
    rerender(<Workspace tree={DEFAULT_DOCK_TREE} visible={{ ...EVERY_PANE, editor: false }} />);
    const editor = unit('editor');
    expect(editor.hidden).toBe(false);
    expect(editor.hasAttribute('inert')).toBe(true);
    expect(getComputedStyle(editor).visibility).toBe('hidden');
    expect(px(editor, 'width')).toBe(width);
    expect(px(editor, 'height')).toBe(height);
    expect(px(unit('terminal'), 'insetBlockStart')).toBe(0);
  });

  test('names each seam after the pane it resizes and reports its position', () => {
    render(<Workspace tree={DEFAULT_DOCK_TREE} />);
    const agentsSeam = screen.getByRole('separator', { name: 'Resize Agents' });
    expect(agentsSeam.getAttribute('aria-orientation')).toBe('vertical');
    expect(agentsSeam.getAttribute('aria-controls')).toBe('dock-unit-agents');
    const terminalSeam = screen.getByRole('separator', { name: 'Resize Terminal' });
    expect(terminalSeam.getAttribute('aria-orientation')).toBe('horizontal');
    expect(terminalSeam.getAttribute('aria-controls')).toBe('dock-unit-terminal');
    const now = Number(agentsSeam.getAttribute('aria-valuenow'));
    expect(now).toBe(Math.round((px(unit('agents'), 'width') / (WIDTH - GAP)) * 100));
    expect(now).toBeGreaterThanOrEqual(Number(agentsSeam.getAttribute('aria-valuemin')));
    expect(now).toBeLessThanOrEqual(Number(agentsSeam.getAttribute('aria-valuemax')));
  });

  test('arrow keys move a seam by a step, Home shrinks the pane it names to its minimum and End grows it to its maximum', () => {
    function Harness() {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      return <Workspace tree={tree} onTreeChange={setTree} />;
    }
    render(<Harness />);
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');
    fireEvent.keyDown(seam, { key: 'ArrowRight' });
    expect(px(unit('editor'), 'width')).toBe(before + 16);
    fireEvent.keyDown(seam, { key: 'ArrowLeft', shiftKey: true });
    expect(px(unit('editor'), 'width')).toBe(before + 16 - 64);
    fireEvent.keyDown(seam, { key: 'Home' });
    expect(px(unit('agents'), 'width')).toBe(MINS.agents.width);
    expect(seam.getAttribute('aria-valuenow')).toBe(seam.getAttribute('aria-valuemin'));
    fireEvent.keyDown(seam, { key: 'End' });
    expect(px(unit('editor'), 'width')).toBe(MINS.editor.width);
    expect(seam.getAttribute('aria-valuenow')).toBe(seam.getAttribute('aria-valuemax'));
  });

  test('up and down arrows move a seam between stacked panes', () => {
    function Harness() {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      return <Workspace tree={tree} onTreeChange={setTree} />;
    }
    render(<Harness />);
    const seam = screen.getByRole('separator', { name: 'Resize Terminal' });
    const before = px(unit('editor'), 'height');
    fireEvent.keyDown(seam, { key: 'ArrowUp' });
    expect(px(unit('editor'), 'height')).toBe(before - 16);
    fireEvent.keyDown(seam, { key: 'ArrowDown', shiftKey: true });
    expect(px(unit('editor'), 'height')).toBe(before - 16 + 64);
    fireEvent.keyDown(seam, { key: 'ArrowLeft' });
    expect(px(unit('editor'), 'height')).toBe(before - 16 + 64);
  });

  test.each(['altKey', 'ctrlKey', 'metaKey'] as const)(
    'a seam key pressed with %s leaves the layout alone and reaches the shortcut that owns it',
    (modifier) => {
      function Harness() {
        const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
        return <Workspace tree={tree} onTreeChange={setTree} />;
      }
      render(<Harness />);
      const agentsSeam = screen.getByRole('separator', { name: 'Resize Agents' });
      const terminalSeam = screen.getByRole('separator', { name: 'Resize Terminal' });
      const width = px(unit('editor'), 'width');
      const height = px(unit('editor'), 'height');
      for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
        expect(fireEvent.keyDown(agentsSeam, { key, [modifier]: true })).toBe(true);
      }
      for (const key of ['ArrowUp', 'ArrowDown']) {
        expect(fireEvent.keyDown(terminalSeam, { key, [modifier]: true, shiftKey: true })).toBe(
          true,
        );
      }
      expect(px(unit('editor'), 'width')).toBe(width);
      expect(px(unit('editor'), 'height')).toBe(height);
      fireEvent.keyDown(agentsSeam, { key: 'ArrowRight' });
      expect(px(unit('editor'), 'width')).toBe(width + 16);
    },
  );

  test('right to left, the arrow toward the start grows the pane before the seam', () => {
    host.dir = 'rtl';
    function Harness() {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      return <Workspace tree={tree} onTreeChange={setTree} />;
    }
    render(<Harness />);
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');
    fireEvent.keyDown(seam, { key: 'ArrowLeft' });
    expect(px(unit('editor'), 'width')).toBe(before + 16);
  });

  test('a switch to right to left after mount turns the arrow keys and a drag around', () => {
    function Harness() {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      return <Workspace tree={tree} onTreeChange={setTree} />;
    }
    render(<Harness />);
    host.dir = 'rtl';
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');

    fireEvent.keyDown(seam, { key: 'ArrowLeft' });
    expect(px(unit('editor'), 'width')).toBe(before + 16);

    fireEvent.pointerDown(seam, { button: 0, pointerId: 1, clientX: 500 });
    fireEvent.pointerMove(seam, { pointerId: 1, clientX: 470 });
    fireEvent.pointerUp(seam, { pointerId: 1, clientX: 470 });
    expect(px(unit('editor'), 'width')).toBe(before + 16 + 30);
  });

  test('a drag whose seam goes away ends, and the remaining units take the pointer again', () => {
    const onTreeChange = vi.fn();
    const { rerender } = render(<Workspace tree={DEFAULT_DOCK_TREE} onTreeChange={onTreeChange} />);
    const workspace = document.querySelector('[data-dock-workspace]');
    const seam = screen.getByRole('separator', { name: 'Resize Terminal' });
    fireEvent.pointerDown(seam, { button: 0, pointerId: 1, clientY: 500 });
    fireEvent.pointerMove(seam, { pointerId: 1, clientY: 450 });
    expect(workspace?.hasAttribute('data-dragging')).toBe(true);
    expect(getComputedStyle(unit('editor')).pointerEvents).toBe('none');

    rerender(
      <Workspace
        tree={DEFAULT_DOCK_TREE}
        visible={{ ...EVERY_PANE, terminal: false }}
        onTreeChange={onTreeChange}
      />,
    );

    expect(screen.queryByRole('separator', { name: 'Resize Terminal' })).toBeNull();
    expect(workspace?.hasAttribute('data-dragging')).toBe(false);
    expect(getComputedStyle(unit('editor')).pointerEvents).toBe('auto');
    expect(getComputedStyle(unit('agents')).pointerEvents).toBe('auto');
    fireEvent.pointerUp(window, { pointerId: 1, clientY: 450 });
    expect(onTreeChange).not.toHaveBeenCalled();
  });

  test('a drag follows the pointer anywhere in the window and ends on its release there', () => {
    function Harness({ visible }: { visible: Record<PaneId, boolean> }) {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      return <Workspace tree={tree} visible={visible} onTreeChange={setTree} />;
    }
    const { rerender } = render(<Harness visible={EVERY_PANE} />);
    const workspace = document.querySelector('[data-dock-workspace]');
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');
    fireEvent.pointerDown(seam, { button: 0, pointerId: 1, clientX: before });
    rerender(<Harness visible={{ ...EVERY_PANE, terminal: false }} />);

    fireEvent.pointerMove(window, { pointerId: 1, clientX: before - 100 });
    expect(px(unit('editor'), 'width')).toBe(before - 100);
    fireEvent.pointerUp(window, { pointerId: 1, clientX: before - 100 });

    expect(workspace?.hasAttribute('data-dragging')).toBe(false);
    expect(px(unit('editor'), 'width')).toBe(before - 100);
  });

  test('a drag ends when the tree changes under it, and its release keeps the new tree', () => {
    let replaceTree: (tree: DockNode) => void = () => {};
    let ownerTree: DockNode = DEFAULT_DOCK_TREE;
    function Harness() {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      replaceTree = setTree;
      ownerTree = tree;
      return <Workspace tree={tree} onTreeChange={setTree} />;
    }
    render(<Harness />);
    const workspace = document.querySelector('[data-dock-workspace]');
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');
    fireEvent.pointerDown(seam, { button: 0, pointerId: 1, clientX: before });
    fireEvent.pointerMove(seam, { pointerId: 1, clientX: before - 100 });
    expect(workspace?.hasAttribute('data-dragging')).toBe(true);

    const moved = moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end');
    act(() => replaceTree(moved));
    expect(workspace?.hasAttribute('data-dragging')).toBe(false);
    fireEvent.pointerUp(seam, { pointerId: 1, clientX: before - 100 });

    expect(ownerTree).toBe(moved);
  });

  test('a resize handed to the owner leaves alone any tree but the one it measured', () => {
    const onTreeChange = vi.fn();
    render(<Workspace tree={DEFAULT_DOCK_TREE} onTreeChange={onTreeChange} />);
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Agents' }), {
      key: 'ArrowLeft',
    });
    const update = onTreeChange.mock.calls[0]?.[0] as ((tree: DockNode) => DockNode) | undefined;
    if (update === undefined) throw new Error('the seam handed the owner no resize');
    const moved = moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end');

    expect(update(moved)).toBe(moved);
    expect(update(DEFAULT_DOCK_TREE)).not.toBe(DEFAULT_DOCK_TREE);
  });

  test('a click on a seam, or a key that would push it past its bound, leaves the tree alone', () => {
    const changes: unknown[] = [];
    function Harness() {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      return (
        <Workspace
          tree={tree}
          onTreeChange={(next) => {
            changes.push(next);
            setTree(next);
          }}
        />
      );
    }
    render(<Harness />);
    const workspace = document.querySelector('[data-dock-workspace]');
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });

    fireEvent.pointerDown(seam, { button: 0, pointerId: 1, clientX: 500 });
    expect(workspace?.hasAttribute('data-dragging')).toBe(true);
    fireEvent.pointerUp(seam, { pointerId: 1, clientX: 500 });
    expect(workspace?.hasAttribute('data-dragging')).toBe(false);
    expect(changes).toHaveLength(0);

    fireEvent.keyDown(seam, { key: 'Home' });
    expect(changes).toHaveLength(1);
    fireEvent.keyDown(seam, { key: 'Home' });
    expect(changes).toHaveLength(1);
  });

  test('a focused seam keeps focus when hiding a pane or moving the terminal changes what it follows', () => {
    const right = moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end');
    const { rerender } = render(<Workspace tree={DEFAULT_DOCK_TREE} />);
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    act(() => seam.focus());
    expect(document.activeElement).toBe(seam);

    rerender(<Workspace tree={DEFAULT_DOCK_TREE} visible={{ ...EVERY_PANE, terminal: false }} />);
    expect(document.activeElement).toBe(seam);
    expect(seam.getAttribute('aria-label')).toBe('Resize Agents');

    rerender(<Workspace tree={right} />);
    expect(document.activeElement).toBe(seam);

    rerender(<Workspace tree={right} visible={{ ...EVERY_PANE, terminal: false }} />);
    expect(document.activeElement).toBe(seam);
    expect(seam.getAttribute('aria-label')).toBe('Resize Agents');
  });

  test('units and seams sit in document order the way they are arranged, and a placement move moves no unit', () => {
    function order() {
      return Array.from(
        document.querySelectorAll('[data-dock-workspace] [data-dock-unit], [role="separator"]'),
        (element) => element.getAttribute('data-dock-unit') ?? element.getAttribute('aria-label'),
      );
    }
    const { rerender } = render(<Workspace tree={DEFAULT_DOCK_TREE} />);
    expect(order()).toEqual(['editor', 'Resize Terminal', 'terminal', 'Resize Agents', 'agents']);
    const workspace = document.querySelector('[data-dock-workspace]');
    if (workspace === null) throw new Error('no dock workspace');
    const removed: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) removed.push(...record.removedNodes);
    });
    observer.observe(workspace, { childList: true });

    rerender(<Workspace tree={moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end')} />);
    for (const record of observer.takeRecords()) removed.push(...record.removedNodes);
    observer.disconnect();

    expect(order()).toEqual(['editor', 'Resize Terminal', 'terminal', 'Resize Agents', 'agents']);
    expect(
      removed.filter((node) => node instanceof HTMLElement && node.hasAttribute('data-dock-unit')),
    ).toEqual([]);
  });

  test('a pointer drag previews the move, stops at a minimum, comes back from it, and commits once on release', () => {
    const onTreeChange = vi.fn();
    render(<Workspace tree={DEFAULT_DOCK_TREE} onTreeChange={onTreeChange} />);
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');
    fireEvent.pointerDown(seam, { button: 0, pointerId: 1, clientX: before });
    fireEvent.pointerMove(seam, { pointerId: 1, clientX: before - 100 });
    expect(px(unit('editor'), 'width')).toBe(before - 100);
    fireEvent.pointerMove(seam, { pointerId: 1, clientX: WIDTH });
    expect(px(unit('agents'), 'width')).toBe(MINS.agents.width);
    fireEvent.pointerMove(seam, { pointerId: 1, clientX: before - 50 });
    expect(px(unit('editor'), 'width')).toBe(before - 50);
    expect(onTreeChange).not.toHaveBeenCalled();
    fireEvent.pointerUp(seam, { pointerId: 1, clientX: before - 50 });
    expect(onTreeChange).toHaveBeenCalledTimes(1);
  });

  test('a drag with a button other than the primary one does nothing', () => {
    const onTreeChange = vi.fn();
    render(<Workspace tree={DEFAULT_DOCK_TREE} onTreeChange={onTreeChange} />);
    const workspace = document.querySelector('[data-dock-workspace]');
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');
    fireEvent.pointerDown(seam, { button: 2, pointerId: 1, clientX: before });
    expect(workspace?.hasAttribute('data-dragging')).toBe(false);
    fireEvent.pointerMove(seam, { pointerId: 1, clientX: before - 100 });
    fireEvent.pointerUp(seam, { pointerId: 1, clientX: before - 100 });
    expect(px(unit('editor'), 'width')).toBe(before);
    expect(onTreeChange).not.toHaveBeenCalled();
  });

  test('another pointer neither moves nor ends a drag', () => {
    function Harness() {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      return <Workspace tree={tree} onTreeChange={setTree} />;
    }
    render(<Harness />);
    const workspace = document.querySelector('[data-dock-workspace]');
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');
    fireEvent.pointerDown(seam, { button: 0, pointerId: 1, clientX: before });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: before - 200 });
    fireEvent.pointerCancel(window, { pointerId: 2 });
    fireEvent.pointerUp(window, { pointerId: 2, clientX: before - 200 });
    expect(workspace?.hasAttribute('data-dragging')).toBe(true);
    expect(px(unit('editor'), 'width')).toBe(before);

    fireEvent.pointerMove(window, { pointerId: 1, clientX: before - 100 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: before - 100 });
    expect(workspace?.hasAttribute('data-dragging')).toBe(false);
    expect(px(unit('editor'), 'width')).toBe(before - 100);
  });

  test('a workspace unmounted mid-drag hands the owner nothing when the pointer moves on or lifts', () => {
    const onTreeChange = vi.fn();
    const { unmount } = render(<Workspace tree={DEFAULT_DOCK_TREE} onTreeChange={onTreeChange} />);
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');
    fireEvent.pointerDown(seam, { button: 0, pointerId: 1, clientX: before });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: before - 100 });
    expect(document.querySelector('[data-dock-workspace]')?.hasAttribute('data-dragging')).toBe(
      true,
    );

    unmount();
    fireEvent.pointerMove(window, { pointerId: 1, clientX: before - 150 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: before - 150 });

    expect(onTreeChange).not.toHaveBeenCalled();
  });

  test('a cancelled drag puts the seam back', () => {
    const onTreeChange = vi.fn();
    render(<Workspace tree={DEFAULT_DOCK_TREE} onTreeChange={onTreeChange} />);
    const seam = screen.getByRole('separator', { name: 'Resize Agents' });
    const before = px(unit('editor'), 'width');
    fireEvent.pointerDown(seam, { button: 0, pointerId: 1, clientX: before });
    fireEvent.pointerMove(seam, { pointerId: 1, clientX: before - 100 });
    fireEvent.pointerCancel(seam, { pointerId: 1 });
    expect(px(unit('editor'), 'width')).toBe(before);
    expect(onTreeChange).not.toHaveBeenCalled();
  });

  test('reports the layout it drew', () => {
    const onLayoutChange = vi.fn();
    render(<Workspace tree={DEFAULT_DOCK_TREE} onLayoutChange={onLayoutChange} />);
    const layout = onLayoutChange.mock.calls.at(-1)?.[0] as DockLayout;
    expect([...layout.panes.keys()].toSorted()).toEqual(['agents', 'editor', 'terminal']);
  });

  test('keeps each unit mounted when the tree moves it', () => {
    let mounts = 0;
    function Counter({ name }: { name: string }) {
      const [id] = useState(() => {
        mounts += 1;
        return mounts;
      });
      return <span data-testid={name}>{id}</span>;
    }
    const units = {
      editor: <Counter name="editor-content" />,
      agents: <Counter name="agents-content" />,
      terminal: <Counter name="terminal-content" />,
    };
    const { rerender } = render(<Workspace tree={DEFAULT_DOCK_TREE} units={units} />);
    expect(mounts).toBe(3);
    act(() => {
      rerender(
        <Workspace
          tree={moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'agents', 'top')}
          units={units}
        />,
      );
    });
    expect(mounts).toBe(3);
    expect(px(unit('terminal'), 'insetInlineStart')).toBe(px(unit('agents'), 'insetInlineStart'));
  });
});

describe('DockWorkspace re-docking', () => {
  test('dragging a tab strip onto the start edge of another unit docks it where the outline shows', () => {
    render(<RedockHarness />);
    const editor = box('editor');
    const target = { clientX: editor.start + 10, clientY: editor.top + editor.height / 2 };

    dragHeader('agents', target, { release: false });
    const zone = dropZone();
    expect(zone?.dataset).toMatchObject({ dockDropZone: 'start', dockDropPane: 'editor' });
    if (zone === null) throw new Error('no drop zone outlined');
    const outline = boxOf(zone);
    expect(chip()?.textContent).toBe('Agents');
    expect(document.querySelector('[data-redocking="agents"]')).not.toBeNull();
    fireEvent.pointerUp(screen.getByTestId('agents-handle'), { pointerId: 7, ...target });

    const agents = box('agents');
    const moved = box('editor');
    expect(agents).toEqual(outline);
    expect(agents.start).toBe(editor.start);
    expect(agents.top).toBe(moved.top);
    expect(moved.start).toBeGreaterThan(agents.start);
    expect(box('terminal').width).toBe(WIDTH);
    expect(chip()).toBeNull();
    expect(dropZone()).toBeNull();
  });

  test('dropping a tab strip on the middle of another unit trades the two places', () => {
    render(<RedockHarness />);
    const editor = box('editor');
    const agents = box('agents');

    dragHeader('agents', {
      clientX: editor.start + editor.width / 2,
      clientY: editor.top + editor.height / 2,
    });

    expect(box('agents')).toEqual(editor);
    expect(box('editor')).toEqual(agents);
  });

  test('a tab strip that moves its pane does not move the desktop window, and one that cannot does', () => {
    const strip = (
      <header data-dock-handle="" data-electron-drag="" className="[-webkit-app-region:drag]">
        <div data-electron-drag="" className="[-webkit-app-region:drag]">
          Editor tabs
        </div>
      </header>
    );
    const units = { ...HEADED_UNITS, editor: strip };
    const regions = () =>
      [...unit('editor').querySelectorAll('[data-electron-drag]')].map((element) =>
        getComputedStyle(element).getPropertyValue('-webkit-app-region'),
      );
    const { rerender } = render(<Workspace tree={DEFAULT_DOCK_TREE} units={units} redockable />);
    expect(regions()).toEqual(['no-drag', 'no-drag']);

    rerender(<Workspace tree={DEFAULT_DOCK_TREE} units={units} />);
    expect(regions()).toEqual(['drag', 'drag']);
  });

  test('a press on a control inside the tab strip starts no drag', () => {
    render(<RedockHarness />);
    const before = layoutBoxes();
    const editor = box('editor');
    const button = screen.getByRole('button', { name: 'New chat' });
    fireEvent.pointerDown(button, {
      button: 0,
      buttons: 1,
      pointerId: 7,
      clientX: 1100,
      clientY: 10,
    });
    fireEvent.pointerMove(button, {
      buttons: 1,
      pointerId: 7,
      clientX: editor.start + 10,
      clientY: 300,
    });
    expect(chip()).toBeNull();
    fireEvent.pointerUp(button, { pointerId: 7, clientX: editor.start + 10, clientY: 300 });

    expect(layoutBoxes()).toEqual(before);
  });

  test('a press that moves less than the start distance shows no drag and leaves the layout alone', () => {
    render(<RedockHarness />);
    const before = layoutBoxes();
    const agents = box('agents');
    const nudged = { clientX: agents.start + 22, clientY: agents.top + 11 };

    dragHeader('agents', nudged, { release: false });
    expect(chip()).toBeNull();
    expect(document.querySelector('[data-redocking]')).toBeNull();
    fireEvent.pointerUp(screen.getByTestId('agents-handle'), { pointerId: 7, ...nudged });

    expect(layoutBoxes()).toEqual(before);
  });

  test('Escape during a drag puts everything back and the release changes nothing', () => {
    render(<RedockHarness />);
    const before = layoutBoxes();
    const editor = box('editor');
    const target = { clientX: editor.start + 10, clientY: editor.top + 100 };

    dragHeader('agents', target, { release: false });
    expect(chip()).not.toBeNull();
    expect(fireEvent.keyDown(window, { key: 'Escape' })).toBe(false);
    expect(chip()).toBeNull();
    expect(dropZone()).toBeNull();
    expect(document.querySelector('[data-redocking]')).toBeNull();
    fireEvent.pointerUp(screen.getByTestId('agents-handle'), { pointerId: 7, ...target });

    expect(layoutBoxes()).toEqual(before);
  });

  test('a press whose release is lost to a context menu ends there, and a later release changes nothing', () => {
    render(<RedockHarness />);
    const before = layoutBoxes();
    const agents = box('agents');
    const editor = box('editor');
    const handle = screen.getByTestId('agents-handle');
    const target = { clientX: editor.start + 10, clientY: editor.top + editor.height / 2 };
    fireEvent.pointerDown(handle, {
      button: 0,
      buttons: 1,
      pointerId: 7,
      clientX: agents.start + 20,
      clientY: agents.top + 10,
    });
    fireEvent.contextMenu(handle);
    fireEvent.pointerMove(handle, { buttons: 1, pointerId: 7, ...target });
    expect(chip()).toBeNull();
    fireEvent.pointerUp(handle, { pointerId: 7, ...target });

    expect(layoutBoxes()).toEqual(before);
  });

  test('a move that arrives with the button already up ends the drag without a drop', () => {
    render(<RedockHarness />);
    const before = layoutBoxes();
    const editor = box('editor');
    const target = { clientX: editor.start + 10, clientY: editor.top + editor.height / 2 };

    dragHeader('agents', target, { release: false });
    expect(chip()).not.toBeNull();
    fireEvent.pointerMove(window, { buttons: 0, pointerId: 7, ...target });
    expect(chip()).toBeNull();
    expect(dropZone()).toBeNull();
    fireEvent.pointerUp(window, { pointerId: 7, ...target });

    expect(layoutBoxes()).toEqual(before);
  });

  test('with one unit showing, a header drag finds nowhere to go and starts nothing', () => {
    render(<RedockHarness visible={{ editor: true, agents: false, terminal: false }} />);
    const editor = box('editor');

    dragHeader(
      'editor',
      { clientX: editor.start + 300, clientY: editor.top + 300 },
      { release: false },
    );

    expect(chip()).toBeNull();
    expect(dropZone()).toBeNull();
  });

  test('right to left, a drop near the physical left of the editor docks at its end', () => {
    host.dir = 'rtl';
    render(<RedockHarness />);
    const editor = box('editor');
    const physicalLeft = WIDTH - (editor.start + editor.width);
    const target = { clientX: physicalLeft + 10, clientY: editor.top + editor.height / 2 };

    dragHeader('terminal', target, { release: false });
    expect(dropZone()?.dataset).toMatchObject({ dockDropZone: 'end', dockDropPane: 'editor' });
    fireEvent.pointerUp(screen.getByTestId('terminal-handle'), { pointerId: 7, ...target });

    expect(box('terminal').start).toBeGreaterThan(box('editor').start);
    expect(box('terminal').top).toBe(box('editor').top);
  });
});

function layoutBoxes() {
  return { editor: box('editor'), agents: box('agents'), terminal: box('terminal') };
}

describe('DockWorkspace holding the agents pane at a width', () => {
  function HeldHarness({
    held,
    visible,
    initialTree = DEFAULT_DOCK_TREE,
    redockable,
    units,
    temporary,
    onLengthChange,
  }: {
    held: DockPaneLength;
    visible?: Record<PaneId, boolean>;
    initialTree?: DockNode;
    redockable?: boolean;
    units?: Record<PaneId, ReactNode>;
    temporary?: boolean;
    onLengthChange: (length: DockPaneLength) => void;
  }) {
    const [tree, setTree] = useState<DockNode>(initialTree);
    const [length, setLength] = useState(held);
    return (
      <Workspace
        tree={tree}
        visible={visible}
        redockable={redockable}
        units={units}
        onTreeChange={setTree}
        heldPane={{
          pane: 'agents',
          arrangement: 'brain',
          length,
          temporary,
          onLengthChange: (next) => {
            setLength(next);
            onLengthChange(next);
          },
        }}
      />
    );
  }

  test('shows the pane at the held width and keeps it when the workspace is resized', async () => {
    const onLengthChange = vi.fn();
    render(<HeldHarness held={{ edge: 'end', lengthPx: 400 }} onLengthChange={onLengthChange} />);
    expect(px(unit('agents'), 'width')).toBe(400);

    host.style.width = '1000px';
    await waitFor(() => expect(px(unit('editor'), 'width')).toBe(1000 - GAP - 400));

    expect(px(unit('agents'), 'width')).toBe(400);
    expect(onLengthChange).not.toHaveBeenCalled();
  });

  test('a seam moved by the user hands the owner the new width, and the pane keeps it', () => {
    const onLengthChange = vi.fn();
    render(<HeldHarness held={{ edge: 'end', lengthPx: 400 }} onLengthChange={onLengthChange} />);

    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Agents' }), {
      key: 'ArrowRight',
    });

    expect(onLengthChange).toHaveBeenLastCalledWith({ edge: 'end', lengthPx: 384 });
    expect(px(unit('agents'), 'width')).toBe(384);
  });

  test('a pane shown only for now is not fitted to the held width, and the width a user then gives it is the one it keeps', () => {
    const held: DockPaneLength = { edge: 'end', lengthPx: 400 };
    const onLengthChange = vi.fn();
    const { rerender } = render(
      <HeldHarness held={held} temporary onLengthChange={onLengthChange} />,
    );
    const shared = px(unit('agents'), 'width');
    expect(shared).not.toBe(400);
    expect(onLengthChange).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Agents' }), {
      key: 'ArrowRight',
    });
    const chosen = px(unit('agents'), 'width');
    expect(chosen).toBeLessThan(shared);
    expect(onLengthChange.mock.calls).toEqual([[{ edge: 'end', lengthPx: chosen }]]);

    rerender(<HeldHarness held={held} temporary={false} onLengthChange={onLengthChange} />);
    expect(px(unit('agents'), 'width')).toBe(chosen);
    expect(onLengthChange).toHaveBeenCalledTimes(1);
  });

  test('a pane shown only for now takes the held width once it is opened on purpose', () => {
    const held: DockPaneLength = { edge: 'end', lengthPx: 400 };
    const { rerender } = render(<HeldHarness held={held} temporary onLengthChange={() => {}} />);
    expect(px(unit('agents'), 'width')).not.toBe(400);

    rerender(<HeldHarness held={held} temporary={false} onLengthChange={() => {}} />);
    expect(px(unit('agents'), 'width')).toBe(400);
  });

  test('a workspace too narrow for the held width shows the pane narrower, and it comes back when there is room', async () => {
    const onLengthChange = vi.fn();
    render(<HeldHarness held={{ edge: 'end', lengthPx: 900 }} onLengthChange={onLengthChange} />);
    expect(px(unit('agents'), 'width')).toBe(WIDTH - GAP - MINS.editor.width);

    host.style.width = '1400px';
    await waitFor(() => expect(px(unit('agents'), 'width')).toBe(900));

    expect(onLengthChange).not.toHaveBeenCalled();
  });

  test('a pane held beside the terminal fills their row while the terminal is closed, and a row resized then keeps its width beside the terminal', async () => {
    const CLOSED: Record<PaneId, boolean> = { editor: true, agents: true, terminal: false };
    const OPEN: Record<PaneId, boolean> = { editor: true, agents: true, terminal: true };
    const held: DockPaneLength = {
      edge: 'bottom',
      lengthPx: 200,
      terminal: { edge: 'end', lengthPx: 420 },
    };
    const onLengthChange = vi.fn();
    const { rerender } = render(
      <HeldHarness held={held} visible={CLOSED} onLengthChange={onLengthChange} />,
    );
    expect(box('agents')).toMatchObject({ start: 0, width: WIDTH, height: 200 });
    expect(onLengthChange).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Agents' }), {
      key: 'ArrowUp',
    });
    expect(box('agents')).toMatchObject({ width: WIDTH, height: 216 });
    expect(onLengthChange).toHaveBeenLastCalledWith({ ...held, lengthPx: 216 });

    rerender(<HeldHarness held={held} visible={OPEN} onLengthChange={onLengthChange} />);
    await waitFor(() => expect(box('terminal').height).toBe(216));
    expect(box('agents')).toMatchObject({ width: 420, height: 216, top: box('terminal').top });
    expect(onLengthChange).toHaveBeenCalledTimes(1);
  });

  const BESIDE_TERMINAL: DockPaneLength = {
    edge: 'bottom',
    lengthPx: 200,
    terminal: { edge: 'end', lengthPx: 420 },
  };

  test('a seam moved between the pane and the terminal hands the owner the new width beside it', () => {
    const onLengthChange = vi.fn();
    render(<HeldHarness held={BESIDE_TERMINAL} onLengthChange={onLengthChange} />);
    expect(box('agents')).toMatchObject({ width: 420, height: 200 });

    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Agents' }), {
      key: 'ArrowRight',
    });

    expect(box('agents')).toMatchObject({ width: 404, height: 200 });
    expect(onLengthChange).toHaveBeenLastCalledWith({
      ...BESIDE_TERMINAL,
      terminal: { edge: 'end', lengthPx: 404 },
    });
  });

  test('resizing a terminal on another side of the editor keeps the held place beside the terminal', () => {
    const onLengthChange = vi.fn();
    render(
      <HeldHarness
        held={BESIDE_TERMINAL}
        initialTree={moveDockPane(DEFAULT_DOCK_TREE, 'terminal', 'editor', 'end', 0.4)}
        onLengthChange={onLengthChange}
      />,
    );
    expect(box('agents')).toMatchObject({ width: WIDTH, height: 200 });
    const terminalWidth = box('terminal').width;

    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Terminal' }), {
      key: 'ArrowLeft',
    });
    expect(box('terminal').width).toBe(terminalWidth + 16);
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Agents' }), {
      key: 'ArrowUp',
    });

    expect(onLengthChange.mock.calls).toEqual([[{ ...BESIDE_TERMINAL, lengthPx: 216 }]]);
  });

  test('a pane dropped under the editor beside a closed terminal is recorded when no visible pane moves', () => {
    const onLengthChange = vi.fn();
    const half = (HEIGHT - GAP) / 2;
    render(
      <HeldHarness
        held={{ edge: 'bottom', lengthPx: half, terminal: { edge: 'end', lengthPx: 420 } }}
        visible={{ editor: true, agents: true, terminal: false }}
        redockable
        units={HEADED_UNITS}
        onLengthChange={onLengthChange}
      />,
    );
    const before = layoutBoxes();
    const editor = box('editor');

    dragHeader('agents', {
      clientX: editor.start + editor.width / 2,
      clientY: editor.top + editor.height - 10,
    });

    expect(layoutBoxes()).toEqual(before);
    expect(onLengthChange).toHaveBeenLastCalledWith({
      edge: 'bottom',
      lengthPx: half,
      terminal: { edge: 'top' },
    });
  });

  test('agents shown alone in a narrow workspace with no held width get the default share once the workspace widens', async () => {
    const WIDE: Record<PaneId, boolean> = { editor: true, agents: true, terminal: false };
    const NARROW: Record<PaneId, boolean> = { editor: false, agents: true, terminal: false };
    const controlHost = document.createElement('div');
    controlHost.style.cssText = host.style.cssText;
    document.body.append(controlHost);
    const control = renderWithI18n(<Workspace tree={DEFAULT_DOCK_TREE} visible={WIDE} />, {
      container: controlHost,
    });
    const controlAgents = controlHost.querySelector<HTMLElement>('[data-dock-unit="agents"]');
    if (controlAgents === null) throw new Error('no agents unit in the control workspace');
    const defaultWidth = px(controlAgents, 'width');
    control.unmount();
    controlHost.remove();
    expect(defaultWidth).toBeLessThan(WIDTH / 2);

    function UnplacedHarness({
      visible,
      onLengthChange,
    }: {
      visible: Record<PaneId, boolean>;
      onLengthChange: (length: DockPaneLength) => void;
    }) {
      const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
      const [length, setLength] = useState<DockPaneLength | null>(null);
      return (
        <Workspace
          tree={tree}
          visible={visible}
          onTreeChange={setTree}
          heldPane={{
            pane: 'agents',
            arrangement: 'brain',
            length,
            onLengthChange: (next) => {
              setLength(next);
              onLengthChange(next);
            },
          }}
        />
      );
    }

    const onLengthChange = vi.fn();
    host.style.width = '600px';
    const { rerender } = render(
      <UnplacedHarness visible={NARROW} onLengthChange={onLengthChange} />,
    );
    expect(px(unit('agents'), 'width')).toBe(600);

    host.style.width = `${WIDTH}px`;
    await waitFor(() => expect(px(unit('agents'), 'width')).toBe(WIDTH));
    rerender(<UnplacedHarness visible={WIDE} onLengthChange={onLengthChange} />);
    await waitFor(() => expect(px(unit('editor'), 'width')).toBe(WIDTH - GAP - defaultWidth));

    expect(px(unit('agents'), 'width')).toBe(defaultWidth);
    expect(onLengthChange).not.toHaveBeenCalledWith({ edge: 'end', lengthPx: 600 });
  });
});
