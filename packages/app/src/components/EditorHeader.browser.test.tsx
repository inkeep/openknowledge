import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { Button } from '@/components/ui/base-button';
import { DEFAULT_DOCK_TREE, type DockNode } from '@/lib/dock-tree';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activePath: 'docs/notes' }),
}));

const { DockWorkspace } = await import('./DockWorkspace');
const { EditorHeader } = await import('./EditorHeader');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function dragRegionOf(element: Element | null): string {
  if (element === null) throw new Error('the header does not draw this part');
  const region = getComputedStyle(element).getPropertyValue('-webkit-app-region');
  return region === 'none' ? dragRegionOf(element.parentElement) : region;
}

test('in a desktop window the tab row moves the window, and its own controls stay clickable', () => {
  vi.stubGlobal('okDesktop', {});
  render(
    <EditorHeader
      trailing={
        <>
          <button type="button">Show document information</button>
          <a href="#info">About this page</a>
        </>
      }
    >
      <div>tabs</div>
    </EditorHeader>,
  );

  expect(dragRegionOf(screen.getByText('tabs'))).toBe('drag');
  expect(dragRegionOf(screen.getByRole('button', { name: 'Show document information' }))).toBe(
    'no-drag',
  );
  expect(dragRegionOf(screen.getByRole('link', { name: 'About this page' }))).toBe('no-drag');
});

test('the mode switch of a note window stays clickable in the title bar that moves the window', () => {
  vi.stubGlobal('okDesktop', { windowKind: 'note', config: {}, menu: {}, platform: 'darwin' });
  render(<EditorHeader noteModeToggle={<button type="button">mode switch</button>} />);

  expect(dragRegionOf(screen.getByRole('button', { name: 'mode switch' }))).toBe('no-drag');
});

test('dragging the tab row onto the middle of the Agents panel trades the editor and the Agents panel', () => {
  const rects = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      const [width, height] = this.hasAttribute('data-dock-workspace') ? [1200, 800] : [0, 0];
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: width,
        bottom: height,
        width,
        height,
        toJSON() {},
      } as DOMRect;
    });
  onTestFinished(() => rects.mockRestore());
  function Workspace() {
    const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
    return (
      <DockWorkspace
        tree={tree}
        visible={{ editor: true, agents: true, terminal: true }}
        units={{
          editor: (
            <EditorHeader>
              <div data-testid="editor-tabs">tabs</div>
            </EditorHeader>
          ),
          agents: <div>Agents</div>,
          terminal: <div>Terminal</div>,
        }}
        gap={8}
        minExtent={() => ({ width: 100, height: 100 })}
        paneLabel={(pane) => pane}
        onTreeChange={setTree}
        redockable
      />
    );
  }
  render(<Workspace />);
  const placed = (pane: string) => {
    const style = document.querySelector<HTMLElement>(`[data-dock-unit="${pane}"]`)?.style;
    return {
      start: Number.parseFloat(style?.insetInlineStart ?? ''),
      top: Number.parseFloat(style?.insetBlockStart ?? ''),
      width: Number.parseFloat(style?.width ?? ''),
      height: Number.parseFloat(style?.height ?? ''),
    };
  };
  const editor = placed('editor');
  const agents = placed('agents');
  expect(editor.width).toBeGreaterThan(0);
  expect(agents.start).toBeGreaterThan(editor.start);
  const middle = {
    clientX: agents.start + agents.width / 2,
    clientY: agents.top + agents.height / 2,
  };
  const tabs = screen.getByTestId('editor-tabs');

  fireEvent.pointerDown(tabs, { button: 0, buttons: 1, pointerId: 3, clientX: 20, clientY: 10 });
  fireEvent.pointerMove(tabs, { buttons: 1, pointerId: 3, ...middle });
  fireEvent.pointerUp(tabs, { pointerId: 3, ...middle });

  expect(placed('editor')).toEqual(agents);
  expect(placed('agents')).toEqual(editor);
});

test('the trailing reservation matches the visible control and disappears when hidden or absent', async () => {
  const content = (trailing = true) => (
    <div data-testid="header-container" style={{ width: 320 }}>
      <EditorHeader trailing={trailing ? <Button size="icon-sm">toggle</Button> : undefined}>
        <div
          data-testid="tab-reservation"
          style={{ flex: 1, paddingInlineEnd: 'var(--editor-header-trailing-width, 0px)' }}
        >
          tabs
        </div>
      </EditorHeader>
    </div>
  );
  const view = render(content());
  const reservation = () =>
    Number.parseFloat(getComputedStyle(screen.getByTestId('tab-reservation')).paddingInlineEnd);
  const trailing = document.querySelector('[data-editor-header-trailing]') as HTMLElement;
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'toggle' })).toBeVisible();
    expect(reservation()).toBeGreaterThan(0);
    expect(reservation()).toBe(trailing.getBoundingClientRect().width);
  });
  screen.getByTestId('header-container').style.width = '239px';
  await waitFor(() => {
    expect(screen.queryByRole('button', { name: 'toggle' })).toBeNull();
    expect(reservation()).toBe(0);
  });
  screen.getByTestId('header-container').style.width = '320px';
  view.rerender(content(false));
  await waitFor(() => {
    expect(screen.getByTestId('header-container').getBoundingClientRect().width).toBe(320);
    expect(reservation()).toBe(0);
  });
});
