import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import type { PageMeta } from '@/components/PageListContext';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { assetTabId, folderTabId } from '@/editor/editor-tabs';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { markSessionTabsHost } from '@/lib/session-tabs-host';
import {
  expectVisualClassTokens,
  expectVisualClassTokensAbsent,
} from '@/test-utils/visual-contract';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { applyTheme, withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import { tabStripEdgePixels } from './tab-strip-pixels.test-helper';

let activePath: string | null = 'docs/team/spec.mdx';
let activeTabId: string | null = 'docs/team/spec.mdx';
let activeNewTabId: string | null = null;
let activeTarget: unknown = null;
let isNewTabActive = false;
let openTabs: string[] = [];
let visibleTabIds: string[] = [];
let newTabIds: string[] = [];
let pinnedTabIds: string[] = [];
let previewTabId: string | null = null;
let pageMeta: Map<string, PageMeta> = new Map();
let focusedPaneId = 'pane-a';
let skillsState: unknown = { status: 'idle' };

const activateTab = vi.fn((_tabId: string) => {});
const activateNewTab = vi.fn((_tabId: string) => {});
const closeNewTab = vi.fn((_tabId: string) => {});
const closeTab = vi.fn((_tabId: string) => {});
const closeTabs = vi.fn((_tabIds: readonly string[]) => {});
const openNewTab = vi.fn(() => {});
const pinTab = vi.fn((_tabId: string) => {});
const promoteTab = vi.fn((_tabId: string) => {});
const reopenClosedTab = vi.fn(() => {});
const unpinTab = vi.fn((_tabId: string) => {});
const moveTabToNewPane = vi.fn(() => 'pane-new' as string | null);

const PRIMARY_MODIFIER = isMacOS() ? 'Meta' : 'Control';

function withPrimary(keys: string): string {
  return `{${PRIMARY_MODIFIER}>}${keys}{/${PRIMARY_MODIFIER}}`;
}

const MODIFIER_CODES = new Set([
  'AltLeft',
  'AltRight',
  'ControlLeft',
  'ControlRight',
  'MetaLeft',
  'MetaRight',
  'ShiftLeft',
  'ShiftRight',
]);

vi.doMock('@/components/skill-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/skill-actions')>();
  return {
    ...actual,
    useSkillActions: () => ({ dialogs: <div data-testid="skill-action-dialogs" /> }),
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    isBlobRunnerNewTabId: () => false,
    useDocumentContext: () => ({
      activePath,
      activeNewTabId,
      activeTabId,
      activeTarget,
      activateNewTab,
      activateTab,
      closeNewTab,
      closeTab,
      closeTabs,
      isNewTabActive,
      newTabIds,
      openNewTab,
      openTabs,
      pinTab,
      pinnedTabIds,
      reopenClosedTab,
      unpinTab,
      visibleTabIds,
      visibleTabIdsByPane: new Map([['pane-a', visibleTabIds]]),
      focusedPaneId,
      panes: [
        {
          id: 'pane-a',
          openTabs,
          pinnedTabIds,
          previewTabId,
          activeTabId,
          newTabIds,
          activeNewTabId,
          activeTarget:
            activeTarget ??
            (activePath ? { kind: 'doc', target: activePath, documentPath: activePath } : null),
          size: 100,
        },
      ],
      activateTabInPane: (_paneId: string, tabId: string) => activateTab(tabId),
      activateNewTabInPane: (_paneId: string, tabId: string) => activateNewTab(tabId),
      closeNewTabInPane: (_paneId: string, tabId: string) => closeNewTab(tabId),
      closeTabInPane: (_paneId: string, tabId: string) => closeTab(tabId),
      closeTabsInPane: (_paneId: string, tabIds: readonly string[]) => closeTabs(tabIds),
      moveTabToNewPane,
      openNewTabInPane: () => openNewTab(),
      pinTabInPane: (_paneId: string, tabId: string) => pinTab(tabId),
      promoteTabInPane: (_paneId: string, tabId: string) => promoteTab(tabId),
      unpinTabInPane: (_paneId: string, tabId: string) => unpinTab(tabId),
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ pageMeta }),
  };
});

