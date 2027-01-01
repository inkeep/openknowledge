import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { useDocConflict } from '@/hooks/use-conflicts';
import { DOCUMENT_MIN_WIDTH_PX, FILE_SIDEBAR_WIDTH_COOKIE } from '@/lib/brain-layout';
import { readDocPanelWidth } from '@/lib/doc-panel-width-store';
import { readPins } from '@/lib/sidebar-pin-store';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  runPaneCommand,
} from './pane-window.test-helper';
import {
  backToEditor,
  dragSideways,
  editorCard,
  editorSurface,
  expectCoverFillsTheCard,
  filesPanel,
  filesToggle,
  informationPanel,
  informationToggle,
  part,
  shownCovers,
  sidewaysOverflow,
  takesTheClick,
  widthOf,
} from './side-panel-window.test-helper';

vi.mock(import('@/hooks/use-conflicts'), { spy: true });

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { key: null, storageArea: localStorage }));
  onTestFinished(() => cookieStore.delete(FILE_SIDEBAR_WIDTH_COOKIE));
});

const HEIGHT = 800;
const documentColumn = () => part('[data-editor-workspace-column]');
const informationDivider = page.getByRole('separator', { name: 'Resize document panel' });

type Docked = 'both' | 'files' | 'information' | 'neither';

async function expectDocked(docked: Docked, { whileDragging = false } = {}) {
  const files = docked === 'both' || docked === 'files';
  const information = docked === 'both' || docked === 'information';
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', String(files));
  await expect.element(informationToggle).toHaveAttribute('aria-expanded', String(information));
  await expect
    .poll(() => ({
      files: widthOf(filesPanel()) > 1,
      information: widthOf(informationPanel()) > 1,
      covers: shownCovers(),
      roomForTheDocument: widthOf(documentColumn()) >= DOCUMENT_MIN_WIDTH_PX,
      overflow: sidewaysOverflow() > 1,
      togglesOutOfReach:
        !whileDragging &&
        [filesToggle, informationToggle].some((toggle) => !takesTheClick(toggle.element())),
      overlap:
        documentColumn().getBoundingClientRect().right -
          (information ? informationPanel().getBoundingClientRect().left : Infinity) >
        1,
    }))
    .toEqual({
      files,
      information,
      covers: [],
      roomForTheDocument: true,
      overflow: false,
      togglesOutOfReach: false,
      overlap: false,
    });
}

function blockControl(selector: string) {
  return () =>
    [...documentColumn().querySelectorAll(selector)].find(
      (control) => control.getClientRects().length > 0,
    );
}

function reachableInTheColumn(control: Locator | (() => Element | undefined)): boolean {
  const element = typeof control === 'function' ? control() : control.query();
  if (!element) return false;
  const column = documentColumn().getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return takesTheClick(element) && box.left >= column.left && box.right <= column.right;
}

async function expectWidth(panel: HTMLElement, width: number) {
  await expect.poll(() => Math.abs(widthOf(panel) - width)).toBeLessThanOrEqual(1);
}

