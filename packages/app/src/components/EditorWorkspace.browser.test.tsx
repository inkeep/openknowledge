import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { fireEvent, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SidebarProvider } from '@/components/ui/base-sidebar';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import type { EditorPaneState } from '@/editor/editor-panes';
import { ConflictsProvider } from '@/hooks/use-conflicts';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  forgetSidebarDragPayload,
  OK_SIDEBAR_DRAG_MIME,
  type SidebarDragPayload,
  serializeSidebarDragPayload,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import { swapEditorSidebars } from '@/lib/sidebar-side-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PageListProvider } from './PageListContext';

function documentPane(
  id: string,
  size: number,
  path: string,
  ...otherTabs: string[]
): EditorPaneState {
  return {
    id,
    size,
    openTabs: [path, ...otherTabs],
    pinnedTabIds: [],
    activeTabId: path,
    previewTabId: null,
    newTabIds: [],
    activeNewTabId: null,
    activeTarget: { kind: 'doc', target: path, documentPath: path },
  };
}

function asNewTabPane(pane: EditorPaneState): EditorPaneState {
  return {
    ...pane,
    activeTabId: null,
    newTabIds: ['new-tab:1'],
    activeNewTabId: 'new-tab:1',
    activeTarget: null,
  };
}

const paneA = documentPane('pane-a', 60, 'docs/a', 'docs/b');
const paneB = documentPane('pane-b', 40, 'docs/c');
let panes: EditorPaneState[];
const focusPane = vi.fn();
const moveTabToPane = vi.fn();
const openTarget = vi.fn();
const openTargetInPane = vi.fn();
const reorderTabsInPane = vi.fn();
const resizePanes = vi.fn<(layout: ReadonlyMap<string, number>) => void>();
const splitTab = vi.fn(() => 'pane-new');

vi.doMock('@/editor/DocumentContext', async (load) => ({
  ...(await load<object>()),
  useDocumentContext: () => ({
    focusPane,
    focusedPaneId: 'pane-a',
    moveTabToPane,
    openTarget,
    openTargetInPane,
    panes,
    reorderTabsInPane,
    resizePanes,
    splitTab,
    tabSessionLoaded: true,
    visibleTabIdsByPane: new Map(
      panes.map((pane) => [pane.id, [...pane.openTabs, ...pane.newTabIds]]),
    ),
  }),
}));

const { EditorWorkspace } = await import('./EditorWorkspace');

function workspaceElement(portaledPaneBody?: ReactNode, showTabs = true) {
  return (
    <TooltipProvider>
      <SidebarProvider>
        <PageListProvider enabled={false}>
          <ConflictsProvider enabled={false}>
            <main className="flex min-w-0 flex-1 flex-col">
              <EditorWorkspace
                renderHeader={(tabs) => <header className="flex h-11">{showTabs && tabs}</header>}
                renderPane={({ activityMount, pane }) => (
                  <div tabIndex={-1} data-testid={`pane-body-${pane.id}`}>
                    {activityMount}
                  </div>
                )}
                renderActivityPool={({ activityHosts, parkingHost, visiblePaths }) => {
                  const host = activityHosts.get('docs/c');
                  return (
                    <>
                      <div
                        data-testid="activity-bindings"
                        data-hosts={[...activityHosts.keys()].join(',')}
                        data-visible={[...visiblePaths].join(',')}
                        data-parking={String(parkingHost !== null)}
                      />
                      {portaledPaneBody && host ? createPortal(portaledPaneBody, host) : null}
                    </>
                  );
                }}
              />
            </main>
          </ConflictsProvider>
        </PageListProvider>
      </SidebarProvider>
    </TooltipProvider>
  );
}

function renderWorkspace(portaledPaneBody?: ReactNode) {
  return renderWithI18n(workspaceElement(portaledPaneBody));
}

function element(selector: string) {
  const node = document.querySelector<HTMLElement>(selector);
  assert(node, `Expected ${selector}`);
  return node;
}

function stripFor(paneId: string) {
  return element(`[data-editor-pane-tab-group="${paneId}"]`);
}

function tab(id: string) {
  return element(`[data-editor-tab-id="${id}"]`);
}

function expectPaintedHighlight(node: HTMLElement) {
  const style = getComputedStyle(node);
  expect(style.opacity).toBe('1');
  expect(style.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
  expect(style.boxShadow).not.toBe('none');
}

function center(node: Element) {
  const box = node.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

const overlay = page.getByTestId('editor-tab-drag-overlay');

async function initialPaneLayoutRestored() {
  const handle = element('[data-editor-pane-resize-handle]');
  await new Promise<void>((resolve) => {
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      requestAnimationFrame(() => resolve());
    });
    observer.observe(handle);
  });
}

async function focusDivider() {
  await initialPaneLayoutRestored();
  const divider = page.elementLocator(element('[data-editor-pane-resize-handle]'));
  await divider.click();
  await expect.element(divider).toHaveFocus();
}

let mouseHeld = false;

async function press(node: Element) {
  const coords = center(node);
  expect(node.contains(document.elementFromPoint(coords.x, coords.y))).toBe(true);
  mouseHeld = true;
  await userEvent.pointer({ coords, keys: '[MouseLeft>]' });
  return coords;
}

async function release() {
  mouseHeld = false;
  await userEvent.pointer({ keys: '[/MouseLeft]' });
}

async function dragTab(id: string) {
  const { x, y } = await press(tab(id));
  await userEvent.pointer({ coords: { x, y: y + 15 } });
  await expect.element(overlay).toBeVisible();
}

async function moveTo(node: Element, offsetX = 0) {
  const { x, y } = center(node);
  await userEvent.pointer({ coords: { x: x + offsetX, y } });
}