vi.doMock('@/hooks/use-conflicts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-conflicts')>();
  return {
    ...actual,
    useDocConflict: () => null,
  };
});

vi.doMock('@/hooks/use-skills', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-skills')>();
  return {
    ...actual,
    useSkills: () => skillsState,
  };
});

function defaultTabs() {
  const folderId = folderTabId('docs/team');
  const assetId = assetTabId('images/cat.png');
  const newId = 'new-tab-1';
  return {
    assetId,
    folderId,
    newId,
    tabs: ['docs/team/notes.md', 'docs/team/spec.mdx', 'docs/team/readme.txt', folderId, assetId],
    visible: [
      'docs/team/notes.md',
      'docs/team/spec.mdx',
      'docs/team/readme.txt',
      folderId,
      assetId,
      newId,
    ],
  };
}

function pageMetaWithExt(docExt: string): PageMeta {
  return { docExt, modified: '2026-01-01T00:00:00.000Z', size: 0 };
}

function resetState() {
  const { newId, tabs, visible } = defaultTabs();
  activePath = 'docs/team/spec.mdx';
  activeTabId = 'docs/team/spec.mdx';
  activeNewTabId = null;
  activeTarget = null;
  isNewTabActive = false;
  openTabs = tabs;
  visibleTabIds = visible;
  newTabIds = [newId];
  pinnedTabIds = [];
  previewTabId = null;
  pageMeta = new Map([
    ['docs/team/notes.md', pageMetaWithExt('.md')],
    ['docs/team/spec.mdx', pageMetaWithExt('.mdx')],
    ['docs/team/readme.txt', pageMetaWithExt('.txt')],
  ]);
  focusedPaneId = 'pane-a';
  skillsState = { status: 'idle' };
  for (const fn of [
    activateTab,
    activateNewTab,
    closeNewTab,
    closeTab,
    closeTabs,
    openNewTab,
    pinTab,
    promoteTab,
    reopenClosedTab,
    unpinTab,
    moveTabToNewPane,
  ]) {
    fn.mockClear();
  }
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: undefined,
  });
}

async function renderEditorTabs({ leading }: { leading?: ReactNode } = {}) {
  const { EditorTabs } = await import('./EditorTabs');
  return renderWithI18n(
    <TooltipProvider>
      <EditorTabs paneId="pane-a" leading={leading} />
    </TooltipProvider>,
  );
}

const NARROW_TAB_ROW_WIDTH = 320;

async function renderNarrowEditorTabs(direction: 'ltr' | 'rtl' = 'ltr') {
  const { EditorTabs } = await import('./EditorTabs');
  const layout = () => (
    <TooltipProvider>
      <div dir={direction} style={{ width: NARROW_TAB_ROW_WIDTH }}>
        <EditorTabs paneId="pane-a" />
      </div>
    </TooltipProvider>
  );
  const view = renderWithI18n(layout());
  return { container: view.container, rerender: () => view.rerender(layout()) };
}

async function renderTabsInScrollingLayout({ spacerAbove }: { spacerAbove: number }) {
  const { EditorTabs } = await import('./EditorTabs');
  const layout = () => (
    <TooltipProvider>
      <div data-testid="outer-layout" style={{ height: 160, overflowY: 'auto' }}>
        <div style={{ height: spacerAbove }} />
        <div style={{ width: NARROW_TAB_ROW_WIDTH }}>
          <EditorTabs paneId="pane-a" />
        </div>
        <div style={{ height: 600 }} />
      </div>
    </TooltipProvider>
  );
  const view = renderWithI18n(layout());
  return {
    container: view.container,
    outerLayout: screen.getByTestId('outer-layout'),
    rerender: () => view.rerender(layout()),
  };
}

function requireElement(root: ParentNode, selector: string): HTMLElement {
  const element = root.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`Expected ${selector}`);
  return element;
}