test('sidebars the reader widened give way one by one as the window narrows, and come back at the widths they had', async () => {
  await openPaneWindow({
    viewport: { width: 1600, height: HEIGHT },
    documentText: () => '---\ntitle: A titled note\n---\n\nA note in this brain.',
  });
  await expect
    .poll(() => part('[data-testid="empty-editor-state"]').getBoundingClientRect().height)
    .toBe(part('[data-editor-pane-id]').getBoundingClientRect().height);
  await openPaneDocument();
  await expectDocked('both');
  const filesBefore = widthOf(filesPanel());
  const informationBefore = widthOf(informationPanel());
  await dragSideways(page.getByRole('button', { name: 'Hide Files', exact: true }), [40, 60]);
  await expect.poll(() => widthOf(filesPanel())).toBeGreaterThan(filesBefore + 50);
  await expectWidth(informationPanel(), informationBefore);
  await dragSideways(informationDivider, [-60, -160]);
  await expect.poll(() => widthOf(informationPanel())).toBeGreaterThan(informationBefore + 150);
  const chosen = { files: widthOf(filesPanel()), information: widthOf(informationPanel()) };

  await page.viewport(860, HEIGHT);
  await expectDocked('files');
  await informationToggle.click();
  await expectDocked('information');
  await expectWidth(informationPanel(), chosen.information);
  const root = document.documentElement;
  const direction = root.dir;
  onTestFinished(() => {
    root.dir = direction;
  });
  for (const dir of ['ltr', 'rtl']) {
    root.dir = dir;
    await page.getByText('A note in this brain.', { exact: true }).hover();
    for (const control of [
      page.getByRole('button', { name: 'Markdown editor' }),
      page.getByRole('button', { name: 'Drag title to reorder' }),
      blockControl('.ok-add-block-btn'),
      blockControl('.ok-drag-grip'),
    ])
      await expect.poll(() => reachableInTheColumn(control), { message: dir }).toBe(true);
  }
  root.dir = direction;
  const beforeTheDrag = widthOf(informationPanel());
  await dragSideways(informationDivider, [-300, 0], () =>
    expectDocked('information', { whileDragging: true }),
  );
  await expectWidth(informationPanel(), beforeTheDrag);
  chosen.information = widthOf(informationPanel());
  await filesToggle.click();
  await expectDocked('files');
  for (const [width, docked] of [
    [800, 'neither'],
    [320, 'neither'],
    [1600, 'both'],
  ] as const) {
    await page.viewport(width, HEIGHT);
    await expectDocked(docked);
  }
  await expectWidth(filesPanel(), chosen.files);
  await expectWidth(informationPanel(), chosen.information);

  await informationToggle.click();
  await expectDocked('files');
  await page.viewport(800, HEIGHT);
  await expectDocked('neither');
  await page.viewport(1600, HEIGHT);
  await expectDocked('files');
  await page.viewport(800, HEIGHT);
  await informationToggle.click();
  await expectCoverFillsTheCard('doc-panel');
  await backToEditor.click();
  await page.viewport(1600, HEIGHT);
  await expectDocked('both');
  await expectWidth(informationPanel(), chosen.information);
});

test('dragging the Chat divider over the page puts information away before Files, and a cover beside Chat closes only from inside it', async () => {
  await openPaneWindow({ viewport: { width: 1800, height: HEIGHT } });
  await openPaneDocument();
  await page.getByRole('tab', { name: 'Links' }).click();
  await paneButton('Agents').click();
  const chat = page.getByRole('region', { name: 'Agent panel' });
  await expect.element(chat).toBeVisible();
  await expectDocked('both');
  const chosen = { files: widthOf(filesPanel()), information: widthOf(informationPanel()) };
  const divider = page.getByRole('separator', { name: 'Resize Agents', exact: true });
  const cardBefore = widthOf(editorCard());
  const covered = 560 - cardBefore;
  const narrowBesideChat = () =>
    dragSideways(divider, [750 - cardBefore, covered], () =>
      expectDocked(widthOf(editorCard()) > 700 ? 'files' : 'neither', { whileDragging: true }),
    );

  await narrowBesideChat();
  await expectDocked('neither');
  for (const [toggle, name, inside] of [
    [filesToggle, 'files', page.getByRole('treeitem', { name: 'note.md', exact: true })],
    [informationToggle, 'doc-panel', page.getByRole('tabpanel', { name: 'Links' })],
  ] as const) {
    await toggle.click();
    await expectCoverFillsTheCard(name);
    await expect.element(backToEditor).toHaveFocus();
    const outside = chat.getByRole('button').first().element();
    outside.focus();
    expect(outside).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(outside).toHaveFocus();
    expect(shownCovers()).toEqual([name]);
    inside.element().focus();
    await expect.element(backToEditor).not.toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.poll(shownCovers).toEqual([]);
  }

  await dragSideways(divider, [-covered]);
  await expectDocked('both');
  await expectWidth(filesPanel(), chosen.files);
  await expectWidth(informationPanel(), chosen.information);
  await expect
    .element(page.getByRole('tab', { name: 'Links' }))
    .toHaveAttribute('aria-selected', 'true');

  await narrowBesideChat();
  await informationToggle.click();
  await expectCoverFillsTheCard('doc-panel');
  await expect
    .element(page.getByRole('tab', { name: 'Links' }))
    .toHaveAttribute('aria-selected', 'true');
  await informationToggle.click();
  await expect.poll(shownCovers).toEqual([]);
  await dragSideways(divider, [-covered]);
  await expectDocked('files');

  divider.element().focus();
  await userEvent.keyboard('{Shift}');
  await expect.poll(() => getComputedStyle(divider.element()).boxShadow).not.toBe('none');
  await emulateForcedColors('light');
  await expect.poll(() => getComputedStyle(divider.element()).outlineStyle).toBe('solid');
  expect(Number.parseFloat(getComputedStyle(divider.element()).outlineWidth)).toBeGreaterThan(0);
});