async function releaseTab() {
  await release();
  await expect.element(overlay).not.toBeInTheDocument();
}

function dragOver(target: HTMLElement, dataTransfer: DataTransfer) {
  const effect = vi.spyOn(dataTransfer, 'dropEffect', 'set');
  const event = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer });
  fireEvent(target, event);
  const effects = effect.mock.calls.map(([value]) => value);
  effect.mockRestore();
  return { prevented: event.defaultPrevented, effects };
}

function drop(target: HTMLElement, dataTransfer: DataTransfer) {
  const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer });
  fireEvent(target, event);
  return event;
}

function sidebarPage(path: string): SidebarDragPayload {
  return { v: 2, kind: 'doc', path: storedDocumentPath(path), size: null };
}

function sidebarDataTransfer(payload: SidebarDragPayload) {
  const transfer = new DataTransfer();
  writeSidebarDragPayload(transfer, payload);
  return transfer;
}

function sidebarTransferFromOtherWindow(data: string) {
  const transfer = new DataTransfer();
  transfer.setData(OK_SIDEBAR_DRAG_MIME, data);
  return transfer;
}

describe('EditorWorkspace', () => {
  beforeAll(async () => {
    await page.viewport(1100, 600);
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (method === 'GET' && url.pathname === '/v1/brains/local/skills') {
        return Promise.resolve(
          Response.json({
            items: [],
            nextCursor: null,
            etag: null,
            hostAliases: {},
          } satisfies PublicApiOutputs['brains']['skills']['list']),
        );
      }
      return originalFetch(input, init);
    });
    return () => {
      switchBrainScope({ brainPath: null });
      vi.stubGlobal('fetch', originalFetch);
    };
  });

  afterEach(async () => {
    if (!mouseHeld) return;
    mouseHeld = false;
    await userEvent.pointer({ coords: { x: -1, y: -1 }, keys: '[/MouseLeft]' });
  });

  beforeEach(() => {
    panes = [paneA, paneB];
    vi.clearAllMocks();
    onTestFinished(forgetSidebarDragPayload);
    const { href } = location;
    const { state } = history;
    onTestFinished(() => history.replaceState(state, '', href));
  });

  test('renders one flat horizontal panel per pane with stable resize selectors', async () => {
    renderWorkspace();
    const first = screen.getByRole('region', { name: 'pane 1' });
    const second = screen.getByRole('region', { name: 'pane 2' });
    const handle = element('[data-editor-pane-resize-handle]');
    const panels = document.querySelectorAll(
      '[data-editor-workspace-canvas] [data-editor-pane-panel]',
    );
    expect(panels).toHaveLength(2);
    expect(handle.previousElementSibling).toBe(panels[0]);
    expect(handle.nextElementSibling).toBe(panels[1]);
    expect(handle).toHaveAttribute('aria-orientation', 'vertical');
    expect(handle).toHaveAttribute('data-editor-pane-before', 'pane-a');
    expect(handle).toHaveAttribute('data-editor-pane-after', 'pane-b');
    expect(first).toHaveAttribute('data-editor-pane-id', 'pane-a');
    expect(second).toHaveAttribute('data-editor-pane-id', 'pane-b');
    expect(first).toHaveAttribute('aria-current', 'true');
    expect(second).not.toHaveAttribute('aria-current');
    for (const strip of [stripFor('pane-a'), stripFor('pane-b')]) {
      expect(getComputedStyle(strip, '::after').content).toBe('none');
    }
    expect(stripFor('pane-a')).toHaveAttribute('data-editor-pane-focused', 'true');
    expect(stripFor('pane-b')).not.toHaveAttribute('data-editor-pane-focused');
    expect(element('header').querySelectorAll('[data-editor-pane-tabs]')).toHaveLength(2);
    expect(element('[data-editor-workspace]').querySelector('[data-editor-pane-tabs]')).toBeNull();
    await focusDivider();
    await userEvent.keyboard('{Home}');
    await expect.poll(() => first.getBoundingClientRect().width).toBeCloseTo(300, 0);
  });

  test('keeps header tab groups on the pane canvas geometry and scroll position', () => {
    renderWorkspace();
    const workspace = element('[data-editor-workspace]');
    const header = element('[data-editor-header-tab-canvas]');
    const first = stripFor('pane-a');
    const second = stripFor('pane-b');
    const firstPane = screen.getByRole('region', { name: 'pane 1' }).getBoundingClientRect();
    const secondPane = screen.getByRole('region', { name: 'pane 2' }).getBoundingClientRect();
    expect(firstPane.width / (firstPane.width + secondPane.width)).toBeCloseTo(0.6);
    expect(first.getBoundingClientRect().width).toBeCloseTo(firstPane.width, 1);
    expect(second.getBoundingClientRect().width).toBeCloseTo(secondPane.width, 1);
    expect(second.getBoundingClientRect().left).toBeCloseTo(secondPane.left, 1);
    expect(header.querySelectorAll('[data-editor-header-pane-separator]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-file-list-toggle]')).toHaveLength(1);
    expect(first).toContainElement(element('[data-file-list-toggle]'));
    header.style.setProperty('--editor-header-trailing-width', '32px');
    expect(getComputedStyle(element('[data-editor-pane-tabs="pane-a"]')).paddingInlineEnd).toBe(
      '0px',
    );
    expect(getComputedStyle(element('[data-editor-pane-tabs="pane-b"]')).paddingInlineEnd).toBe(
      '32px',
    );

    workspace.style.width = '480px';
    expect(element('[data-editor-workspace-canvas]').getBoundingClientRect().width).toBe(600);
    workspace.scrollLeft = 96;
    expect(workspace.scrollLeft).toBe(96);
    fireEvent.scroll(workspace);
    expect(header.getBoundingClientRect().left).toBe(
      element('[data-editor-workspace-canvas]').getBoundingClientRect().left,
    );
  });

  test('with the file sidebar at the end, the one Files toggle closes the last pane strip', () => {
    swapEditorSidebars();
    onTestFinished(() => swapEditorSidebars());
    renderWorkspace();
    const toggle = element('[data-file-list-toggle]');
    expect(document.querySelectorAll('[data-file-list-toggle]')).toHaveLength(1);
    expect(element('[data-editor-pane-tabs="pane-b"]').lastElementChild).toBe(toggle);
    expect(getComputedStyle(toggle).flexDirection).toBe('row-reverse');
    expect(stripFor('pane-a')).not.toContainElement(toggle);
  });

  test('shows the resize grip on hover, during a resize and for keyboard focus', async () => {
    renderWorkspace();
    const handle = element('[data-editor-pane-resize-handle]');
    const grip = page.elementLocator(element('[data-slot="resizable-handle-grip"]'));
    const preview = element('[data-pane-boundary-drop]');
    await userEvent.pointer({ coords: { x: -1, y: -1 } });
    expect(matchMedia('(hover: hover)').matches).toBe(true);
    await expect.element(grip).toHaveStyle({ opacity: '0' });
    await page.elementLocator(handle).hover();
    expect(handle.matches(':hover')).toBe(true);
    await expect.element(grip).toHaveStyle({ opacity: '1' });
    expect(getComputedStyle(preview).opacity).toBe('0');
    const { x, y } = await press(handle);
    await userEvent.pointer({ coords: { x: x - 60, y } });
    await expect.element(page.elementLocator(handle)).toHaveAttribute('data-separator', 'active');
    await Promise.allSettled(
      grip
        .element()
        .getAnimations()
        .map((animation) => animation.finished),
    );
    expect(getComputedStyle(grip.element()).opacity).toBe('1');
    await release();
    await userEvent.pointer({ coords: { x: -1, y: -1 } });
    screen.getByTestId('pane-body-pane-a').focus();
    await expect.element(grip).toHaveStyle({ opacity: '0' });
    await userEvent.tab();
    expect(handle.matches(':focus-visible')).toBe(true);
    expect(handle.matches(':hover')).toBe(false);
    await expect.element(grip).toHaveStyle({ opacity: '1' });
    expect(getComputedStyle(preview).opacity).toBe('0');
  });

  test('resizes header tab groups continuously before persisting the panel layout', async () => {
    renderWorkspace();
    await initialPaneLayoutRestored();
    const handle = element('[data-editor-pane-resize-handle]');
    const first = screen.getByRole('region', { name: 'pane 1' });
    const second = screen.getByRole('region', { name: 'pane 2' });
    const { x, y } = await press(handle);
    const start = first.getBoundingClientRect().width;
    for (const delta of [-40, -80]) {
      await userEvent.pointer({ coords: { x: x + delta, y } });
      await expect.poll(() => first.getBoundingClientRect().width).toBeCloseTo(start + delta, 0);
      expect(stripFor('pane-a').getBoundingClientRect().width).toBeCloseTo(
        first.getBoundingClientRect().width,
        1,
      );
      expect(stripFor('pane-b').getBoundingClientRect().width).toBeCloseTo(
        second.getBoundingClientRect().width,
        1,
      );
      expect(resizePanes).not.toHaveBeenCalled();
    }
    await release();
    const left = first.getBoundingClientRect().width;
    const right = second.getBoundingClientRect().width;
    expect(resizePanes).toHaveBeenCalledTimes(1);
    const [[saved]] = resizePanes.mock.calls;
    expect(saved.get('pane-a')).toBeCloseTo((100 * left) / (left + right), 2);
    expect(saved.get('pane-b')).toBeCloseTo((100 * right) / (left + right), 2);
  });

  test('adopts the resolved pane layout on a header canvas that mounts after it', async () => {
    const view = renderWithI18n(workspaceElement(null, false));
    expect(document.querySelector('[data-editor-pane-tab-group]')).toBeNull();
    await focusDivider();
    await userEvent.keyboard('{ArrowLeft}');
    expect(resizePanes).toHaveBeenCalledWith(
      new Map([
        ['pane-a', 55],
        ['pane-b', 45],
      ]),
    );
    view.rerender(workspaceElement());
    expect(stripFor('pane-a').style.flexGrow).toBe('55');
    expect(stripFor('pane-b').style.flexGrow).toBe('45');
  });

  test('does not replay a resolved layout onto a different pane set', async () => {
    const view = renderWorkspace();
    await focusDivider();
    await userEvent.keyboard('{ArrowLeft}');
    expect(stripFor('pane-a').style.flexGrow).toBe('55');
    panes = [
      { ...paneA, size: 70 },
      { ...paneB, id: 'pane-c', size: 30 },
    ];
    view.rerender(workspaceElement());
    expect(document.querySelector('[data-editor-pane-tab-group="pane-b"]')).toBeNull();
    expect(stripFor('pane-a').style.flexGrow).toBe('70');
    expect(stripFor('pane-c').style.flexGrow).toBe('30');
  });

  test('omits the focused tab-strip accent in single-pane mode', () => {
    panes = [documentPane('pane-a', 100, 'docs/a')];
    renderWorkspace();
    const pane = screen.getByRole('region', { name: 'pane 1' });
    expect(pane).toHaveAttribute('aria-current', 'true');
    expect(pane).toHaveAttribute('data-editor-pane-focused', 'true');
    expect(getComputedStyle(stripFor('pane-a'), '::after').content).toBe('none');
  });

  test('keeps a dragged tab visible outside the clipped header until the drag ends', async () => {
    renderWorkspace();
    expect(overlay.query()).toBeNull();
    await dragTab('docs/b');
    await moveTo(screen.getByRole('region', { name: 'pane 1' }));
    await expect.element(overlay).toHaveTextContent('docs/b');
    const header = element('header').getBoundingClientRect();
    await expect
      .poll(() => overlay.element().getBoundingClientRect().top)
      .toBeGreaterThan(header.bottom);
    expect(overlay.element().checkVisibility({ checkOpacity: true })).toBe(true);
    expect(getComputedStyle(overlay.element()).cursor).toBe('grabbing');
    expect(document.body).toHaveAttribute('data-editor-tab-dragging');
    await releaseTab();
    expect(document.body).not.toHaveAttribute('data-editor-tab-dragging');
    expect(moveTabToPane).not.toHaveBeenCalled();
    expect(reorderTabsInPane).not.toHaveBeenCalled();
    expect(splitTab).not.toHaveBeenCalled();
  });

  test('moves a primary insertion boundary without moving the tab row', async () => {
    renderWorkspace();
    const target = tab('docs/c');
    const initial = target.getBoundingClientRect();
    await dragTab('docs/b');
    await moveTo(target, initial.width / 4);
    await expect
      .poll(() =>
        target
          .querySelector('[data-editor-tab-drop-indicator]')
          ?.getAttribute('data-editor-tab-drop-indicator'),
      )
      .toBe('after');
    expect(document.querySelectorAll('[data-editor-tab-drop-indicator]')).toHaveLength(1);
    expect(target.getBoundingClientRect().left).toBe(initial.left);
    await userEvent.keyboard('{Escape}');
    await expect.element(overlay).not.toBeInTheDocument();
    expect(document.querySelector('[data-editor-tab-drop-indicator]')).toBeNull();
    expect(moveTabToPane).not.toHaveBeenCalled();
  });

  test('shows the separator before an earlier tab as soon as a leftward drag enters it', async () => {
    renderWorkspace();
    const earlier = tab('docs/a');
    await dragTab('docs/b');
    await moveTo(earlier, earlier.getBoundingClientRect().width / 4);
    await expect
      .poll(() => earlier.querySelector('[data-editor-tab-drop-indicator="before"]'))
      .not.toBeNull();
    await releaseTab();
    expect(reorderTabsInPane).toHaveBeenCalledWith('pane-a', ['docs/b', 'docs/a'], 'docs/b');
  });

  test('hides separators for no-op boundaries around the dragged tab', async () => {
    renderWorkspace();
    await dragTab('docs/b');
    for (const offset of [-20, 20]) {
      await moveTo(tab('docs/a'));
      await expect
        .poll(() => document.querySelector('[data-editor-tab-drop-indicator]'))
        .not.toBeNull();
      await moveTo(tab('docs/b'), offset);
      await expect
        .poll(() => document.querySelector('[data-editor-tab-drop-indicator]'))
        .toBeNull();
    }
    await releaseTab();
    expect(reorderTabsInPane).not.toHaveBeenCalled();
  });

  test('exposes visible document hosts and one hidden parking mount', () => {
    renderWorkspace();
    expect(element('[data-editor-activity-mount="pane-a"]')).toHaveAttribute(
      'data-doc-name',
      'docs/a',
    );
    expect(element('[data-editor-activity-mount="pane-b"]')).toHaveAttribute(
      'data-doc-name',
      'docs/c',
    );
    expect(document.querySelectorAll('[data-editor-activity-parking]')).toHaveLength(1);
    expect(element('[data-editor-activity-parking]')).not.toBeVisible();
    const bindings = screen.getByTestId('activity-bindings');
    expect(bindings).toHaveAttribute('data-visible', 'docs/a,docs/c');
    expect(bindings).toHaveAttribute('data-hosts', 'docs/a,docs/c');
    expect(bindings).toHaveAttribute('data-parking', 'true');
  });

  test('focuses a pane from pointer and keyboard focus capture', () => {
    renderWorkspace();
    const pane = screen.getByRole('region', { name: 'pane 2' });
    fireEvent.pointerDown(pane);
    expect(focusPane).toHaveBeenCalledExactlyOnceWith('pane-b');
    focusPane.mockClear();
    screen.getByTestId('pane-body-pane-b').focus();
    expect(focusPane).toHaveBeenCalledExactlyOnceWith('pane-b');
    focusPane.mockClear();
    fireEvent.pointerDown(element('[data-editor-activity-mount="pane-b"]'));
    expect(focusPane).toHaveBeenLastCalledWith('pane-b');
  });

  test('accepts a sidebar file before its drag payload is readable and opens it on drop', () => {
    panes = [paneA, asNewTabPane(paneB)];
    renderWorkspace();
    const pane = screen.getByRole('region', { name: 'pane 2' });
    const dataTransfer = sidebarTransferFromOtherWindow('');
    expect(dataTransfer.getData(OK_SIDEBAR_DRAG_MIME)).toBe('');
    expect(dragOver(pane, dataTransfer)).toEqual({ prevented: true, effects: ['copy'] });
    expect(pane.getAttribute('data-sidebar-drop-active')).toBe('true');
    expect(getComputedStyle(pane, '::after').boxShadow).not.toBe('none');
    dataTransfer.setData(
      OK_SIDEBAR_DRAG_MIME,
      serializeSidebarDragPayload(sidebarPage('notes/Dragged.md')),
    );
    expect(drop(pane, dataTransfer).defaultPrevented).toBe(true);

    expect(openTargetInPane).toHaveBeenCalledWith(
      'pane-b',
      { kind: 'doc', target: 'notes/Dragged.md', documentPath: 'notes/Dragged.md' },
      { disposition: 'permanent', consumeActiveNewTab: true },
    );
    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
  });

  test('leaves a sidebar drop over portaled editor DOM to the editor instead of opening a tab', () => {
    const editorDragOver = vi.fn();
    const editorDrop = vi.fn();
    renderWorkspace(
      <div data-sidebar-drop-insert="">
        <p data-testid="portaled-pane-body">Bravo</p>
      </div>,
    );
    const pane = screen.getByRole('region', { name: 'pane 2' });
    const portaledPaneBody = screen.getByTestId('portaled-pane-body');
    portaledPaneBody.addEventListener('dragover', editorDragOver);
    portaledPaneBody.addEventListener('drop', editorDrop);
    const dataTransfer = sidebarDataTransfer(sidebarPage('notes/Nested.md'));

    expect(portaledPaneBody.closest('[data-editor-activity-mount="pane-b"]')).not.toBeNull();
    expect(dragOver(portaledPaneBody, dataTransfer)).toEqual({ prevented: false, effects: [] });
    expect(editorDragOver).toHaveBeenCalledTimes(1);
    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
    drop(portaledPaneBody, dataTransfer);

    expect(editorDrop).toHaveBeenCalledTimes(1);
    expect(openTargetInPane).not.toHaveBeenCalled();
    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
    portaledPaneBody.removeEventListener('dragover', editorDragOver);
    portaledPaneBody.removeEventListener('drop', editorDrop);
  });

  test('clears the sidebar preview without consuming a malformed custom drop', () => {
    panes = [paneA, asNewTabPane(paneB)];
    renderWorkspace();
    const pane = screen.getByRole('region', { name: 'pane 2' });
    const nestedPaneBody = screen.getByTestId('pane-body-pane-b');
    const nestedDrop = vi.fn();
    nestedPaneBody.addEventListener('drop', nestedDrop);
    const dataTransfer = sidebarTransferFromOtherWindow('{');

    dragOver(nestedPaneBody, dataTransfer);
    expect(pane.getAttribute('data-sidebar-drop-active')).toBe('true');

    expect(drop(nestedPaneBody, dataTransfer).defaultPrevented).toBe(false);

    expect(nestedDrop).toHaveBeenCalledTimes(1);
    expect(openTargetInPane).not.toHaveBeenCalled();
    expect(openTarget).not.toHaveBeenCalled();
    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();

    nestedPaneBody.removeEventListener('drop', nestedDrop);
  });

  test('clears the sidebar preview when the source drag ends outside the pane', () => {
    panes = [paneA, asNewTabPane(paneB)];
    renderWorkspace();
    const pane = screen.getByRole('region', { name: 'pane 2' });
    const dataTransfer = sidebarTransferFromOtherWindow('');

    dragOver(pane, dataTransfer);
    expect(pane.getAttribute('data-sidebar-drop-active')).toBe('true');

    fireEvent.dragEnd(window);

    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
    expect(getComputedStyle(pane, '::after').boxShadow).toBe('none');
  });

  test.each([
    {
      kind: 'page',
      payload: sidebarPage('notes/Linked.md'),
    },
    {
      kind: 'file',
      payload: { v: 2, kind: 'asset', assetPath: 'assets/chart.png', mediaKind: 'image' },
    },
  ] satisfies Array<{ kind: string; payload: SidebarDragPayload }>)(
    'lets a sidebar $kind dragged over the page editor reach it without the pane highlight',
    ({ payload }) => {
      const editorDragOver = vi.fn();
      renderWorkspace(
        <div data-sidebar-drop-insert="">
          <p data-testid="page-editor-text">Bravo</p>
        </div>,
      );
      const pane = screen.getByRole('region', { name: 'pane 2' });
      const editorText = screen.getByTestId('page-editor-text');
      editorText.addEventListener('dragover', editorDragOver);
      const dataTransfer = sidebarDataTransfer(payload);

      const over = dragOver(editorText, dataTransfer);

      expect(over).toEqual({ prevented: false, effects: [] });
      expect(editorDragOver).toHaveBeenCalledTimes(1);
      expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
      editorText.removeEventListener('dragover', editorDragOver);
    },
  );

  test.each([
    {
      name: 'a folder over the page editor',
      target: 'page-editor-text',
      dataTransfer: () =>
        sidebarDataTransfer({ v: 2, kind: 'folder', folderPath: 'notes/Archive' }),
    },
    {
      name: "a page another window's sidebar started over the page editor",
      target: 'page-editor-text',
      dataTransfer: () =>
        sidebarTransferFromOtherWindow(serializeSidebarDragPayload(sidebarPage('notes/Old.md'))),
    },
    {
      name: 'a page whose name has a line break over the page editor',
      target: 'page-editor-text',
      dataTransfer: () => sidebarDataTransfer(sidebarPage('notes/Two\nLines.md')),
    },
    {
      name: 'a page over the pane chrome',
      target: 'page-chrome',
      dataTransfer: () => sidebarDataTransfer(sidebarPage('notes/Linked.md')),
    },
  ])('refuses $name without the pane highlight', ({ target, dataTransfer: makeDataTransfer }) => {
    const targetDragOver = vi.fn();
    renderWorkspace(
      <>
        <div data-testid="page-chrome">Properties</div>
        <div data-sidebar-drop-insert="">
          <p data-testid="page-editor-text">Bravo</p>
        </div>
      </>,
    );
    const pane = screen.getByRole('region', { name: 'pane 2' });
    const targetElement = screen.getByTestId(target);
    targetElement.addEventListener('dragover', targetDragOver);
    const dataTransfer = makeDataTransfer();

    expect(dragOver(targetElement, dataTransfer)).toEqual({ prevented: true, effects: ['none'] });
    expect(targetDragOver).not.toHaveBeenCalled();
    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
    targetElement.removeEventListener('dragover', targetDragOver);
  });

  test('keeps a Mermaid document pane opening sidebar drops with the pane highlight before its editor sees them', () => {
    panes = [paneA, documentPane('pane-b', 40, 'diagram.mmd')];
    renderWorkspace();
    const pane = screen.getByRole('region', { name: 'pane 2' });
    const paneBody = screen.getByTestId('pane-body-pane-b');
    const editorDrop = vi.fn((event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    paneBody.addEventListener('drop', editorDrop);
    const dataTransfer = sidebarDataTransfer(sidebarPage('notes/Dragged.md'));

    expect(dragOver(paneBody, dataTransfer)).toEqual({ prevented: true, effects: ['copy'] });
    expect(pane.getAttribute('data-sidebar-drop-active')).toBe('true');

    drop(paneBody, dataTransfer);

    expect(openTargetInPane).toHaveBeenCalledWith(
      'pane-b',
      { kind: 'doc', target: 'notes/Dragged.md', documentPath: 'notes/Dragged.md' },
      { disposition: 'permanent', consumeActiveNewTab: false },
    );
    expect(editorDrop).not.toHaveBeenCalled();
    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
    paneBody.removeEventListener('drop', editorDrop);
  });

  test('opens a sidebar page dropped on a page pane that shows no editor, such as its recovery view, with the pane highlight', () => {
    renderWorkspace(<div data-testid="page-without-editor">Reconnecting to the server</div>);
    const pane = screen.getByRole('region', { name: 'pane 2' });
    const paneBody = screen.getByTestId('page-without-editor');
    const dataTransfer = sidebarDataTransfer(sidebarPage('notes/Dragged.md'));
    expect(paneBody.closest('[data-editor-activity-mount="pane-b"]')).not.toBeNull();

    expect(dragOver(paneBody, dataTransfer)).toEqual({ prevented: true, effects: ['copy'] });
    expect(pane.getAttribute('data-sidebar-drop-active')).toBe('true');

    drop(paneBody, dataTransfer);

    expect(openTargetInPane).toHaveBeenCalledWith(
      'pane-b',
      { kind: 'doc', target: 'notes/Dragged.md', documentPath: 'notes/Dragged.md' },
      { disposition: 'permanent', consumeActiveNewTab: false },
    );
    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
  });

  test('drops the pane highlight once an editor mounts in the pane during the drag', () => {
    const { rerender } = renderWorkspace(<div data-testid="page-without-editor">Loading</div>);
    const pane = screen.getByRole('region', { name: 'pane 2' });
    const dataTransfer = sidebarDataTransfer(sidebarPage('notes/Linked.md'));
    dragOver(screen.getByTestId('page-without-editor'), dataTransfer);
    expect(pane.getAttribute('data-sidebar-drop-active')).toBe('true');

    rerender(
      workspaceElement(
        <div data-sidebar-drop-insert="">
          <p data-testid="page-editor-text">Bravo</p>
        </div>,
      ),
    );
    const editorText = screen.getByTestId('page-editor-text');
    const editorDragOver = vi.fn();
    editorText.addEventListener('dragover', editorDragOver);

    dragOver(editorText, dataTransfer);

    expect(editorDragOver).toHaveBeenCalledTimes(1);
    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
    editorText.removeEventListener('dragover', editorDragOver);
  });

  test('drops the pane highlight when the pane refuses a drag over its chrome after its editor mounts during the drag', () => {
    const { rerender } = renderWorkspace(<div data-testid="page-without-editor">Loading</div>);
    const pane = screen.getByRole('region', { name: 'pane 2' });
    const dataTransfer = sidebarDataTransfer(sidebarPage('notes/Linked.md'));
    dragOver(screen.getByTestId('page-without-editor'), dataTransfer);
    expect(pane.getAttribute('data-sidebar-drop-active')).toBe('true');

    rerender(
      workspaceElement(
        <>
          <div data-testid="page-chrome">Properties</div>
          <div data-sidebar-drop-insert="">
            <p>Bravo</p>
          </div>
        </>,
      ),
    );
    const chrome = screen.getByTestId('page-chrome');
    const chromeDragOver = vi.fn();
    chrome.addEventListener('dragover', chromeDragOver);

    expect(dragOver(chrome, dataTransfer)).toEqual({ prevented: true, effects: ['none'] });
    expect(chromeDragOver).not.toHaveBeenCalled();
    expect(pane.getAttribute('data-sidebar-drop-active')).toBeNull();
    chrome.removeEventListener('dragover', chromeDragOver);
  });

  test("opens a sidebar page dropped on a pane with no editor while the other pane's editor is mounted", () => {
    panes = [asNewTabPane(paneA), paneB];
    renderWorkspace(
      <div data-sidebar-drop-insert="">
        <p data-testid="page-editor-text">Bravo</p>
      </div>,
    );
    const emptyPane = screen.getByRole('region', { name: 'pane 1' });
    const editorPane = screen.getByRole('region', { name: 'pane 2' });
    const emptyPaneBody = screen.getByTestId('pane-body-pane-a');
    const dataTransfer = sidebarDataTransfer(sidebarPage('notes/Dragged.md'));
    expect(
      screen.getByTestId('page-editor-text').closest('[data-editor-activity-mount="pane-b"]'),
    ).not.toBeNull();

    expect(dragOver(emptyPaneBody, dataTransfer)).toEqual({ prevented: true, effects: ['copy'] });
    expect(emptyPane.getAttribute('data-sidebar-drop-active')).toBe('true');

    drop(emptyPaneBody, dataTransfer);

    expect(openTargetInPane).toHaveBeenCalledWith(
      'pane-a',
      { kind: 'doc', target: 'notes/Dragged.md', documentPath: 'notes/Dragged.md' },
      { disposition: 'permanent', consumeActiveNewTab: true },
    );
    expect(editorPane.getAttribute('data-sidebar-drop-active')).toBeNull();
  });

  test('highlights a tab strip under a sidebar page and opens the page in that strip pane on drop', () => {
    renderWorkspace();
    const strip = stripFor('pane-b');
    const otherStrip = stripFor('pane-a');
    const stripTabs = element('[data-editor-pane-tabs="pane-b"]');
    const dataTransfer = sidebarDataTransfer(sidebarPage('notes/Dragged.md'));
    expect(strip.hasAttribute('data-sidebar-strip-drop-active')).toBe(false);

    expect(dragOver(stripTabs, dataTransfer)).toEqual({ prevented: true, effects: ['copy'] });
    expect(strip.getAttribute('data-sidebar-strip-drop-active')).toBe('true');
    expect(otherStrip.hasAttribute('data-sidebar-strip-drop-active')).toBe(false);
    expect(getComputedStyle(strip, '::after').boxShadow).not.toBe('none');

    expect(drop(stripTabs, dataTransfer).defaultPrevented).toBe(true);
    expect(openTargetInPane).toHaveBeenCalledTimes(1);
    expect(openTargetInPane).toHaveBeenCalledWith(
      'pane-b',
      { kind: 'doc', target: 'notes/Dragged.md', documentPath: 'notes/Dragged.md' },
      { disposition: 'permanent', consumeActiveNewTab: false },
    );
    expect(openTarget).not.toHaveBeenCalled();
    expect(strip.hasAttribute('data-sidebar-strip-drop-active')).toBe(false);
    expect(getComputedStyle(strip, '::after').boxShadow).toBe('none');
  });

  test('opens a sidebar folder dropped on a New tab strip in that pane, replacing the New tab', () => {
    panes = [paneA, asNewTabPane(paneB)];
    renderWorkspace();
    const stripTabs = element('[data-editor-pane-tabs="pane-b"]');
    const dataTransfer = sidebarDataTransfer({ v: 2, kind: 'folder', folderPath: 'notes/Archive' });

    dragOver(stripTabs, dataTransfer);
    drop(stripTabs, dataTransfer);

    expect(openTargetInPane).toHaveBeenCalledWith(
      'pane-b',
      { kind: 'folder', target: 'notes/Archive', folderPath: 'notes/Archive' },
      { disposition: 'permanent', consumeActiveNewTab: true },
    );
  });

  test('keeps the strip highlight while a sidebar drag moves inside the strip and clears it once the drag leaves', () => {
    renderWorkspace();
    const strip = stripFor('pane-b');
    const stripTabs = element('[data-editor-pane-tabs="pane-b"]');
    const outside = element('[data-editor-pane-tabs="pane-a"]');
    const dataTransfer = sidebarDataTransfer(sidebarPage('notes/Dragged.md'));

    dragOver(stripTabs, dataTransfer);
    expect(strip).toHaveAttribute('data-sidebar-strip-drop-active', 'true');
    fireEvent.dragLeave(strip, { relatedTarget: stripTabs });
    expect(strip.getAttribute('data-sidebar-strip-drop-active')).toBe('true');

    fireEvent.dragLeave(stripTabs, { relatedTarget: outside });
    expect(strip.hasAttribute('data-sidebar-strip-drop-active')).toBe(false);
    expect(openTargetInPane).not.toHaveBeenCalled();
  });

  test('clears the strip highlight when the sidebar drag ends elsewhere', () => {
    renderWorkspace();
    const strip = stripFor('pane-b');
    const stripTabs = element('[data-editor-pane-tabs="pane-b"]');
    const dataTransfer = sidebarDataTransfer(sidebarPage('notes/Dragged.md'));

    dragOver(stripTabs, dataTransfer);
    expect(strip.getAttribute('data-sidebar-strip-drop-active')).toBe('true');

    fireEvent.dragEnd(window);

    expect(strip.hasAttribute('data-sidebar-strip-drop-active')).toBe(false);
  });

  test('clears the strip highlight without opening anything for an unreadable sidebar drop', () => {
    renderWorkspace();
    const strip = stripFor('pane-b');
    const stripTabs = element('[data-editor-pane-tabs="pane-b"]');
    const dataTransfer = sidebarTransferFromOtherWindow('{');

    dragOver(stripTabs, dataTransfer);
    expect(strip.getAttribute('data-sidebar-strip-drop-active')).toBe('true');

    expect(drop(stripTabs, dataTransfer).defaultPrevented).toBe(false);
    expect(openTargetInPane).not.toHaveBeenCalled();
    expect(openTarget).not.toHaveBeenCalled();
    expect(strip.hasAttribute('data-sidebar-strip-drop-active')).toBe(false);
  });

  test('leaves an OS file drag over the tab strip alone', () => {
    renderWorkspace();
    const strip = stripFor('pane-b');
    const stripTabs = element('[data-editor-pane-tabs="pane-b"]');
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }));

    expect(dragOver(stripTabs, dataTransfer)).toEqual({ prevented: false, effects: [] });
    expect(strip.hasAttribute('data-sidebar-strip-drop-active')).toBe(false);
  });

  test('prioritizes edge splits and clears the preview after drop', async () => {
    renderWorkspace();
    const edge = element('[data-pane-edge="right"][data-editor-pane-id="pane-b"]');
    await dragTab('docs/b');
    await moveTo(edge);
    await expect.element(page.elementLocator(edge)).toHaveAttribute('data-pane-drop-side', 'right');
    expectPaintedHighlight(edge);
    expect(edge).toBeEmptyDOMElement();
    await releaseTab();
    expect(splitTab).toHaveBeenCalledExactlyOnceWith('docs/b', 'pane-b', 'right');
    expect(edge).not.toHaveAttribute('data-pane-drop-side');
    expect(getComputedStyle(edge).opacity).toBe('0');
  });

  test('shows one monolithic split highlight across an internal pane boundary', async () => {
    renderWorkspace();
    const handle = element('[data-editor-pane-resize-handle]');
    const boundary = element('[data-pane-boundary-drop]');
    expect(getComputedStyle(boundary).opacity).toBe('0');
    await dragTab('docs/b');
    for (const [offset, side] of [
      [-30, 'right'],
      [30, 'left'],
    ] as const) {
      await moveTo(handle, offset);
      await expect.poll(() => boundary.getAttribute('data-pane-drop-side')).toBe(side);
      expect(document.querySelectorAll('[data-pane-drop-side]')).toHaveLength(1);
      expect(handle.matches(':hover, :focus-visible')).toBe(false);
      expect(handle).toHaveAttribute('data-separator', 'inactive');
      const preview = boundary.getBoundingClientRect();
      const divider = center(handle);
      expect(preview.left).toBeLessThan(divider.x - 30);
      expect(preview.right).toBeGreaterThan(divider.x + 30);
      expect(boundary).toBeEmptyDOMElement();
      expectPaintedHighlight(boundary);
    }
    await releaseTab();
    expect(splitTab).toHaveBeenCalledExactlyOnceWith('docs/b', 'pane-b', 'left');
    expect(getComputedStyle(boundary).opacity).toBe('0');
  });

  test('lets a blank tab drag to a pane edge and participate in combined tab order', async () => {
    panes = [asNewTabPane(paneA), paneB];
    renderWorkspace();
    await dragTab('new-tab:1');
    await moveTo(element('[data-editor-pane-resize-handle]'), 30);
    await expect.poll(() => element('[data-pane-boundary-drop]').dataset.paneDropSide).toBe('left');
    await releaseTab();
    expect(splitTab).toHaveBeenCalledWith('new-tab:1', 'pane-b', 'left');

    await dragTab('new-tab:1');
    await moveTo(tab('docs/a'));
    await expect
      .poll(() => tab('docs/a').querySelector('[data-editor-tab-drop-indicator="before"]'))
      .not.toBeNull();
    await releaseTab();
    expect(reorderTabsInPane).toHaveBeenCalledWith(
      'pane-a',
      ['new-tab:1', 'docs/a', 'docs/b'],
      'new-tab:1',
    );
  });

  test('moves across panes, reorders in one strip, and ignores cancellation', async () => {
    renderWorkspace();
    await dragTab('docs/b');
    const target = tab('docs/c');
    await moveTo(target, -target.getBoundingClientRect().width / 3);
    await expect
      .poll(() => tab('docs/c').querySelector('[data-editor-tab-drop-indicator="before"]'))
      .not.toBeNull();
    await releaseTab();
    expect(moveTabToPane).toHaveBeenCalledExactlyOnceWith('docs/b', 'pane-b', 0);

    await dragTab('docs/b');
    await moveTo(tab('docs/a'));
    await expect
      .poll(() => tab('docs/a').querySelector('[data-editor-tab-drop-indicator="before"]'))
      .not.toBeNull();
    await releaseTab();
    expect(reorderTabsInPane).toHaveBeenCalledExactlyOnceWith(
      'pane-a',
      ['docs/b', 'docs/a'],
      'docs/b',
    );

    await dragTab('docs/b');
    await moveTo(element('[data-editor-pane-resize-handle]'), -30);
    await expect
      .poll(() => element('[data-pane-boundary-drop]').dataset.paneDropSide)
      .toBe('right');
    await userEvent.keyboard('{Escape}');
    await expect.element(overlay).not.toBeInTheDocument();
    expect(splitTab).not.toHaveBeenCalled();
    expect(moveTabToPane).toHaveBeenCalledTimes(1);
    expect(reorderTabsInPane).toHaveBeenCalledTimes(1);
  });

  test('persists only user-authored pane resize layouts', async () => {
    renderWorkspace();
    await focusDivider();
    expect(stripFor('pane-a').style.flexGrow).toBe('60');
    expect(resizePanes).not.toHaveBeenCalled();
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}');
    expect(resizePanes).toHaveBeenLastCalledWith(
      new Map([
        ['pane-a', 45],
        ['pane-b', 55],
      ]),
    );
  });

  test('portals dnd accessibility output to document.body', async () => {
    renderWorkspace();
    const instructions = element('body > [id^="DndDescribedBy"]');
    const liveRegionSelector = 'body > [aria-live="assertive"][id^="DndLiveRegion"]';
    const live = element(liveRegionSelector);
    for (const action of ['Shift+F10', 'Menu key', 'close', 'pin']) {
      expect(instructions.textContent).toContain(action);
    }
    const announcements: (string | null)[] = [];
    const observer = new MutationObserver((records) => {
      announcements.push(...records.map((record) => record.oldValue), live.textContent);
    });
    observer.observe(live, { childList: true, subtree: true, characterDataOldValue: true });
    onTestFinished(() => observer.disconnect());
    await dragTab('docs/a');
    await expect.poll(() => announcements).toContain('Picked up docs/a from pane 1.');
    await moveTo(element('[data-pane-edge="right"][data-editor-pane-id="pane-b"]'));
    await expect
      .poll(() => element(liveRegionSelector).textContent)
      .toBe('docs/a is over a new pane to the right of pane 2.');
    await releaseTab();
  });
});