function tabButton(name: string) {
  const button = screen
    .getAllByRole('button', { name })
    .find(
      (element) =>
        element.tagName === 'BUTTON' && !element.hasAttribute('data-editor-tab-sortable'),
    );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

describe('EditorTabs runtime behavior', () => {
  beforeEach(() => {
    resetState();
  });

  afterEach(() => {
    cleanup();
  });

  test.each([
    { opens: 'another tab', keys: () => withPrimary('1'), performs: activateTab },
    { opens: 'a new tab', keys: () => withPrimary('t'), performs: openNewTab },
  ])('saves an open diagram label before a shortcut opens $opens', async ({ keys, performs }) => {
    await renderEditorTabs();
    const { fence, renderDiagramPage } = await import('@/editor/mermaid-page.test-helper');
    const chart = 'flowchart LR\nA[Elm] --> B[Pine]';
    const { editor } = await renderDiagramPage(fence(chart));
    const label = page
      .getByRole('region', { name: 'Survey page' })
      .getByText('Elm', { exact: true });
    await expect.element(label).toBeVisible();
    await label.dblClick();
    await expect
      .poll(() => document.activeElement?.closest('.ok-mermaid-svg [contenteditable="true"]'))
      .toBeTruthy();

    const saved = (): string => editor.state.doc.firstChild?.attrs.props.chart;
    let savedAsItOpens = '';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
      performs.mockReset();
    });
    await userEvent.keyboard('Oak');
    await userEvent.keyboard(withPrimary('2'));
    expect(saved(), 'the tab one is already on leaves the label open').toBe(chart);

    performs.mockImplementation(() => {
      savedAsItOpens = saved();
    });
    await userEvent.keyboard(keys());
    expect(savedAsItOpens).toBe('flowchart LR\nA[Oak] --> B[Pine]');
  });

  test('renders markdown doc labels without extensions while preserving full-path accessible names', async () => {
    const { newId, tabs } = defaultTabs();
    visibleTabIds = [tabs[0], newId, ...tabs.slice(1)];
    const { container } = await renderEditorTabs();
    expect(
      Array.from(
        container.querySelectorAll<HTMLElement>('[data-editor-tab-id]'),
        (tab) => tab.dataset.editorTabId,
      ),
    ).toEqual(visibleTabIds);

    const markdownTab = tabButton('docs/team/notes.md');
    expect(markdownTab.textContent).toBe('notes');
    expect(markdownTab.getAttribute('title')).toBeNull();
    expect(
      markdownTab.closest('[data-editor-tab-sortable]')?.getAttribute('aria-keyshortcuts'),
    ).toBe('Meta+1 Control+1');

    const mdxTab = tabButton('docs/team/spec.mdx');
    expect(screen.getByRole('group', { name: 'docs/team/spec.mdx' })).toContainElement(mdxTab);
    expect(mdxTab.textContent).toBe('spec');
    expect(mdxTab.getAttribute('title')).toBeNull();
    expect(mdxTab.closest('[data-editor-tab-sortable]')?.getAttribute('aria-current')).toBe('page');

    const txtTab = tabButton('docs/team/readme.txt');
    expect(txtTab.textContent).toBe('readme.txt');
    expect(txtTab.getAttribute('title')).toBeNull();
  });

  test('advertises pane-local tab shortcuts only in the focused pane', async () => {
    focusedPaneId = 'pane-b';
    const { container } = await renderEditorTabs();

    const sortableTabs = container.querySelectorAll('[data-editor-tab-sortable]');
    expect(sortableTabs).toHaveLength(visibleTabIds.length);
    for (const tab of sortableTabs) {
      expect(tab.getAttribute('aria-keyshortcuts')).toBeNull();
    }
  });

  test('keeps folder, asset, and new-tab branches closeable and independently activatable', async () => {
    const { assetId, folderId, newId } = defaultTabs();
    await renderEditorTabs();

    const folderTab = tabButton('docs/team/');
    expect(folderTab.textContent).toBe('docs/team/');
    await userEvent.click(folderTab);
    expect(activateTab).toHaveBeenCalledWith(folderId);

    const assetTab = tabButton('images/cat.png');
    expect(assetTab.textContent).toBe('images/cat.png');
    await userEvent.click(assetTab);
    expect(activateTab).toHaveBeenCalledWith(assetId);

    const activateNewTabButton = screen.getByRole('button', { name: 'Activate new tab' });
    await userEvent.click(activateNewTabButton);
    expect(activateNewTab).toHaveBeenCalledWith(newId);

    await userEvent.hover(activateNewTabButton);
    await userEvent.click(screen.getByRole('button', { name: 'Close new tab' }));
    expect(closeNewTab).toHaveBeenCalledWith(newId);

    await userEvent.click(screen.getByTestId('editor-new-tab-button'));
    expect(openNewTab).toHaveBeenCalledTimes(1);
  });

  test('Electron host makes tab-strip backgrounds draggable while controls opt out', async () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: {},
    });

    const { container } = await renderEditorTabs();
    const root = container.firstElementChild as HTMLElement;
    const overflowRoot = root.firstElementChild as HTMLElement;
    const scrollViewport = container.querySelector<HTMLElement>(
      '[data-editor-tab-scroll]',
    )?.parentElement;
    const newTabButton = screen.getByTestId('editor-new-tab-button');

    expect(root.getAttribute('data-editor-pane-tabs')).toBe('pane-a');
    expect(root.getAttribute('data-electron-drag')).toBe('');
    expectVisualClassTokens(root.className, ['[-webkit-app-region:drag]']);
    expectVisualClassTokensAbsent(root.className, ['[-webkit-app-region:no-drag]']);
    expect(overflowRoot.getAttribute('data-electron-drag')).toBe('');
    expectVisualClassTokens(overflowRoot.className, ['[-webkit-app-region:drag]']);
    expectVisualClassTokensAbsent(overflowRoot.className, ['[-webkit-app-region:no-drag]']);
    expect(scrollViewport).toBeTruthy();
    expectVisualClassTokens(scrollViewport?.className, ['[-webkit-app-region:no-drag]']);
    expectVisualClassTokens(newTabButton.className, ['[-webkit-app-region:no-drag]']);
  });

  test('a leading control comes before the tabs', async () => {
    const { container } = await renderEditorTabs({
      leading: <button type="button">Files</button>,
    });
    const leading = screen.getByRole('button', { name: 'Files' });
    const firstTab = requireElement(container, '[data-editor-tab-sortable]');

    expect(
      leading.compareDocumentPosition(firstTab) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test('does not scroll outer layout when a unified-header tab strip mounts', async () => {
    const { container, outerLayout, rerender } = await renderTabsInScrollingLayout({
      spacerAbove: 400,
    });
    const tabRow = requireElement(container, '[data-editor-pane-tabs]');
    expect(tabRow.getBoundingClientRect().top).toBeGreaterThan(
      outerLayout.getBoundingClientRect().bottom,
    );

    expect(outerLayout.scrollTop).toBe(0);

    activePath = 'docs/team/readme.txt';
    activeTabId = 'docs/team/readme.txt';
    rerender();

    expect(outerLayout.scrollTop).toBeGreaterThan(0);
  });

  test('scrolls a newly selected tab clear of the fade without smooth motion', async () => {
    const { container, outerLayout, rerender } = await renderTabsInScrollingLayout({
      spacerAbove: 40,
    });
    const scrollStrip = requireElement(container, '[data-editor-tab-scroll]');
    const readmeTab = requireElement(container, '[data-editor-tab-id="docs/team/readme.txt"]');
    expect(readmeTab.getBoundingClientRect().right).toBeGreaterThan(
      scrollStrip.getBoundingClientRect().right,
    );

    activePath = 'docs/team/readme.txt';
    activeTabId = 'docs/team/readme.txt';
    rerender();

    const stripBox = scrollStrip.getBoundingClientRect();
    const tabBox = readmeTab.getBoundingClientRect();
    expect(scrollStrip.scrollLeft).toBeGreaterThan(0);
    expect(tabBox.left).toBeGreaterThanOrEqual(stripBox.left);
    const clearance = 4 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    expect(stripBox.right - tabBox.right).toBeCloseTo(clearance, 0);
    expect(outerLayout.scrollTop).toBe(0);
  });

  test('maps a vertical wheel gesture to the overflowing tab strip', async () => {
    activePath = 'docs/team/notes.md';
    activeTabId = activePath;
    const { container } = await renderNarrowEditorTabs();
    const scrollStrip = requireElement(container, '[data-editor-tab-scroll]');
    expect(scrollStrip.scrollWidth).toBeGreaterThan(scrollStrip.clientWidth + 128);
    await userEvent.wheel(scrollStrip, { delta: { y: 64 } });
    await expect.poll(() => scrollStrip.scrollLeft).toBe(64);
    await userEvent.wheel(scrollStrip, { delta: { y: 64 } });
    await expect.poll(() => scrollStrip.scrollLeft).toBe(128);
  });

  test.for(['ltr', 'rtl'] as const)(
    'grows the tab fade from the hidden scroll distance in %s',
    async (direction, { signal }) => {
      activePath = 'docs/team/notes.md';
      activeTabId = activePath;
      const { container, rerender } = await renderNarrowEditorTabs(direction);
      const frame = requireElement(container, '[dir]');
      const strip = requireElement(frame, '[data-editor-tab-scroll]');
      frame.style.backgroundColor = 'white';
      strip.style.backgroundColor = 'black';
      const fullFade = 4 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const scrollRange = strip.scrollWidth - strip.clientWidth;
      expect(scrollRange).toBeGreaterThan(fullFade * 2 + 16);
      expect(getComputedStyle(strip).scrollbarWidth).toBe('none');
      expect(strip.scrollLeft).toBe(0);

      const readEdges = async () => {
        const pixels = await tabStripEdgePixels(strip);
        return direction === 'rtl'
          ? { start: pixels.right, end: pixels.left }
          : { start: pixels.left, end: pixels.right };
      };
      for (const [distance, startBand, endBand] of [
        [0, 0, fullFade],
        [16, 16, fullFade],
        [fullFade + 16, fullFade, fullFade],
        [scrollRange - 16, fullFade, 16],
        [scrollRange, fullFade, 0],
      ] as const) {
        if (distance > 0) {
          const scrolled = new Promise<void>((resolve) => {
            strip.addEventListener('scroll', () => resolve(), { once: true, signal });
          });
          strip.scrollLeft = direction === 'rtl' ? -distance : distance;
          expect(Math.abs(strip.scrollLeft)).toBe(distance);
          await scrolled;
        }
        const { start, end } = await readEdges();
        for (const [readPixel, band] of [
          [start, startBand],
          [end, endBand],
        ] as const) {
          if (band > 0) {
            const halfway = readPixel(Math.floor(band / 2));
            expect(halfway).toBeGreaterThan(100);
            expect(halfway).toBeLessThan(155);
          }
          expect(readPixel(Math.ceil(band))).toBeLessThan(10);
        }
      }

      openTabs = openTabs.slice(0, 2);
      visibleTabIds = openTabs;
      rerender();
      expect(strip.scrollWidth).toBe(strip.clientWidth);
      const { start, end } = await readEdges();
      expect(start(0)).toBeLessThan(10);
      expect(end(0)).toBeLessThan(10);
    },
  );

  test('double-click keeps a page, folder or asset tab open', async () => {
    const { assetId, folderId } = defaultTabs();
    await renderEditorTabs();

    await userEvent.dblClick(tabButton('docs/team/notes.md'));
    expect(promoteTab).toHaveBeenCalledWith('docs/team/notes.md');

    promoteTab.mockClear();
    await userEvent.dblClick(tabButton('docs/team/'));
    expect(promoteTab).toHaveBeenCalledWith(folderId);

    promoteTab.mockClear();
    await userEvent.dblClick(tabButton('images/cat.png'));
    expect(promoteTab).toHaveBeenCalledWith(assetId);
  });

  test('modifier hold delays per-tab shortcut hints and non-active close affordances', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await renderEditorTabs();

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    await userEvent.keyboard('{Meta>}');
    await expect.poll(() => vi.getTimerCount()).toBeGreaterThan(0);

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expectVisualClassTokens(
      screen.getByRole('button', { name: 'Close docs/team/notes.md' }).getAttribute('class'),
      ['pointer-events-none', 'opacity-0'],
    );
    expectVisualClassTokens(
      screen.getByRole('button', { name: 'Close new tab' }).getAttribute('class'),
      ['pointer-events-none', 'opacity-0'],
    );

    act(() => {
      vi.advanceTimersByTime(999);
    });

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expectVisualClassTokens(
      screen.getByRole('button', { name: 'Close docs/team/notes.md' }).getAttribute('class'),
      ['pointer-events-none', 'opacity-0'],
    );

    act(() => {
      vi.advanceTimersByTime(1);
    });

    expect(
      screen.getAllByTestId('editor-tab-shortcut-hint').map((node) => node.textContent),
    ).toEqual(['⌘1', '⌘2', '⌘3', '⌘4', '⌘5', '⌘6']);
    expect(screen.queryByRole('button', { name: 'Close docs/team/notes.md' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close new tab' })).toBeNull();

    fireEvent.blur(window);

    expect(screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Close docs/team/notes.md' })).toBeTruthy();

    await userEvent.keyboard('{Meta>}');
    await expect.poll(() => vi.getTimerCount()).toBeGreaterThan(0);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getAllByTestId('editor-tab-shortcut-hint')).toHaveLength(6);

    await userEvent.keyboard('{/Meta}');

    await expect.poll(() => screen.queryAllByTestId('editor-tab-shortcut-hint')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Close docs/team/notes.md' })).toBeTruthy();
  });
});

describe('EditorTabs shortcuts with the editor hidden', () => {
  beforeEach(() => {
    resetState();
    __resetPaneVisibilityStoreForTests();
  });

  afterEach(() => {
    cleanup();
    __resetPaneVisibilityStoreForTests();
  });

  test.each([
    { shortcut: 'tab-new', keys: () => withPrimary('t'), performs: openNewTab },
    {
      shortcut: 'tab-reopen-closed',
      keys: () => withPrimary('{Shift>}T{/Shift}'),
      performs: reopenClosedTab,
    },
    { shortcut: 'tab-next', keys: () => '{Control>}{Tab}{/Control}', performs: activateTab },
    {
      shortcut: 'tab-previous',
      keys: () => '{Control>}{Shift>}{Tab}{/Shift}{/Control}',
      performs: activateTab,
    },
    { shortcut: 'jump to tab 1', keys: () => withPrimary('1'), performs: activateTab },
  ])('$shortcut shows a hidden editor before acting', async ({ keys, performs }) => {
    const log: Array<PaneVisibilityRequest | 'act'> = [];
    paneVisibilityStore.subscribeRequests((request) => log.push(request));
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
    performs.mockImplementation(() => log.push('act'));
    onTestFinished(() => {
      performs.mockReset();
    });
    await renderEditorTabs();

    await userEvent.keyboard(keys());

    expect(log).toEqual([{ pane: 'editor', open: true }, 'act']);
  });
});

describe('EditorTabs global chords — overlay gate', () => {
  beforeEach(() => {
    resetState();
  });

  afterEach(() => {
    cleanup();
  });

  async function renderTabsUnderOverlay() {
    const { EditorTabs } = await import('./EditorTabs');
    const { Dialog, DialogContent, DialogDescription, DialogTitle } = await import(
      '@/components/ui/base-dialog'
    );
    const view = renderWithI18n(
      <TooltipProvider>
        <EditorTabs paneId="pane-a" />
        <Dialog open>
          <DialogContent>
            <DialogTitle>Command palette</DialogTitle>
            <DialogDescription>Search files and commands</DialogDescription>
          </DialogContent>
        </Dialog>
      </TooltipProvider>,
    );
    await expect.poll(() => screen.queryByRole('dialog')).not.toBeNull();
    return view;
  }

  test('leaves unclaimed chords alone while an overlay is open', async () => {
    await renderTabsUnderOverlay();

    const reachedDocument: string[] = [];
    const prevented: string[] = [];
    const recordChord = (event: KeyboardEvent) => {
      if (MODIFIER_CODES.has(event.code)) return;
      reachedDocument.push(event.code);
      if (event.defaultPrevented) prevented.push(event.code);
    };
    document.addEventListener('keydown', recordChord, { capture: true });
    onTestFinished(() => document.removeEventListener('keydown', recordChord, { capture: true }));

    for (const key of ['c', 'v', 'x', 'a', 'z']) {
      await userEvent.keyboard(withPrimary(key));
    }
    await userEvent.keyboard(withPrimary('{Shift>}z{/Shift}'));
    for (const key of ['{ArrowDown}', '{ArrowUp}', '{Enter}']) {
      await userEvent.keyboard(key);
    }
    expect(prevented).toEqual([]);
    await userEvent.keyboard('{Escape}');

    expect(reachedDocument).toEqual([
      'KeyC',
      'KeyV',
      'KeyX',
      'KeyA',
      'KeyZ',
      'KeyZ',
      'ArrowDown',
      'ArrowUp',
      'Enter',
      'Escape',
    ]);
    expect(openNewTab).not.toHaveBeenCalled();
    expect(activateTab).not.toHaveBeenCalled();
    expect(reopenClosedTab).not.toHaveBeenCalled();
  });
});

describe('EditorTabs number keys beside a focused agents panel or terminal', () => {
  beforeEach(() => {
    resetState();
    __resetPaneVisibilityStoreForTests();
  });

  afterEach(() => {
    cleanup();
    __resetPaneVisibilityStoreForTests();
  });

  async function renderBesideSessionTabs() {
    const { EditorTabs } = await import('./EditorTabs');
    return renderWithI18n(
      <TooltipProvider>
        <EditorTabs paneId="pane-a" />
        <Button>Outside the panel</Button>
        <div
          ref={(element) => {
            if (element) markSessionTabsHost(element);
          }}
        >
          <Button>Agent chat</Button>
        </div>
      </TooltipProvider>,
    );
  }

  test('a number key jumps the editor tabs from outside the panel but not from inside it', async () => {
    await renderBesideSessionTabs();

    screen.getByRole('button', { name: 'Outside the panel' }).focus();
    await userEvent.keyboard(withPrimary('1'));
    expect(activateTab).toHaveBeenLastCalledWith('docs/team/notes.md');

    activateTab.mockClear();
    screen.getByRole('button', { name: 'Agent chat' }).focus();
    await userEvent.keyboard(withPrimary('1'));
    await userEvent.keyboard(withPrimary('9'));
    expect(activateTab).not.toHaveBeenCalled();
    expect(activateNewTab).not.toHaveBeenCalled();
  });

  test('a number key inside the panel leaves a hidden editor hidden', async () => {
    const requests: PaneVisibilityRequest[] = [];
    paneVisibilityStore.subscribeRequests((request) => requests.push(request));
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
    await renderBesideSessionTabs();

    screen.getByRole('button', { name: 'Agent chat' }).focus();
    await userEvent.keyboard(withPrimary('1'));

    expect(requests).toEqual([]);
  });

  test('holding the modifier shows editor tab numbers only while focus stays outside the panel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await renderBesideSessionTabs();
    const inside = screen.getByRole('button', { name: 'Agent chat' });
    const outside = screen.getByRole('button', { name: 'Outside the panel' });
    const numbers = () => screen.queryAllByTestId('editor-tab-shortcut-hint').length;
    const hold = async (from: HTMLElement) => {
      from.focus();
      await userEvent.keyboard('{Meta>}');
    };
    const wait = () => act(() => vi.advanceTimersByTime(1000));

    await hold(inside);
    wait();
    expect(numbers()).toBe(0);
    await userEvent.keyboard('{/Meta}');

    await hold(outside);
    await expect.poll(() => vi.getTimerCount()).toBeGreaterThan(0);
    act(() => inside.focus());
    wait();
    expect(numbers()).toBe(0);
    await userEvent.keyboard('{/Meta}');

    await hold(outside);
    await expect.poll(() => vi.getTimerCount()).toBeGreaterThan(0);
    wait();
    expect(numbers()).toBeGreaterThan(0);
    act(() => inside.focus());
    expect(numbers()).toBe(0);
    await userEvent.keyboard('{/Meta}');
  });
});

expectPageListDoublesToConform('usePageList');

describe('quiet marks on a highlighted tab, in a theme whose quiet text fades there', () => {
  withAppStylesheet();

  beforeEach(() => {
    resetState();
  });

  afterEach(() => {
    cleanup();
  });

  function shellOf(accessibleName: string): HTMLElement {
    const shell = tabButton(accessibleName).closest<HTMLElement>('[data-editor-tab-sortable]');
    if (shell === null) throw new Error(`no tab shell for ${accessibleName}`);
    return shell;
  }

  function closeButtonOf(accessibleName: string): HTMLElement {
    return within(shellOf(accessibleName)).getByRole('button', { name: `Close ${accessibleName}` });
  }

  async function expectMarksVisible(accessibleName: string, path: string) {
    await settleAnimations();
    const shell = within(shellOf(accessibleName));
    expect(textMeasurement(shell.getByText(path)).ratio, path).toBeGreaterThanOrEqual(3);
    expect(textMeasurement(closeButtonOf(accessibleName)).ratio, 'close').toBeGreaterThanOrEqual(3);
  }

  test.each([
    { tab: 'Legal/Plan.md', path: 'Legal' },
    { tab: 'images/cat.png', path: 'images/' },
  ])('the path and close button of $tab stay visible under the pointer', async ({ tab, path }) => {
    applyTheme({ id: 'solarized', kind: 'dark' });
    openTabs = ['Legal/Plan.md', 'Sales/Plan.md', assetTabId('images/cat.png')];
    visibleTabIds = openTabs;
    newTabIds = [];
    activePath = 'Sales/Plan.md';
    activeTabId = 'Sales/Plan.md';
    pinnedTabIds = [activeTabId];
    pageMeta = new Map(
      ['Legal/Plan.md', 'Sales/Plan.md'].map((name) => [name, pageMetaWithExt('.md')]),
    );
    await commands.parkPointerOutsideViewport();
    await renderEditorTabs();
    const resting = textMeasurement(within(shellOf(tab)).getByText(path));

    await userEvent.hover(tabButton(tab));
    await settleAnimations();
    expect(textMeasurement(within(shellOf(tab)).getByText(path)).background).not.toEqual(
      resting.background,
    );
    await expectMarksVisible(tab, path);
    const pin = screen.getByRole('button', { name: 'Unpin Sales/Plan.md' });
    expect(textMeasurement(pin).ratio, 'selected pin').toBeGreaterThanOrEqual(3);

    await userEvent.hover(closeButtonOf(tab));
    await expectMarksVisible(tab, path);
  });

  test.each([
    { tab: 'Sales/Plan.md', id: 'Sales/Plan.md', path: 'Sales' },
    { tab: 'images/cat.png', id: assetTabId('images/cat.png'), path: 'images/' },
    { tab: 'docs/team/', id: folderTabId('docs/team'), path: 'docs/' },
  ])(
    'the path and close button of $tab stay visible while it is selected, in either pane',
    async ({ tab, id, path }) => {
      applyTheme({ id: 'solarized', kind: 'dark' });
      openTabs = [...new Set(['Legal/Plan.md', 'Sales/Plan.md', id])];
      visibleTabIds = openTabs;
      newTabIds = [];
      activePath = 'Sales/Plan.md';
      activeTabId = id;
      pageMeta = new Map(
        ['Legal/Plan.md', 'Sales/Plan.md'].map((name) => [name, pageMetaWithExt('.md')]),
      );
      await commands.parkPointerOutsideViewport();
      await renderEditorTabs();
      await expectMarksVisible(tab, path);
      const focused = textMeasurement(shellOf(tab)).background;
      cleanup();

      focusedPaneId = 'pane-b';
      await renderEditorTabs();
      await expectMarksVisible(tab, path);
      expect(textMeasurement(shellOf(tab)).background).not.toEqual(focused);
    },
  );
});