const LONG_PAGE = `# Long page\n\n${Array.from({ length: 40 }, (_, n) => `## Heading ${n}\n\nBody ${n}.`).join('\n\n')}`;
const MANY_FILES = [
  'note.md',
  ...Array.from({ length: 60 }, (_, n) => `page-${String(n).padStart(2, '0')}.md`),
];

async function openAmongManyFiles(text: string) {
  const opened = await openPaneWindow({
    viewport: { width: 1600, height: 700 },
    documents: MANY_FILES,
    documentText: () => text,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(page.getByText('Body 1.', { exact: true })).toBeVisible();
  return opened;
}

function scrollerAround(element: Element): Element {
  for (let box: Element | null = element; box !== null; box = box.parentElement)
    if (
      box.scrollHeight > box.clientHeight + 100 &&
      /auto|scroll/.test(getComputedStyle(box).overflowY)
    )
      return box;
  throw new Error('Nothing around the element scrolls');
}

function focusedElement(): Element | null {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return focused;
}

test('a side panel keeps its tab, its place and the focus as it moves between dock and cover, and the page under it stays mounted', async ({
  signal,
}) => {
  await openAmongManyFiles(LONG_PAGE);
  await expectDocked('both');
  const editor = editorSurface();
  const outline = scrollerAround(
    page.getByRole('button', { name: 'Heading 1', exact: true }).element(),
  );
  const files = scrollerAround(
    page.getByRole('treeitem', { name: 'page-01.md', exact: true }).element(),
  );
  const docked = page.getByRole('button', { name: 'Heading 1', exact: true });
  await docked.click();
  await framesPassed(signal);
  expect(docked.element()).toHaveFocus();
  outline.scrollTop = 400;
  files.scrollTop = 300;
  const outlineTab = page.getByRole('tab', { name: 'Outline' });
  outlineTab.element().focus();
  expect(outlineTab.element()).toHaveFocus();

  await page.viewport(430, 700);
  await expectDocked('neither');
  await expect.element(informationToggle).toHaveFocus();
  await informationToggle.click();
  await expectCoverFillsTheCard('doc-panel');
  expect(outline.scrollTop).toBe(400);
  outlineTab.element().focus();
  await page.viewport(1400, 700);
  await expectDocked('both');
  await expect.element(outlineTab).toHaveFocus();
  expect(informationPanel().contains(outlineTab.element())).toBe(true);
  expect(outline.isConnected && outline.scrollTop).toBe(400);

  await page.viewport(430, 700);
  await filesToggle.click();
  await expectCoverFillsTheCard('files');
  expect(files.scrollTop).toBe(300);
  const file = page.getByRole('treeitem', { name: 'page-12.md', exact: true });
  file.element().focus();
  await page.viewport(1600, 700);
  await expectDocked('both');
  await expect.poll(() => focusedElement() === file.element()).toBe(true);
  expect(files.isConnected && files.scrollTop).toBe(300);
  expect(editorSurface()).toBe(editor);
});

test('a cover on a phone-width window hides the page until Back or Escape, and focus returns to the button that opened it', async ({
  signal,
}) => {
  const opened = await openAmongManyFiles('# Short page\n\nBody 1.');
  await page.viewport(390, 700);
  await expectDocked('neither');
  const composingEscape = () =>
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }),
    );

  for (const [toggle, name] of [
    [filesToggle, 'files'],
    [informationToggle, 'doc-panel'],
  ] as const) {
    await toggle.click();
    await expectCoverFillsTheCard(name);
    await expect.element(backToEditor).toHaveFocus();
    editorSurface().focus();
    expect(document.activeElement).not.toBe(editorSurface());
    composingEscape();
    await framesPassed(signal);
    expect(shownCovers()).toEqual([name]);
    await userEvent.keyboard('{Escape}');
    await expect.poll(shownCovers).toEqual([]);
    await expect.element(toggle).toHaveFocus();
    opened.sendMenuAction(name === 'files' ? 'toggle-sidebar' : 'toggle-doc-panel');
    await expect.poll(shownCovers).toEqual([name]);
    await backToEditor.click();
    await expect.poll(shownCovers).toEqual([]);
    await expect.element(toggle).toHaveFocus();
  }

  opened.sendMenuAction('toggle-sidebar');
  await expect.poll(shownCovers).toEqual(['files']);
  await page.getByRole('button', { name: 'Tree view options' }).click();
  await expect.element(page.getByRole('menu')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  expect(shownCovers()).toEqual(['files']);
  opened.sendMenuAction('toggle-doc-panel');
  await expectCoverFillsTheCard('doc-panel');
  await expect.element(page.getByRole('heading', { name: 'note.md', exact: true })).toBeVisible();
  await expect.element(backToEditor).toHaveFocus();
  opened.sendMenuAction('toggle-sidebar');
  await expectCoverFillsTheCard('files');
  await expect.element(backToEditor).toHaveFocus();

  const root = document.documentElement;
  const direction = root.dir;
  onTestFinished(() => {
    root.dir = direction;
  });
  await page.viewport(390, 240);
  const content = part('[data-files-cover] [data-sidebar="content"]');
  const backRow = part('[data-files-cover] [data-sidebar-brain-row]');
  await page.getByRole('button', { name: 'Skills Studio', exact: true }).click();
  await expect
    .poll(() => {
      content.scrollTop = content.scrollHeight;
      return content.scrollTop;
    })
    .toBeGreaterThanOrEqual(backRow.getBoundingClientRect().height);
  await expect.poll(() => takesTheClick(backToEditor.element())).toBe(true);
  root.dir = 'rtl';
  await page.viewport(320, 480);
  await expect.poll(() => takesTheClick(backToEditor.element())).toBe(true);
  opened.sendMenuAction('toggle-doc-panel');
  await expectCoverFillsTheCard('doc-panel');
  await expect.poll(() => takesTheClick(backToEditor.element())).toBe(true);
  expect(sidewaysOverflow()).toBeLessThanOrEqual(1);
  await backToEditor.click();
  await expect.poll(shownCovers).toEqual([]);

  await page.getByText('Body 1.', { exact: true }).click();
  await userEvent.keyboard('{End} Typed after the cover.');
  await expect.element(page.getByText('Body 1. Typed after the cover.')).toBeVisible();
});

test('swapped sidebars keep their widths, stay hidden if they were, and resize toward the page in both reading directions', async () => {
  await openPaneWindow({ viewport: { width: 1600, height: HEIGHT } });
  await openPaneDocument();
  const swap = () => runPaneCommand('Swap file sidebar and document panel', 'swap-editor-sidebars');
  const filesSide = () =>
    filesPanel().getBoundingClientRect().left < documentColumn().getBoundingClientRect().left
      ? 'left'
      : 'right';
  const widenFiles = async () => {
    const before = widthOf(filesPanel());
    const towardThePage = filesSide() === 'left' ? 60 : -60;
    await dragSideways(page.getByRole('button', { name: 'Hide Files', exact: true }), [
      towardThePage,
    ]);
    await expect.poll(() => widthOf(filesPanel())).toBeGreaterThan(before + 40);
  };
  await dragSideways(informationDivider, [-80]);
  const information = widthOf(informationPanel());
  await swap();
  await expect.poll(filesSide).toBe('right');
  await expectWidth(informationPanel(), information);
  await widenFiles();
  await informationToggle.click();
  await expectDocked('files');
  await swap();
  await expect.poll(filesSide).toBe('left');
  await expectDocked('files');

  const root = document.documentElement;
  const direction = root.dir;
  onTestFinished(() => {
    root.dir = direction;
  });
  root.dir = 'rtl';
  await expect.poll(filesSide).toBe('right');
  await widenFiles();
  await swap();
  await expect.poll(filesSide).toBe('left');
  await widenFiles();
});

test('arrow keys resize the document panel and keep its width after reopening', async ({
  signal,
}) => {
  await openPaneWindow({ viewport: { width: 1600, height: HEIGHT } });
  await openPaneDocument();
  await expectDocked('both');
  const handle = informationDivider.element();
  const value = () => Number(handle.getAttribute('aria-valuenow'));
  handle.focus();
  expect(handle).toHaveFocus();
  const before = widthOf(informationPanel());
  const start = value();
  await userEvent.keyboard('{ArrowLeft}');
  await framesPassed(signal);
  await expect.poll(readDocPanelWidth).toBeGreaterThan(before);
  const chosen = widthOf(informationPanel());
  expect(chosen).toBeGreaterThan(before);
  expect(value()).toBeGreaterThan(start);
  await expect.poll(readDocPanelWidth).toBe(Math.round(chosen));
  await informationToggle.click();
  await expectDocked('files');
  await informationToggle.click();
  await expectWidth(informationPanel(), chosen);
});

test('a keyboard collapse returns focus to the control that reopens the panel', async () => {
  await openPaneWindow({ viewport: { width: 1600, height: HEIGHT } });
  await openPaneDocument();
  await expectDocked('both');
  informationDivider.element().focus();
  await userEvent.keyboard('{Enter}');
  await expectDocked('files');
  await expect.element(informationToggle).toHaveFocus();
  expect(readPins().right?.above).toBe('collapsed');
});

test('a keyboard collapse keeps focus in the window when no control reopens the panel', async () => {
  vi.mocked(useDocConflict).mockImplementation((path) =>
    path === 'note.md'
      ? { file: 'note.md', documentPath: 'note.md', detectedAt: '2026-12-01T12:00:00.000Z' }
      : null,
  );
  onTestFinished(() => {
    vi.mocked(useDocConflict).mockReset();
  });
  await openPaneWindow({ viewport: { width: 1600, height: HEIGHT } });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(informationDivider).toBeVisible();
  await expect.element(informationToggle).not.toBeInTheDocument();
  informationDivider.element().focus();
  expect(informationDivider.element()).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => widthOf(informationPanel())).toBe(0);
  expect(part('[data-editor-region]')).toHaveFocus();
});

const widenWithTheKeyboard = async () => {
  informationDivider.element().focus();
  await userEvent.keyboard('{End}');
  expect(informationDivider.element()).toHaveFocus();
};

test.each([
  { way: 'the keyboard', widen: widenWithTheKeyboard, width: 1150, inset: 0 },
  { way: 'the keyboard', widen: widenWithTheKeyboard, width: 1150, inset: 0.4 },
  {
    way: 'a drag',
    widen: () => dragSideways(informationDivider, [-60, -700]),
    width: 1150,
    inset: 0.4,
  },
])(
  'the widest panel $way can choose stays open ($width px window, $inset px inset)',
  async ({ widen, width, inset }) => {
    const { style } = document.body;
    style.paddingRight = `${inset}px`;
    onTestFinished(() => {
      style.paddingRight = '';
    });
    await openPaneWindow({ viewport: { width: 1600, height: HEIGHT } });
    await openPaneDocument();
    await page.viewport(width, HEIGHT);
    await expectDocked('both');
    const before = widthOf(informationPanel());
    await widen();
    await expect.poll(readDocPanelWidth).toBeGreaterThan(before);
    await expect
      .poll(() => Math.abs(widthOf(informationPanel()) - readDocPanelWidth()))
      .toBeLessThanOrEqual(1);
  },
);
