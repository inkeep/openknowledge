import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { cleanup, fireEvent } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { FileAccessContext } from '@/cloud-web/file-access';
import { PageListProvider } from '@/components/PageListContext';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { publishAskComposerHeight } from '@/editor/ask-composer-inset';
import { BubbleMenuBar } from '@/editor/bubble-menu/BubbleMenuBar';
import { shouldShowBubbleMenu } from '@/editor/bubble-menu/bubble-menu-state';
import { scheduleInlineMermaid } from '@/editor/components/inline-mermaid-admission';
import { loadPanzoom } from '@/editor/components/Mermaid';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { textPosition } from '@/editor/editor-rig.test-helper';
import { scopeExtensionsToDocument, sharedExtensions } from '@/editor/extensions/shared';
import { startHeadingLanding } from '@/editor/heading-landing';
import { InteractionLayerView } from '@/editor/interaction-layer';
import { getInteractionLayer } from '@/editor/interaction-layer-host';
import { layOutEveryBlock } from '@/editor/lay-out-every-block.test-helper';
import { fence } from '@/editor/mermaid-page.test-helper';
import {
  applyRemoteChange,
  buildSeededPatternDProvider,
  fakeClipboard,
} from '@/editor/pattern-d-provider.test-helper';
import { revealSearchHit } from '@/editor/reveal-search-hit';
import { __resetScrollRestoreCoordination } from '@/editor/scroll-restore-coordination';
import { buildPatternDConstructorOptions } from '@/editor/TiptapEditor';
import { TableCellHandles } from '@/editor/table-controls/TableCellHandles';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { replaceRawBody } from '../../../../server/src/bridge-intake.ts';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { markContrast } from '../../../tests/foundation/painted-contrast.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../../tests/foundation/theme-contrast.test-helper';
import { FindReplaceController } from './FindReplaceController';
import {
  expectMarksTinted,
  highlightStyle,
  isTinted,
  markedElements,
} from './highlight-tint.test-helper';
import { getFindReplaceState, isSelectionPlacedByFind } from './tiptap-find-replace-extension';

const DOC_NAME = 'notes/find-on-page';
const FIND = '{ControlOrMeta>}f{/ControlOrMeta}';
const REPLACE = isMacOS() ? '{Meta>}{Alt>}f{/Alt}{/Meta}' : '{Control>}h{/Control}';
const NEXT_MATCH = '{ControlOrMeta>}g{/ControlOrMeta}';

vi.mock(import('../mentions/mention-discovery'), async (load) => ({
  ...(await load()),
  getCachedMentionPerson: (userId) => ({ userId, displayName: 'Needle Smith', removed: false }),
}));

vi.mock('@/lib/brain-listing', () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));

beforeEach(() => serveLocalBrainBootstrap());

const extensions = scopeExtensionsToDocument(sharedExtensions, DOC_NAME);
const markdownManager = new MarkdownManager({ extensions });

function Page({ markdown, onEditor }: { markdown: string; onEditor: (editor: Editor) => void }) {
  const editor = useEditor({
    extensions,
    content: markdownManager.parse(markdown, { sourcePath: DOC_NAME }) as object,
    immediatelyRender: true,
    onCreate: ({ editor }) => onEditor(editor),
  });
  return (
    <FileAccessContext value={null}>
      <SingleFileModeProvider>
        <PageListProvider enabled={false}>
          <FindReplaceController activePath={DOC_NAME} isSourceMode={false} />
          <div
            data-testid="editor-scroll-container"
            className={`tiptap-editor ${DOCUMENT_SCROLL_HOST_CLASS}`}
            style={{ position: 'relative', height: 400, overflow: 'auto', padding: 48 }}
          >
            <EditorContent editor={editor} />
            <TableCellHandles editor={editor} />
          </div>
          <BubbleMenuBar editor={editor} />
          <InteractionLayerView store={getInteractionLayer(editor).store} />
        </PageListProvider>
      </SingleFileModeProvider>
    </FileAccessContext>
  );
}

async function openPage(markdown: string) {
  await page.viewport(1000, 700);
  const ready = Promise.withResolvers<Editor>();
  renderWithI18n(<Page markdown={markdown} onEditor={ready.resolve} />);
  const editor = await ready.promise;
  registerEditor(DOC_NAME, editor);
  onTestFinished(() => {
    cleanup();
    unregisterEditor(DOC_NAME, editor);
  });
  const bar = page.getByTestId('find-replace-bar');
  return {
    editor,
    bar,
    query: bar.getByRole('textbox', { name: 'Find', exact: true }),
    replacement: bar.getByRole('textbox', { name: 'Replace', exact: true }),
    paragraph: (text: string) => page.getByRole('paragraph').filter({ hasText: text }),
    scroller: page.getByTestId('editor-scroll-container'),
    markdown: () => markdownManager.serialize(editor.getJSON()),
  };
}

test('a late Mermaid hit keeps Replace on the selected paragraph', async () => {
  const started = Promise.withResolvers<void>();
  const release = scheduleInlineMermaid(document.body, started.resolve);
  onTestFinished(release);
  await started.promise;
  const { editor, bar, query, replacement, markdown } = await openPage(
    [fence('flowchart LR\nA[Harbor] --> B[Road]'), 'First Harbor', 'Second Harbor'].join('\n\n'),
  );
  await userEvent.keyboard(REPLACE);
  await query.fill('Harbor');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await userEvent.keyboard('{Enter}');
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  expect(editor.state.selection.$from.parent.textContent).toBe('Second Harbor');
  release();
  await expect.element(bar).toMatchTextContent(/\/ 3/);
  await replacement.fill('Dock');
  await bar.getByRole('button', { name: 'Replace current match' }).click();
  expect(markdown()).toContain('First Harbor\n\nSecond Dock');
});

test('a diagram finishing the old query cannot choose the replacement for a new query', async () => {
  const { editor, bar, query, replacement, markdown } = await openPage(
    [fence('flowchart LR\nA[Harbor] --> B[Road]'), 'First Harbor gate', 'Second Harbor gate'].join(
      '\n\n',
    ),
  );
  await expect.element(page.getByText('Road', { exact: true })).toBeVisible();
  const drawing = editor.view.dom.querySelector<HTMLElement>('[data-component-type="mermaid"]');
  assert(drawing);
  drawing.hidden = true;
  await userEvent.keyboard(REPLACE);
  await query.fill('Harbor');
  await expect.element(bar).toHaveAttribute('data-find-total', '2');
  await replacement.fill('entrance');
  fireEvent.change(query.element(), { target: { value: 'gate' } });
  drawing.hidden = false;
  await Promise.resolve();
  expect(getFindReplaceState(editor.state).activeIndex).toBe(1);
  fireEvent.keyDown(replacement.element(), { key: 'Enter' });
  expect(markdown()).toContain('First Harbor entrance\n\nSecond Harbor gate');
});

test('editing a different label keeps Replace on the selected paragraph', async () => {
  const chart = 'flowchart LR\nA[Harbor] --> B[Road]';
  const { editor, bar, query, replacement, markdown } = await openPage(
    [fence(chart), 'First Harbor', 'Second Harbor'].join('\n\n'),
  );
  await expect.element(page.getByText('Road', { exact: true })).toBeVisible();
  await userEvent.keyboard(REPLACE);
  await query.fill('Harbor');
  await expect.element(bar).toHaveAttribute('data-find-total', '3');
  editor.commands.setActiveFindIndex(1);
  editor.commands.selectCurrentFindMatch();
  expect(editor.state.selection.$from.parent.textContent).toBe('First Harbor');
  const block = editor.state.doc.firstChild;
  assert(block);
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(0, undefined, {
      ...block.attrs,
      props: { chart: chart.replace('Road', 'Bridge') },
    }),
  );
  await expect.element(page.getByText('Bridge', { exact: true })).toBeVisible();
  await replacement.fill('Dock');
  await bar.getByRole('button', { name: 'Replace current match' }).click();
  expect(markdown()).toContain('First Dock\n\nSecond Harbor');
});

test('a redrawn or hidden diagram match cannot turn Replace into a prose edit', async () => {
  const chart = 'flowchart LR\nA[Harbor tick] --> B[Harbor task]';
  const { editor, bar, query, replacement, markdown } = await openPage(
    [fence(chart), 'Harbor notes'].join('\n\n'),
  );
  await expect.element(page.getByText('Harbor task', { exact: true })).toBeVisible();
  await userEvent.keyboard(REPLACE);
  await query.fill('Harbor');
  await expect.element(bar).toHaveAttribute('data-find-total', '3');
  editor.commands.setActiveFindIndex(1);
  expect(activeDiagramText()?.textContent).toBe('Harbor task');
  const block = editor.state.doc.firstChild;
  assert(block);
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(0, undefined, {
      ...block.attrs,
      props: { chart: chart.replace('Harbor tick', 'Pier') },
    }),
  );
  await expect.element(page.getByText('Pier', { exact: true })).toBeVisible();
  await expect.element(bar).toHaveAttribute('data-find-total', '2');
  expect(activeDiagramText()?.textContent).toBe('Harbor task');
  const drawing = editor.view.dom.querySelector<HTMLElement>('[data-component-type="mermaid"]');
  assert(drawing);
  drawing.hidden = true;
  await expect.element(bar).toHaveAttribute('data-find-total', '1');
  await replacement.fill('Dock');
  const replace = bar.getByRole('button', { name: 'Replace current match' });
  await replace.click();
  expect(markdown()).toContain('Harbor notes');
  await replace.click();
  expect(markdown()).toContain('Dock notes');
});

test('Find paints diagram matches without the custom highlight registry', async () => {
  const { editor, query, bar } = await openPage(
    fence('flowchart LR\nA[Harbor] --> B[Harbor road]'),
  );
  await expect.element(page.getByText('Harbor', { exact: true })).toBeVisible();
  const saved = Object.getOwnPropertyDescriptor(CSS, 'highlights');
  Reflect.deleteProperty(CSS, 'highlights');
  expect(CSS.highlights).toBeUndefined();
  onTestFinished(() => {
    if (saved) Object.defineProperty(CSS, 'highlights', saved);
    else Reflect.deleteProperty(CSS, 'highlights');
  });
  await userEvent.keyboard(FIND);
  await query.fill('Harbor');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  expect(editor.view.dom.querySelectorAll('[data-diagram-find-marks] span')).toHaveLength(2);
  const marker = editor.view.dom.querySelector('[data-diagram-find-active]');
  assert(marker);
  expect(marker.getBoundingClientRect().width).toBeGreaterThan(0);
  await userEvent.keyboard('{Escape}');
  expect(editor.view.dom.querySelector('[data-diagram-find-marks]')).toBeNull();
});

test('Find visits visible Mermaid labels in page order and only replaces prose', async () => {
  const chart = 'flowchart LR\n%% NotDisplayed\nHiddenId[North] -->|North| B[South]';
  const { editor, bar, query, markdown, replacement } = await openPage(
    ['North of town', fence(chart), 'Go North'].join('\n\n'),
  );
  const canvas = editor.view.dom.querySelector('[data-component-type="mermaid"]');
  assert(canvas);
  await expect.element(page.getByText('South', { exact: true })).toBeVisible();
  await userEvent.keyboard(FIND);
  for (const hidden of ['NotDisplayed', 'HiddenId', 'flowchart']) {
    await query.fill(hidden);
    await expect.poll(() => getFindReplaceState(editor.state).query).toBe(hidden);
    await expect.element(bar).toMatchTextContent(/No results/);
  }
  await query.fill('North');
  await expect.element(bar).toMatchTextContent(/1 \/ 4/);
  for (const current of [2, 3]) {
    await userEvent.keyboard('{Enter}');
    await expect.element(bar).toMatchTextContent(new RegExp(`${current} / 4`));
    expect(canvas.contains(activeDiagramText() ?? null)).toBe(true);
    expect(activeDiagramText()?.textContent).toContain('North');
    expectMarksTinted('ok-find-node-match', 'ok-find-node-match-active');
  }
  await userEvent.keyboard('{Enter}');
  await expect.element(bar).toMatchTextContent(/4 \/ 4/);
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  await expect.element(bar).toMatchTextContent(/3 \/ 4/);
  await bar.getByRole('button', { name: 'Show replace' }).click();
  await replacement.fill('East');
  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  expect(markdown()).toContain(chart);
  expect(markdown()).toContain('East of town');
  expect(markdown()).toContain('Go East');
  await userEvent.keyboard('{Escape}');
  expect(activeDiagramText()).toBeUndefined();
});

test('switching from the page to a live diagram draft leaves only one Find bar', async () => {
  const started = Promise.withResolvers<void>();
  const release = scheduleInlineMermaid(document.body, started.resolve);
  onTestFinished(release);
  await started.promise;
  const { editor, query, bar } = await openPage(fence('flowchart LR\nA[Harbor] --> B[Road]'));
  await userEvent.keyboard(FIND);
  await query.fill('Harbor');
  await expect.poll(() => getFindReplaceState(editor.state).query).toBe('Harbor');
  await expect.element(bar).toMatchTextContent(/No results/);
  release();
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await page.getByTestId('editor-scroll-container').getByText('Harbor', { exact: true }).dblClick();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Dock');
  await expect.element(bar).toMatchTextContent(/No results/);
  await userEvent.keyboard(FIND);
  await expect.element(query).toHaveFocus();
  await query.fill('Dock');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByText('Harbor', { exact: true })).toBeVisible();
});

test('Find pans a clipped label into the diagram viewport', async () => {
  const chart =
    'flowchart LR\n A[Hillside] --> B[Bridge] --> C[Crossroads] --> D[Ferry] --> E[Harbor] --> F[Lighthouse]';
  const { editor, query, bar } = await openPage(fence(chart));
  const expand = page.getByRole('button', { name: 'Pan & zoom' });
  await expect.element(expand).toBeEnabled();
  await loadPanzoom();
  await expect
    .poll(() => editor.view.dom.querySelector<SVGSVGElement>('.mw-svg-host > svg')?.style.transform)
    .toBeTruthy();
  await expand.click();
  const zoom = page.getByRole('button', { name: 'Zoom in' });
  for (let i = 0; i < 3; i++) {
    await zoom.click();
    await settleAnimations();
  }
  const canvas = editor.view.dom.querySelector('.ok-mermaid-svg');
  assert(canvas);
  const clipped = (name: string) => {
    const bounds = canvas.getBoundingClientRect();
    const box = page
      .getByTestId('editor-scroll-container')
      .getByText(name, { exact: true })
      .element()
      .getBoundingClientRect();
    return box.left < bounds.left || box.right > bounds.right;
  };
  const target = ['Hillside', 'Lighthouse'].find(clipped);
  assert(target);
  await userEvent.keyboard(FIND);
  await query.fill(target);
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await expect.poll(() => clipped(target)).toBe(false);
});

function activeDiagramText() {
  return CSS.highlights.get('ok-find-node-match-active')?.values().next().value?.startContainer;
}

test.each([
  ['timeline\n  2026 : Launch party', 'Launch party'],
  [
    'architecture-beta\n  service db(database)[Customer orders database]',
    'Customer orders database',
  ],
])('Find follows the displayed words across space and line breaks in %s', async (chart, phrase) => {
  const { query, bar } = await openPage(fence(chart));
  await expect.element(page.getByRole('button', { name: 'Pan & zoom' })).toBeEnabled();
  await userEvent.keyboard(FIND);
  await query.fill(phrase);
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  const last = phrase.split(' ').at(-1);
  assert(last);
  await query.fill(last);
  await expect
    .poll(() => {
      const range = CSS.highlights.get('ok-find-node-match-active')?.values().next().value;
      return range?.startContainer.textContent?.slice(range.startOffset, range.endOffset);
    })
    .toBe(last);
});

test.each([
  ['erDiagram\n CUSTOMER }|..|{ DELIVERY-ADDRESS : uses', 'DELIVERY-ADDRESS'],
  [
    'flowchart LR\n A[東京都千代田区丸の内中央郵便局前広場]',
    '東京都千代田区丸の内中央郵便局前広場',
  ],
])('Find keeps a wrapped name intact in %s', async (chart, name) => {
  const { bar, query } = await openPage(fence(chart));
  await expect.element(page.getByRole('button', { name: 'Pan & zoom' })).toBeEnabled();
  await userEvent.keyboard(FIND);
  await query.fill(name);
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  const range = CSS.highlights.get('ok-find-node-match-active')?.values().next().value;
  assert(range);
  expect(range.startContainer).not.toBe(range.endContainer);
  expect(range.startContainer.parentElement?.closest('text')?.textContent).toBe(name);
});

test('opening a disclosure makes its mounted diagram searchable', async () => {
  const { editor, bar, query } = await openPage(
    [
      '<details>',
      '<summary>Directions</summary>',
      '',
      fence('flowchart LR\nA[Hillside] --> B[Ferry]'),
      '',
      '</details>',
    ].join('\n'),
  );
  const summary = page.getByText('Directions', { exact: true });
  await expect.element(summary).toBeVisible();
  const section = summary.element().closest('details');
  assert(section);
  await userEvent.keyboard(FIND);
  await query.fill('Ferry');
  await expect.poll(() => getFindReplaceState(editor.state).query).toBe('Ferry');
  expect(section.open).toBe(false);
  await expect
    .poll(() => section.querySelector('.mw-svg-host > svg'), { timeout: 15_000 })
    .toBeTruthy();
  await expect.element(bar).toHaveAttribute('data-find-total', '0');
  await summary.click();
  await expect
    .element(page.getByTestId('editor-scroll-container').getByText('Ferry', { exact: true }))
    .toBeVisible();
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
});

test('Find keeps each occurrence of a reused Mermaid node in its own diagram', async () => {
  const { editor, bar, query } = await openPage(fence('flowchart LR\nA[Harbor] --> B[Road]'));
  const node = editor.state.doc.firstChild;
  assert(node);
  editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size, node));
  await expect.element(page.getByText('Harbor', { exact: true })).toHaveLength(2);
  const charts = editor.view.dom.querySelectorAll('[data-component-type="mermaid"]');
  await userEvent.keyboard(FIND);
  await query.fill('Harbor');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  expect(charts[0].contains(activeDiagramText() ?? null)).toBe(true);
  await userEvent.keyboard('{Enter}');
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  expect(charts[1].contains(activeDiagramText() ?? null)).toBe(true);
  const first = charts[0];
  assert(first instanceof HTMLElement);
  first.hidden = true;
  await expect.element(bar).toHaveAttribute('data-find-total', '1');
  editor.view.dispatch(editor.state.tr.delete(0, node.nodeSize));
  await expect.element(bar).toHaveAttribute('data-find-total', '1');
  await expect.poll(() => editor.view.dom.contains(activeDiagramText() ?? null)).toBe(true);
});

test('Find counts each painted label, not its transparent editing copy', async () => {
  const { editor, query, bar } = await openPage(fence('flowchart LR\nA[Orchard] --> B[Orchard]'));
  await expect.element(page.getByText('Orchard', { exact: true }).first()).toBeVisible();
  const canvas = editor.view.dom.querySelector('.ok-mermaid-svg');
  assert(canvas);
  const input = document.createElement('div');
  input.className = 'mw-inplace-editor';
  input.style.color = 'transparent';
  input.textContent = 'Orchard';
  canvas.append(input);
  await userEvent.keyboard(FIND);
  await query.fill('Orchard');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  const first = activeDiagramText();
  await userEvent.keyboard('{Enter}');
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  expect(activeDiagramText()).not.toBe(first);
  const block = editor.state.doc.firstChild;
  assert(block);
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(0, undefined, {
      ...block.attrs,
      props: { chart: 'flowchart LR\nA[Orchard] -->|Road| B[Orchard]' },
    }),
  );
  await expect.element(page.getByText('Road', { exact: true })).toBeVisible();
  await expect.element(bar).toHaveAttribute('data-find-current', '2');
  await expect.element(bar).toHaveAttribute('data-find-total', '2');
});

test('Find follows Mermaid redraws, including generated SVG text and formatted labels', async () => {
  const { editor, bar, query } = await openPage(fence('pie\n "Pears" : 1\n "Apples" : 3'));
  await userEvent.keyboard(FIND);
  await query.fill('75%');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  expect(activeDiagramText()?.parentElement?.closest('svg text')).toBeTruthy();
  const next = fence('flowchart LR\nA["`**Bright** horizon`"] --> B[Dark]');
  editor.commands.setContent(markdownManager.parse(next) as object);
  await expect.element(bar).toMatchTextContent(/No results/);
  await query.fill('bright horizon');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  expect(activeDiagramText()?.textContent).toContain('Bright');
  await bar.getByRole('button', { name: 'Match case' }).click();
  await expect.element(bar).toMatchTextContent(/No results/);
});

function isShown(element: Element | null): boolean {
  return element?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) === true;
}

const FIND_KEYS = isMacOS() ? { metaKey: true, key: 'f' } : { ctrlKey: true, key: 'f' };

test.each([
  ['Find', FIND_KEYS],
  [
    'Replace',
    isMacOS()
      ? { metaKey: true, altKey: true, key: 'ƒ', code: 'KeyF' }
      : { ctrlKey: true, key: 'h' },
  ],
] as const)('%s takes typing as soon as the shortcut returns', async (_, shortcut) => {
  const { editor, query, paragraph, markdown } = await openPage('Spring planting.');
  const before = markdown();
  await userEvent.tripleClick(paragraph('Spring planting.'));
  editor.view.dom.dispatchEvent(
    new KeyboardEvent('keydown', { ...shortcut, bubbles: true, cancelable: true }),
  );
  const input = query.element();
  expect(input).toHaveFocus();
  expect(input).toHaveValue('Spring planting.');
  await userEvent.keyboard('mint');
  await expect.element(query).toHaveValue('mint');
  expect(markdown()).toBe(before);
});

test('Find opened again right after Escape keeps the keyboard, and the page has it in between', async () => {
  const { editor, query, paragraph } = await openPage('Spring planting.');
  await userEvent.click(paragraph('Spring planting.'));
  await userEvent.keyboard(FIND);
  await expect.element(query).toHaveFocus();

  fireEvent.keyDown(query.element(), { key: 'Escape' });
  expect(query.query()).toBeNull();
  const pageHadKeyboard = editor.view.hasFocus();
  fireEvent.keyDown(editor.view.dom, FIND_KEYS);
  await new Promise((resolve) => requestAnimationFrame(resolve));

  expect(query.element()).toHaveFocus();
  expect(pageHadKeyboard).toBe(true);
});

test('a match Find steps to stays in view while a jump to a heading in another tab is still settling', async () => {
  onTestFinished(__resetScrollRestoreCoordination);
  const { editor, bar, query, scroller } = await openPage(
    '<Tabs>\n<Tab label="Herbs">\n\n## Basil\n\n</Tab>\n\n<Tab label="Roots">\n\nneedle\n\n</Tab>\n</Tabs>\n',
  );
  const heading = page.getByRole('heading', { name: 'Basil' }).element();
  const pane = scroller.element();
  assert(heading instanceof HTMLElement && pane instanceof HTMLElement);
  await userEvent.keyboard(FIND);
  await query.fill('needle');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);

  startHeadingLanding(DOC_NAME, heading, pane, editor.view.dom, 'outline');
  fireEvent.keyDown(query.element(), { key: 'Enter' });
  heading.dispatchEvent(new Event('load'));

  expect(isShown(heading)).toBe(false);
  await expect
    .element(page.getByRole('tab', { name: 'Roots' }))
    .toHaveAttribute('aria-selected', 'true');
});

test('the Find and Replace shortcuts bring typing back to an open Find, from the page and from its own fields', async () => {
  const { editor, bar, query, replacement, paragraph, markdown } = await openPage(
    'needle one needle two.\n\nKeep this.',
  );
  const before = markdown();
  await userEvent.click(paragraph('Keep this.'));
  await userEvent.keyboard(FIND);
  await expect.element(query).toHaveFocus();
  await query.fill('needle');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);

  for (const [from, shortcut, typed] of [
    [query, FIND, 'a'],
    [paragraph('Keep this.'), FIND, 'b'],
    [paragraph('Keep this.'), REPLACE, 'c'],
    [replacement, FIND, 'd'],
  ] as const) {
    await userEvent.click(from);
    await userEvent.keyboard(shortcut);
    await userEvent.keyboard(typed);
    await expect.element(query).toHaveValue(typed);
  }
  await expect.element(replacement).toHaveValue('');
  await userEvent.tripleClick(paragraph('Keep this.'));
  await userEvent.keyboard(REPLACE);
  await userEvent.keyboard('e');
  await expect.element(query).toHaveValue('e');
  expect(markdown()).toBe(before);

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
});

test('Match case and Whole word narrow what Find counts', async () => {
  const { bar, query } = await openPage('Needle, needle, needles.');
  await userEvent.click(page.getByText('Needle, needle, needles.'));
  await userEvent.keyboard(FIND);
  await query.fill('needle');
  await expect.element(bar).toMatchTextContent(/1 \/ 3/);

  await bar.getByRole('button', { name: 'Match case' }).click();
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await bar.getByRole('button', { name: 'Whole word' }).click();
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
});

test('in a contrast theme the match Find stands on is filled and the others have a frame', async () => {
  const { editor, scroller, bar, query } = await openPage(
    [
      'One mint, two mints, three mints. See #mint and #mints.',
      fence('flowchart LR\nA[Mint] --> B[Tea]'),
    ].join('\n\n'),
  );
  const label = scroller.getByText('Mint', { exact: true });
  await expect.element(label).toBeVisible();
  await userEvent.keyboard(FIND);
  await userEvent.fill(query, 'mint');
  await expect.poll(() => document.querySelectorAll('.ok-find-match')).toHaveLength(3);

  await emulateForcedColors('light');

  const [current, ...others] = document.querySelectorAll('.ok-find-match');
  assert(current);
  expect(current).toHaveClass('ok-find-match-active');
  const [filled, plain] = [current, others[0]].map((match) => textMeasurement(match));
  expect(filled.background).not.toEqual(plain.background);
  expect(filled.ratio).toBeGreaterThanOrEqual(4.5);
  for (const match of others) expect(getComputedStyle(match).outlineStyle).toBe('solid');

  const resting = highlightStyle(label.element(), 'ok-find-node-match').backgroundColor;
  expect(isTinted(label.element(), 'ok-find-node-match')).toBe(true);
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  await expect.element(bar).toMatchTextContent(/6 \/ 6/);
  const [active] = markedElements('ok-find-node-match-active');
  expect(active).toBe(label.element());
  expect(isTinted(active, 'ok-find-node-match-active')).toBe(true);
  expect(highlightStyle(active, 'ok-find-node-match-active').backgroundColor).not.toBe(resting);
  const range = new Range();
  range.selectNodeContents(active);
  expect(await markContrast(editor.view.dom, range)).toBeGreaterThanOrEqual(4.5);

  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  const [tag] = markedElements('ok-find-node-match');
  expect(highlightStyle(tag, 'ok-find-node-match').textDecorationLine).toBe('underline');
  const [currentTag] = markedElements('ok-find-node-match-active');
  expect(highlightStyle(currentTag, 'ok-find-node-match-active').color).not.toBe(
    highlightStyle(tag, 'ok-find-node-match').color,
  );
});

test('Find that is open keeps its words, its count and its marks while a search result shows its place on the page', async () => {
  window.location.hash = `#/${DOC_NAME}`;
  onTestFinished(() => {
    window.location.hash = '';
  });
  const beds = 'The path runs between the flower beds.\n\n'.repeat(40);
  const { bar, query, paragraph } = await openPage(
    `Start here.\n\nAn apple by the gate.\n\n${beds}The pear is ripe.\n\n${beds}An apple by the lake.`,
  );
  const lit = () =>
    [...document.querySelectorAll('.ok-find-match')].map(({ textContent }) => textContent);
  await userEvent.click(page.getByText('Start here.'));
  await userEvent.keyboard(FIND);
  await query.fill('apple');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);

  revealSearchHit(DOC_NAME, 'pear', 'The pear is ripe.');
  await expect.poll(lit).toEqual(['apple', 'pear', 'apple']);
  await expect.element(paragraph('The pear is ripe.')).toBeInViewport();
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);

  fireEvent.click(bar.getByRole('button', { name: 'Next match' }).element());
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  await expect.element(paragraph('An apple by the lake.')).toBeInViewport();
  expect(lit()).toEqual(['apple', 'pear', 'apple']);

  await userEvent.keyboard('{Shift}');
  await expect.poll(lit).toEqual(['apple', 'apple']);
  await expect.element(query).toHaveValue('apple');
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
});

test('stepping through matches keeps the selection toolbar away, and selecting the same words by hand brings it', async () => {
  const { bar, query, paragraph } = await openPage('needle one.\n\nneedle two.\n\nKeep this.');
  const toolbar = () => document.querySelector('[data-testid="bubble-menu-bar"]');
  await userEvent.click(paragraph('Keep this.'));
  await userEvent.keyboard(FIND);
  await query.fill('needle');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);

  await userEvent.tripleClick(paragraph('Keep this.'));
  await expect.poll(() => isShown(toolbar())).toBe(true);
  await expect.element(query).toHaveValue('needle');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);

  await userEvent.keyboard(NEXT_MATCH);
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  await expect.poll(() => window.getSelection()?.toString()).toBe('needle');
  await expect.poll(() => isShown(toolbar())).toBe(false);

  await userEvent.dblClick(page.getByText('needle').nth(0));
  await expect.poll(() => window.getSelection()?.toString()).toBe('needle');
  await expect.poll(() => isShown(toolbar())).toBe(true);
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);

  await userEvent.keyboard(NEXT_MATCH);
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await expect.poll(() => isShown(toolbar())).toBe(false);
});

test('the arrow of a web link comes once, at its end, although a match splits the link', async () => {
  const { bar, query } = await openPage('[https://nextra.site](https://nextra.site)');
  await userEvent.keyboard(FIND);
  await query.fill('nextra');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);

  const pieces = [...document.querySelectorAll('[data-link] [data-resolution-state="external"]')];
  expect(pieces.map(({ textContent }) => textContent)).toEqual(['https://', 'nextra', '.site']);
  expect(pieces.map((piece) => getComputedStyle(piece, '::after').content.includes('↗'))).toEqual([
    false,
    false,
    true,
  ]);
});

test('the row and column options of a table stay away while Find steps through its cells', async () => {
  const { bar, query } = await openPage('| Project |\n| --- |\n| clean |\n| clean up |\n');
  const options = () =>
    [...document.querySelectorAll('[data-testid="table-cell-handle"]')].filter(isShown).length;
  await userEvent.click(page.getByText('clean up'));
  await expect.poll(options).toBe(2);

  await userEvent.keyboard(FIND);
  await query.fill('clean');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await userEvent.click(page.getByText('up', { exact: false }));
  await userEvent.keyboard(NEXT_MATCH);
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);

  expect(options()).toBe(0);
});

test('Find lights up the name of a person and the title and description a component shows, also after the component draws them anew, offers no replace there, and leaves nothing lit', async () => {
  const { bar, query } = await openPage(
    'Before\n\nAsk <@usr_7km2xp9qa4ls>.\n\n<Accordion title="Needle setup" description="Where each needle goes">\n\nBody.\n\n</Accordion>\n',
  );
  const ranges = (name: string) => [...(CSS.highlights.get(name) ?? [])];
  const lit = (name: string) =>
    ranges(name).map(({ startContainer, startOffset, endOffset }) => ({
      prop: startContainer.parentElement?.dataset.findProp,
      text: startContainer.textContent?.slice(startOffset, endOffset),
    }));
  const title = document.querySelector<HTMLElement>('[data-find-prop="title"]');
  if (title === null) throw new Error('The component shows no title');
  const restingBackground = getComputedStyle(title).backgroundColor;
  await userEvent.click(page.getByText('Before'));
  await userEvent.keyboard(REPLACE);
  await query.fill('needle');
  await expect.element(bar).toMatchTextContent(/1 \/ 3/);
  await expect
    .poll(() => lit('ok-find-node-match-active'))
    .toEqual([{ prop: undefined, text: 'Needle' }]);
  expect(lit('ok-find-node-match')).toEqual([
    { prop: 'title', text: 'Needle' },
    { prop: 'description', text: 'needle' },
  ]);
  expectMarksTinted('ok-find-node-match', 'ok-find-node-match-active');
  for (const name of ['ok-find-node-match', 'ok-find-node-match-active'])
    expect(isTinted(page.getByText('Before').element(), name)).toBe(false);

  await bar.getByRole('button', { name: 'Next match' }).click();
  await expect
    .poll(() => lit('ok-find-node-match-active'))
    .toEqual([{ prop: 'title', text: 'Needle' }]);
  expect(lit('ok-find-node-match')).toEqual([
    { prop: undefined, text: 'Needle' },
    { prop: 'description', text: 'needle' },
  ]);
  expectMarksTinted('ok-find-node-match', 'ok-find-node-match-active');
  expect(getComputedStyle(title).backgroundColor).toBe(restingBackground);
  await expect.element(bar.getByRole('button', { name: 'Replace current match' })).toBeDisabled();
  await expect.element(bar.getByRole('button', { name: 'Replace all matches' })).toBeDisabled();

  title.replaceChildren(document.createTextNode(title.textContent));
  await expect
    .poll(() => lit('ok-find-node-match-active'))
    .toEqual([{ prop: 'title', text: 'Needle' }]);
  const painted = [...ranges('ok-find-node-match'), ...ranges('ok-find-node-match-active')];
  expect(painted.every((range) => range instanceof StaticRange)).toBe(true);

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  expect(CSS.highlights.has('ok-find-node-match')).toBe(false);
  expect(CSS.highlights.has('ok-find-node-match-active')).toBe(false);
});

const WAYS_TO_LEAVE_A_LINK = [
  {
    way: 'opening and closing Find',
    leave: async (opened: Awaited<ReturnType<typeof openPage>>) => {
      await userEvent.keyboard(FIND);
      await opened.query.fill('Meeting');
      await expect.element(opened.bar).toMatchTextContent(/1 \/ 1/);
      await opened.bar.getByRole('button', { name: 'Close find' }).click();
      await expect.element(opened.bar).not.toBeInTheDocument();
      await expect.poll(() => opened.editor.view.hasFocus()).toBe(true);
    },
  },
  {
    way: 'Escape',
    leave: async () => {
      await userEvent.keyboard('{Escape}');
    },
  },
  {
    way: 'a look at another link and Escape',
    leave: async () => {
      await userEvent.hover(page.getByRole('button', { name: 'Wiki link: Project Alpha' }));
      await expect
        .element(page.getByRole('dialog', { name: /Project Alpha$/ }))
        .toBeInTheDocument();
      await userEvent.keyboard('{Escape}');
    },
  },
];

test.each(WAYS_TO_LEAVE_A_LINK)(
  'after a click on a wiki link and $way, typing goes on after the link and then wherever the person clicks',
  async ({ leave }) => {
    const opened = await openPage(
      'Another: [[Project Alpha]]\n\nMeeting notes.\n\nOld link: [[Roadmap 2024]]\n',
    );
    const toolbar = () => document.querySelector('[data-ok-prop-panel]');
    await userEvent.click(page.getByRole('button', { name: 'Wiki link: Roadmap 2024' }));
    await expect.poll(toolbar).not.toBeNull();

    await leave(opened);
    await expect.poll(toolbar).toBeNull();
    await userEvent.keyboard('Z');
    expect(opened.markdown()).toBe(
      'Another: [[Project Alpha]]\n\nMeeting notes.\n\nOld link: [[Roadmap 2024]]Z\n',
    );

    await userEvent.click(opened.paragraph('Meeting notes.'));
    await userEvent.keyboard('Y');
    expect(opened.markdown()).toBe(
      'Another: [[Project Alpha]]\n\nMeeting notes.Y\n\nOld link: [[Roadmap 2024]]Z\n',
    );
  },
);

test('Find steps back up to the title of a component and shows it, and once closed typing goes into its body and the component stays', async () => {
  const filler = Array.from({ length: 40 }, (_, index) => `Filler ${index}`).join('\n\n');
  const { editor, bar, query, paragraph, scroller, markdown } = await openPage(
    `Before.\n\n<Callout type="note" title="Release notes">\n\nBody text.\n\n</Callout>\n\n${filler}\n\nAfter.\n`,
  );
  await userEvent.click(paragraph('After.'));
  await userEvent.keyboard(FIND);
  await query.fill('Release');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  const title = () => document.querySelector('[data-find-prop="title"]');
  await expect.poll(title).toBeInViewport({ ratio: 1 });
  scroller.element().scrollTop = scroller.element().scrollHeight;
  await expect.poll(title).not.toBeInViewport();
  await userEvent.keyboard('{Enter}');
  await expect.poll(title).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);

  await userEvent.keyboard('x');

  expect(markdown()).toContain('<Callout type="note" title="Release notes">');
  expect(markdown()).toContain('xBody text.');
});

test.each([
  ['Meeting notes', 'Z'],
  ['**Meeting** notes', '**Z**'],
])(
  'closing Find on %s leaves the match it stepped to selected, so typing replaces it',
  async (words, typed) => {
    const { editor, bar, query, paragraph, markdown } = await openPage(
      `${words} live here.\n\nLast.`,
    );
    await userEvent.click(paragraph('Last.'));
    await userEvent.keyboard(FIND);
    await query.fill('Meeting notes');
    await expect.element(bar).toMatchTextContent(/1 \/ 1/);
    await userEvent.keyboard('{Enter}');
    await bar.getByRole('button', { name: 'Close find' }).click();
    await expect.poll(() => window.getSelection()?.toString()).toBe('Meeting notes');
    await expect.poll(() => editor.view.hasFocus()).toBe(true);

    await userEvent.keyboard('Z');

    expect(markdown()).toBe(`${typed} live here.\n\nLast.\n`);
  },
);

test('Find shows the first match as one types, however far down it is, and Enter goes on to the next', async () => {
  const words = { 40: 'invoice', 60: 'receipt', 90: 'invoice', 110: 'receipt' } as const;
  const days = Array.from({ length: 120 }, (_, index) =>
    ['Day', index + 1, words[(index + 1) as keyof typeof words]].join(' '),
  );
  const { editor, bar, query, paragraph } = await openPage(
    days.map((day) => `- ${day}`).join('\n'),
  );
  await userEvent.keyboard(FIND);
  await query.fill('invoice');
  await expect.element(paragraph('Day 40 invoice')).toBeInViewport({ ratio: 1 });
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await expect.element(query).toHaveFocus();

  await userEvent.keyboard('{Enter}');
  await expect.element(paragraph('Day 90 invoice')).toBeInViewport({ ratio: 1 });
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  await userEvent.keyboard('{Enter}');
  await expect.element(paragraph('Day 40 invoice')).toBeInViewport({ ratio: 1 });

  fireEvent.change(query.element(), { target: { value: 'receipt' } });
  fireEvent.keyDown(query.element(), { key: 'Enter' });
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await expect.element(paragraph('Day 60 receipt')).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard('{Enter}');
  await expect.element(paragraph('Day 110 receipt')).toBeInViewport({ ratio: 1 });
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);

  paragraph('Day 75').element().scrollIntoView({ block: 'start' });
  await query.fill('invoice');
  await expect.element(paragraph('Day 90 invoice')).toBeInViewport({ ratio: 1 });
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  await query.fill('lunch');
  await expect.element(bar).toMatchTextContent(/No results/);
  await userEvent.keyboard('{Enter}');
  editor.commands.insertContentAt(editor.state.doc.content.size, '<p>lunch</p><p>lunch</p>');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText('lunch', { exact: true }).first()).toBeInViewport();
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
});

test('Find starts at the first match in sight, or at the selected one, and leaves the page where the person was reading, also once Escape closes it', async () => {
  layOutEveryBlock();
  const lines = Array.from({ length: 80 }, (_, index) => `Paragraph ${index} needle`);
  const { editor, bar, query, paragraph, scroller } = await openPage(lines.join('\n\n'));
  await userEvent.click(paragraph('Paragraph 0 needle'));
  const port = scroller.element();
  port.scrollTop = port.scrollHeight / 2;
  const reading = port.scrollTop;
  expect(reading).toBeGreaterThan(400);
  const { top } = port.getBoundingClientRect();
  const first = [...editor.view.dom.querySelectorAll('p')].findIndex(
    (line) => line.getBoundingClientRect().top >= top,
  );
  await userEvent.keyboard(FIND);
  await query.fill('needle');
  await expect.element(bar).toMatchTextContent(new RegExp(`${first + 1} / 80`));
  expect(port.scrollTop).toBe(reading);

  await userEvent.keyboard('{Escape}');

  await expect.element(bar).not.toBeInTheDocument();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  expect(port.scrollTop).toBe(reading);

  const line = paragraph(`Paragraph ${first + 3} needle`).element();
  const from = editor.view.posAtDOM(line, 0) + `Paragraph ${first + 3} `.length;
  editor.commands.setTextSelection({ from, to: from + 'needle'.length });
  await userEvent.keyboard(FIND);
  await expect.element(bar).toMatchTextContent(new RegExp(`${first + 4} / 80`));
  port.scrollTop = 0;
  await userEvent.keyboard('{Enter}');
  await expect.element(bar).toMatchTextContent(new RegExp(`${first + 5} / 80`));
});

test('Replace changes the match in front of the reader, not one further up', async () => {
  layOutEveryBlock();
  const lines = Array.from({ length: 80 }, (_, index) => `Paragraph ${index} needle`);
  const { query, bar, replacement, scroller, markdown } = await openPage(lines.join('\n\n'));
  const port = scroller.element();
  port.scrollTop = port.scrollHeight / 2;
  await userEvent.keyboard(REPLACE);
  await query.fill('needle');
  await expect.element(bar).toMatchTextContent(/\d+ \/ 80/);
  const active = document.querySelector('.ok-find-match-active')?.closest('p')?.textContent ?? '';
  expect(active).not.toBe('Paragraph 0 needle');

  await replacement.fill('pin');
  await userEvent.keyboard('{Enter}');

  await expect.element(bar).toMatchTextContent(/\d+ \/ 79/);
  expect(markdown()).toBe(
    `${lines.join('\n\n')}\n`.replace(active, active.replace('needle', 'pin')),
  );
});

const cells = (count: number, text: string) => ` ${text} |`.repeat(count);
const TABLE_WIDER_THAN_THE_PAGE = [
  `|${cells(14, 'Month')}`,
  `|${cells(14, '---')}`,
  `|${cells(13, '100')} needle |`,
  `| South needle |${cells(13, '100')}`,
].join('\n');
const LONG_ACCORDION = `<Accordion title="Needle index" defaultOpen={true}>

${Array.from({ length: 40 }, (_, index) => `Line ${index}`).join('\n\n')}

> [!tip] Watering
>
> Every second day.

South needle

</Accordion>`;

test.each([
  ['one in a column that is scrolled out of its table', TABLE_WIDER_THAN_THE_PAGE],
  ['a title far above, although another title is in sight', LONG_ACCORDION],
])('Find passes over %s and starts at the match one can see', async (_what, markdown) => {
  layOutEveryBlock();
  const { bar, query, scroller } = await openPage(markdown);
  const seen = page.getByText('South needle').element();
  seen.scrollIntoView({ block: 'center', inline: 'nearest' });
  const port = scroller.element();
  const reading = port.scrollTop;
  await userEvent.keyboard(FIND);
  await query.fill('needle');

  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  expect(seen.querySelector('.ok-find-match-active')).toHaveTextContent('needle');
  await expect.element(page.getByText('needle').last()).toBeInViewport({ ratio: 1 });
  expect(port.scrollTop).toBe(reading);
});

test('Find goes on below in the open tab before it looks into a hidden one', async () => {
  layOutEveryBlock();
  const lines = Array.from({ length: 60 }, (_, index) => `Line ${index}`);
  const { bar, query } = await openPage(`<Tabs>
<Tab label="Outdoors">

North needle

</Tab>
<Tab label="Indoors">

${lines.join('\n\n')}

South needle

</Tab>
</Tabs>`);
  const indoors = page.getByRole('tab', { name: 'Indoors' });
  await indoors.click();
  await expect.element(page.getByText('South needle')).toBeVisible();
  page.getByText('Line 20', { exact: true }).element().scrollIntoView({ block: 'start' });
  await expect.element(page.getByText('South needle')).not.toBeInViewport();
  await userEvent.keyboard(FIND);
  await query.fill('needle');

  await expect.element(page.getByText('South needle')).toBeInViewport({ ratio: 1 });
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  await expect.element(indoors).toHaveAttribute('aria-selected', 'true');
});

test('Escape closes Find while the tooltip of the button just pressed is still leaving', async () => {
  const slowExit = document.head.appendChild(document.createElement('style'));
  slowExit.textContent =
    '[data-slot="tooltip-content"][data-closed]{animation-duration:60s!important}';
  onTestFinished(() => slowExit.remove());
  const { editor, bar, query, replacement, markdown } = await openPage('needle one needle two.');
  await userEvent.click(page.getByText('needle one', { exact: false }));
  await userEvent.keyboard(REPLACE);
  await query.fill('needle');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await replacement.fill('marker');
  const replaceAll = bar.getByRole('button', { name: 'Replace all matches' });
  await userEvent.hover(replaceAll);
  await expect.element(page.getByRole('tooltip')).toBeVisible();

  await replaceAll.click();
  await expect.element(replaceAll).toBeDisabled();
  await expect
    .poll(() => document.querySelector('[data-slot="tooltip-content"][data-closed]'))
    .not.toBeNull();
  await userEvent.keyboard('{Escape}');

  await expect.element(bar).not.toBeInTheDocument();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  expect(markdown()).toBe('marker one marker two.\n');
});

function mountShared(markdown: string) {
  const shared = buildSeededPatternDProvider('find', (doc) => replaceRawBody(doc, markdown));
  onTestFinished(shared.cleanup);
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider: shared.provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
    }),
  );
  const host = document.body.appendChild(document.createElement('div'));
  editor.mount(host);
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.view.focus();
  return { editor, host, ydoc: shared.ydoc };
}

test("someone else's edit leaves the match selected and owned by Find, so no toolbar opens over it", async () => {
  const { editor, host, ydoc } = mountShared('Owner: Alex.\n\nThe launch date.\n');
  editor.commands.setFindQuery('launch');
  editor.commands.selectNextFindMatch();
  expect(window.getSelection()?.toString()).toBe('launch');
  expect(shouldShowBubbleMenu({ editor, view: editor.view })).toBe(false);

  applyRemoteChange(ydoc, (remote) =>
    replaceRawBody(remote, 'Owner: Alex and the design team.\n\nThe launch date.\n'),
  );

  expect(host.textContent).toContain('Alex and the design team.');
  expect(window.getSelection()?.toString()).toBe('launch');
  expect(shouldShowBubbleMenu({ editor, view: editor.view })).toBe(false);
});

test('closing Find leaves the words selected that Undo has just selected again', async () => {
  const { editor } = mountShared('Read [more](https://example.org) now.\n\nThe launch date.\n');
  editor.commands.setTextSelection({ from: 1, to: 10 });
  editor.commands.toggleBold();
  editor.commands.setFindQuery('launch');
  editor.commands.selectNextFindMatch();
  editor.commands.undo();
  expect(window.getSelection()?.toString()).toBe('Read more');

  editor.commands.clearFindMatches();

  expect(window.getSelection()?.toString()).toBe('Read more');
});

test.each([
  [
    'somebody else has written',
    ({ ydoc }: ReturnType<typeof mountShared>) =>
      applyRemoteChange(ydoc, (remote) =>
        replaceRawBody(remote, 'Ship the release.\n\nFirst [[draft]].\n\nApproved.\n'),
      ),
  ],
  [
    'Undo and Redo',
    ({ editor }: ReturnType<typeof mountShared>) => {
      editor.commands.undo();
      editor.commands.redo();
    },
  ],
])('the place Replace all has chosen stays its choice after %s', async (_what, change) => {
  const mounted = mountShared('Ship draft.\n\nFirst [[draft]].\n\nApproved.\n');
  const { editor, host } = mounted;
  editor.commands.selectAll();
  editor.commands.setFindQuery('draft');
  editor.commands.replaceAllFindMatches('release');
  editor.commands.clearFindMatches();
  expect(editor.state.selection.$head.parent.textContent).toBe('Approved.');
  expect(isSelectionPlacedByFind(editor.state)).toBe(true);

  change(mounted);

  expect(host.textContent).toContain('release.');
  expect(editor.state.selection.$head.parent.textContent).toBe('Approved.');
  expect(isSelectionPlacedByFind(editor.state)).toBe(true);
});

test('Find highlights page links and tags but Replace all changes only editable text across formatting', async () => {
  const protectedText =
    'Visit [[Rose bed]] and [[Map|Rose bed layout]]. See #rose bed.\n\nRose  \nbed.\n';
  const { bar, query, replacement, markdown } = await openPage(
    `${protectedText}\n**Rose** bed and Rose **bed**.\n`,
  );
  await userEvent.keyboard(REPLACE);
  await expect.element(query).toHaveFocus();
  await query.fill('rose bed');
  await expect.element(bar).toMatchTextContent(/1 \/ 6/);
  const highlighted = (name: string) =>
    [...(CSS.highlights.get(name) ?? [])].map(({ startContainer, startOffset, endOffset }) =>
      startContainer.textContent?.slice(startOffset, endOffset),
    );
  await expect.poll(() => highlighted('ok-find-node-match-active')).toEqual(['Rose bed']);
  expect(highlighted('ok-find-node-match')).toEqual(['Rose bed', 'rose']);
  const litText = [...document.querySelectorAll('.ok-find-match')].map((lit) => lit.textContent);
  expect(litText).toEqual([' bed', 'Rose', 'bed', 'Rose', ' bed', 'Rose ', 'bed']);

  await replacement.fill('Lawn');
  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  expect(markdown()).toBe(`${protectedText}\n**Lawn** and Lawn.\n`);
  await expect.element(bar).toMatchTextContent(/1 \/ 4/);
  await expect.element(bar.getByRole('button', { name: 'Replace all matches' })).toBeDisabled();
});

test('Replace keeps the new words in their hidden note, link or comment, and leaves a phrase that runs across the edge of one', async () => {
  const { editor, paragraph, bar, query, replacement, markdown } = await openPage(
    [
      'Send the draft now.',
      'Send %%the draft%% now.',
      '%%Send the draft now%%',
      'Send [the draft](https://example.org) now.',
      '[Send the draft now](https://example.org).',
      'Keep the draft now.',
      'Print the draft now.',
    ].join('\n\n'),
  );
  const comment = (line: string, words: string) => {
    const from = editor.view.posAtDOM(paragraph(line).element(), 0) + line.indexOf(words);
    editor
      .chain()
      .setTextSelection({ from, to: from + words.length })
      .setCommentThread('one')
      .run();
  };
  comment('Keep the draft now.', 'the draft');
  comment('Print the draft now.', 'Print the draft now');
  await userEvent.keyboard(REPLACE);
  await query.fill('the draft now');
  await expect.element(bar).toMatchTextContent(/7 \/ 7/);
  await replacement.fill('it today');
  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  expect(markdown().split('\n\n')).toEqual([
    'Send it today.',
    'Send %%the draft%% now.',
    '%%Send it today%%',
    'Send [the draft](https://example.org) now.',
    '[Send it today](https://example.org).',
    'Keep the draft now.',
    'Print it today.\n',
  ]);
  const commented: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.marks.some(({ type }) => type.name === 'commentThread'))
      commented.push(node.text ?? '');
  });
  expect(commented).toEqual(['the draft', 'Print it today']);
});

test('Replace all leads a link that was nothing but the address to the new one, and leaves a longer one where it led', async () => {
  const { editor, bar, query, replacement, markdown } = await openPage(
    [
      '[https://old.example](https://old.example/ "Old site")',
      '[https://old.example/docs](https://target.example "Docs")',
    ].join('\n\n'),
  );
  const longer = 'https://old.example/docs';
  const from = textPosition(editor, longer);
  editor.commands.setTextSelection({ from, to: from + longer.length });
  await userEvent.keyboard(REPLACE);
  await expect.element(query).toHaveValue(longer);
  await query.fill('https://old.example');
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  await replacement.fill('https://new.example');
  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  expect(markdown().split('\n\n')).toEqual([
    'https://new.example',
    '[https://new.example/docs](https://target.example "Docs")\n',
  ]);
});

test.each([
  ['on a page link', 'map', null],
  ['on a phrase with a page link', 'see road', null],
  [
    'after a page link and a search without results',
    'map',
    { words: 'nowhere', count: /No results/ },
  ],
  ['after a page link and a search for a letter', 'map', { words: 'e', count: /1 \/ 4/ }],
])(
  'closing Find %s leaves the caret behind the link, so typing keeps it',
  async (_when, words, next) => {
    const { editor, bar, query, paragraph, markdown } = await openPage(
      'See [[Roadmap]] here.\n\nLast.',
    );
    await userEvent.click(paragraph('Last.'));
    await userEvent.keyboard(FIND);
    await query.fill(words);
    await expect.element(bar).toMatchTextContent(/1 \/ 1/);
    await userEvent.keyboard('{Enter}');
    if (next) {
      await query.fill(next.words);
      await expect.element(bar).toMatchTextContent(next.count);
    }
    await userEvent.keyboard('{Escape}');
    await expect.element(bar).not.toBeInTheDocument();
    await expect.poll(() => editor.view.hasFocus()).toBe(true);

    await userEvent.keyboard('X');

    expect(markdown()).toBe('See [[Roadmap]]X here.\n\nLast.\n');
  },
);

test.each([
  ['a phrase across a web link', 'First [Read](https://example.org) more.'],
  ['a phrase across a hidden note', 'First %%Read%% more.'],
  [
    'a page link in a closed section',
    '<Accordion title="Later">\n\nFirst [[Read more]].\n\n</Accordion>',
  ],
])('typing goes on where one was writing when Replace all leaves %s', async (_what, left) => {
  const { editor, bar, query, replacement, paragraph, markdown } = await openPage(
    `Read more here.\n\n${left}\n\nBring gloves.\n\nGet supplies.`,
  );
  await userEvent.click(paragraph('Get supplies.'));
  await userEvent.keyboard(`{End}${REPLACE}`);
  await query.fill('read more');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await replacement.fill('See');
  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);

  await userEvent.keyboard('X');

  expect(markdown()).toBe(`See here.\n\n${left}\n\nBring gloves.\n\nGet supplies.X\n`);
});

test.each([
  ['looking something up', false],
  ['Replace all', true],
])('a line marked before stays as it is when %s takes it out of sight', async (_what, replaces) => {
  const days = Array.from({ length: 40 }, (_, day) => `Day ${day + 1}.`).join('\n\n');
  const { bar, query, replacement, paragraph, scroller, markdown } = await openPage(
    `Read more here.\n\nFirst [[Read more]].\n\n${days}\n\nGet supplies.`,
  );
  await userEvent.tripleClick(paragraph('Get supplies.'));
  await userEvent.keyboard(REPLACE);
  await query.fill('read more');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  if (replaces) {
    await replacement.fill('See');
    await bar.getByRole('button', { name: 'Replace all matches' }).click();
    await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  }
  await expect.element(paragraph('Get supplies.')).not.toBeInViewport();
  const found = markdown();

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.element(scroller).toHaveFocus();
  await userEvent.keyboard(' X');

  expect(markdown()).toBe(found);
});

const DAYS = Array.from({ length: 40 }, (_, day) => `Day ${day + 1}.`).join('\n\n');

async function copyText(): Promise<string | undefined> {
  const copied = Promise.withResolvers<string | undefined>();
  const noteCopy = ({ clipboardData }: ClipboardEvent) =>
    copied.resolve(clipboardData?.getData('text/plain'));
  document.addEventListener('copy', noteCopy, { once: true });
  await userEvent.copy();
  return copied.promise;
}

async function replaceAll({ bar, replacement }: Awaited<ReturnType<typeof openPage>>, by: string) {
  await replacement.fill(by);
  await bar.getByRole('button', { name: 'Replace all matches' }).click();
}

test.each([
  ['a look at its first line', 'Plan', null],
  ['a look at a line further down', 'Day 20.', null],
  ['Replace all', 'Plan', 'Plot'],
])('a whole page marked before can still be copied after %s', async (_what, word, by) => {
  const opened = await openPage(`Plan approved.\n\n${DAYS}`);
  const { bar, query, paragraph } = opened;
  await userEvent.click(paragraph('Plan approved.'));
  await userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${REPLACE}`);
  await query.fill(word);
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await expect.element(paragraph(word)).toBeInViewport({ ratio: 1 });
  if (by) {
    await replaceAll(opened, by);
    await expect.element(paragraph('Plot approved.')).toBeInTheDocument();
  }
  await expect.element(paragraph('Day 40.')).not.toBeInViewport();
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();

  expect(await copyText()).toBe(`${by ?? 'Plan'} approved.\n\n${DAYS}`);
});

async function openWithMarkedColumn(rows: number, columns: number) {
  const cells = (text: string) => Array.from({ length: columns }, (_, at) => `${text}${at + 1}`);
  const row = (texts: string[]) => `| ${texts.join(' | ')} |`;
  const lines = Array.from({ length: rows }, (_, at) => row(cells(`Row ${at + 1} of `)));
  const table = [row(cells('Column ')), row(cells('').map(() => '---')), ...lines].join('\n');
  const opened = await openPage(table);
  const { editor } = opened;
  const places: number[] = [];
  editor.state.doc.descendants(({ type }, pos) => {
    if (type.name === 'tableCell') places.push(pos);
  });
  editor.view.focus();
  const headCell = places[(rows - 1) * columns + 1];
  editor.commands.setCellSelection({ anchorCell: places[1], headCell });
  return { ...opened, cell: (name: string) => page.getByRole('cell', { name, exact: true }) };
}

test('a column marked before can still be copied after a look at a row in its middle', async () => {
  const { bar, cell, query } = await openWithMarkedColumn(40, 2);
  await userEvent.keyboard(FIND);
  await query.fill('Row 20 of 2');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await expect.element(cell('Row 20 of 2')).toBeInViewport({ ratio: 1 });
  await expect.element(cell('Row 1 of 2')).not.toBeInViewport();
  await expect.element(cell('Row 40 of 2')).not.toBeInViewport();

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();

  const copied = await copyText();
  expect(copied).toContain('Row 1 of 2');
  expect(copied).toContain('Row 40 of 2');
});

test('a marked column keeps its words while the first column stands in front of it', async () => {
  const { bar, cell, markdown, query, scroller } = await openWithMarkedColumn(40, 30);
  const written = markdown();
  await userEvent.keyboard(FIND);
  await query.fill('Row 20 of 1');
  await expect.element(bar).toMatchTextContent(/1 \/ 11/);
  await expect.element(cell('Row 20 of 1')).toBeInViewport();
  const boxOf = (name: string) => cell(name).element().getBoundingClientRect();
  const wrapper = cell('Row 20 of 2').element().closest('.tableWrapper');
  assert(wrapper);
  wrapper.scrollLeft = boxOf('Row 20 of 2').width + 2;
  expect(boxOf('Row 20 of 2').left).toBeGreaterThan(
    scroller.element().getBoundingClientRect().left,
  );
  expect(boxOf('Row 20 of 2').right).toBeLessThanOrEqual(boxOf('Row 20 of 1').right);

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.element(scroller).toHaveFocus();
  await userEvent.keyboard('{Delete}');

  expect(markdown()).toBe(written);
});

test('a line right above the Ask box, marked before, can be typed over once Find is closed', async () => {
  const { bar, markdown, paragraph, query, scroller } = await openPage(
    DAYS.replace('Day 20.', 'Rest at [[Camp]].'),
  );
  const pane = scroller.element();
  assert(pane instanceof HTMLElement && pane.parentElement);
  Object.assign(pane.parentElement.style, {
    display: 'flex',
    flexDirection: 'column',
    height: '400px',
  });
  Object.assign(pane.style, { flexShrink: '1', minHeight: '0' });
  publishAskComposerHeight(60);
  onTestFinished(() => publishAskComposerHeight(null));
  const line = paragraph('Rest').element();
  await userEvent.tripleClick(line);
  const gapBelow = () => pane.getBoundingClientRect().bottom - line.getBoundingClientRect().bottom;
  await expect
    .poll(() => {
      pane.scrollTop += 64 - gapBelow();
      return Math.round(gapBelow());
    })
    .toBe(64);
  await userEvent.keyboard(FIND);
  await query.fill('Day 15.');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  expect(gapBelow()).toBeLessThan(60 - line.getBoundingClientRect().height);

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await userEvent.keyboard('Day off.');

  expect(markdown()).toBe(`${DAYS.replace('Day 20.', 'Day off.')}\n`);
});

test.each([
  ['from its start to the next', '{Home}{Shift>}{ArrowDown}{/Shift}'],
  ['back from the next to its start', '{ArrowDown}{Home}{Shift>}{ArrowUp}{/Shift}'],
])('a line marked %s stays when only the next one is in sight', async (_how, mark) => {
  const { bar, editor, markdown, paragraph, query, scroller } = await openPage(DAYS);
  await userEvent.click(paragraph('Day 19.'));
  await userEvent.keyboard(mark);
  const { from, to } = editor.state.selection;
  expect(editor.state.doc.textBetween(from, to, '|')).toBe('Day 19.|');
  await userEvent.keyboard(FIND);
  await query.fill('Day 30.');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  const pane = scroller.element();
  const next = paragraph('Day 20.').element();
  pane.scrollTop += next.getBoundingClientRect().top - pane.getBoundingClientRect().top - 1;
  await expect.element(next).toBeInViewport({ ratio: 0.9 });
  await expect.element(paragraph('Day 19.')).not.toBeInViewport();

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.element(scroller).toHaveFocus();
  await userEvent.keyboard('{Delete}');

  expect(markdown()).toBe(`${DAYS}\n`);
});

test('words marked in a tab stay when only the line below it, where the marking ends, is in sight', async () => {
  const tabs = '<Tabs>\n\n<Tab label="Morning">\n\nCollect receipts.\n\n</Tab>\n\n</Tabs>';
  const { bar, editor, markdown, paragraph, query, scroller } = await openPage(
    `Plan.\n\n${tabs}\n\nAfter the tabs.\n\n${DAYS}`,
  );
  const written = markdown();
  const below = paragraph('After the tabs.');
  await userEvent.click(below);
  await userEvent.keyboard('{Home}{Shift>}{ArrowUp}{/Shift}');
  const { doc, selection } = editor.state;
  const parts = selection.ranges.map(({ $from, $to }) => doc.textBetween($from.pos, $to.pos));
  expect(parts).toEqual(['Collect receipts.', '']);
  await userEvent.keyboard(FIND);
  await query.fill('Day 20.');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  const pane = scroller.element();
  pane.scrollTop += below.element().getBoundingClientRect().top - pane.getBoundingClientRect().top;
  await expect.element(below).toBeInViewport({ ratio: 0.9 });
  await expect.element(paragraph('Collect receipts.')).not.toBeInViewport();

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.element(scroller).toHaveFocus();
  await userEvent.keyboard('{Delete}');

  expect(markdown()).toBe(written);
});

test.each([
  ['after the first', 'First.', '{End}{Shift>}{ArrowRight}{/Shift}'],
  ['before the second', 'Second.', '{Home}{Shift>}{ArrowLeft}{/Shift}'],
])(
  'Delete joins two lines whose break alone is marked, %s, after a look with Find',
  async (_where, line, mark) => {
    const { bar, editor, markdown, paragraph, query } = await openPage(
      'First.\n\nSecond.\n\nLast.',
    );
    await userEvent.click(paragraph(line));
    await userEvent.keyboard(mark);
    const { from, to } = editor.state.selection;
    expect(editor.state.doc.textBetween(from, to, '|')).toBe('|');
    await userEvent.keyboard(FIND);
    await query.fill('Last.');
    await expect.element(bar).toMatchTextContent(/1 \/ 1/);

    await userEvent.keyboard('{Escape}');
    await expect.element(bar).not.toBeInTheDocument();
    await userEvent.keyboard('{Delete}');

    expect(markdown()).toBe('First.Second.\n\nLast.\n');
  },
);

test('a marked column of which a strip still shows beside the first one can be copied', async () => {
  const { bar, cell, query } = await openWithMarkedColumn(3, 30);
  await userEvent.keyboard(FIND);
  await query.fill('Row 2 of 1');
  await expect.element(bar).toMatchTextContent(/1 \/ 11/);
  const second = cell('Row 2 of 2').element();
  const wrapper = second.closest('.tableWrapper');
  assert(wrapper);
  wrapper.scrollLeft = second.getBoundingClientRect().width * 0.6;
  const { left, right, top } = second.getBoundingClientRect();
  expect(second.contains(document.elementFromPoint((left + right) / 2, top + 5))).toBe(false);

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();

  expect(await copyText()).toContain('Row 3 of 2');
});

test('words marked in a cell stay when a look at a far column takes them out of sight', async () => {
  const { bar, cell, editor, markdown, query, scroller } = await openWithMarkedColumn(3, 30);
  const written = markdown();
  await userEvent.click(cell('Row 2 of 2'));
  await userEvent.keyboard('{End}{Shift>}{Home}{/Shift}');
  const { from, to } = editor.state.selection;
  expect(editor.state.doc.textBetween(from, to)).not.toBe('');
  await userEvent.keyboard(FIND);
  await query.fill('Row 2 of 13');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await expect.element(cell('Row 2 of 13')).toBeInViewport();

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.element(scroller).toHaveFocus();
  await userEvent.keyboard('{Delete}');

  expect(markdown()).toBe(written);
});

test('a cell behind the first column stays as it is when Replace all leaves something', async () => {
  const opened = await openWithMarkedColumn(3, 30);
  const { bar, cell, editor, markdown, query, scroller } = opened;
  const { doc, tr } = editor.state;
  doc.descendants((node, pos) => {
    if (/^Row [12] of 12$/.test(node.text ?? ''))
      tr.insertText('draft', tr.mapping.map(pos), tr.mapping.map(pos + node.nodeSize));
  });
  editor.view.dispatch(tr);
  await userEvent.keyboard(REPLACE);
  await query.fill('draft');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await expect.element(cell('draft').first()).toBeInViewport();
  await replaceAll(opened, 'drafted');
  await expect.element(cell('drafted').first()).toBeInTheDocument();
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  const replaced = markdown();
  const { left, right, top } = cell('Row 3 of 2').element().getBoundingClientRect();
  const inFront = document.elementFromPoint((left + right) / 2, top + 5);
  expect(cell('Row 3 of 2').element().contains(inFront)).toBe(false);

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.element(scroller).toHaveFocus();
  await userEvent.keyboard('{Backspace}');

  expect(markdown()).toBe(replaced);
});

test.each([
  ['goes on reading', null],
  ['goes on reading, also from another field', 'field'],
  ['goes on reading, also once a box elsewhere is ticked', 'box'],
  ['goes on writing where one has clicked meanwhile', 'text'],
])('a second look after Replace all over a marked page %s', async (_what, clicked) => {
  const opened = await openPage(
    `Ship draft.\n\nFirst [[draft]].\n\n[ ] Receipt.\n\n${DAYS}\n\nApproved.`,
  );
  const { bar, markdown, paragraph, query, scroller } = opened;
  await userEvent.click(paragraph('Ship draft.'));
  await userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${REPLACE}`);
  await query.fill('draft');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await replaceAll(opened, 'release');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect.element(scroller).toHaveFocus();

  if (clicked === 'field') {
    const field = document.body.appendChild(document.createElement('input'));
    onTestFinished(() => field.remove());
    field.focus();
  }
  if (clicked === 'box') {
    await userEvent.click(page.getByRole('checkbox', { name: 'Receipt.' }));
    await expect.poll(markdown).toContain('[x] Receipt.');
  }
  if (clicked === 'text') {
    await userEvent.click(paragraph('Ship release.'));
    await userEvent.keyboard('{End}');
  }
  const replaced = markdown();
  await userEvent.keyboard(FIND);
  await query.fill('Day 20.');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await expect.element(paragraph('Day 20.')).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await userEvent.keyboard('{Backspace}X');

  expect(markdown()).toBe(clicked === 'text' ? replaced.replace('release.', 'releaseX') : replaced);
});

test('who has typed where Find had stepped to goes on typing there after another look', async () => {
  const { bar, editor, markdown, paragraph, query } = await openPage(
    `<Callout type="note" title="Release notes">\n\nAsk Ana.\n\n</Callout>\n\n${DAYS}`,
  );
  await userEvent.click(paragraph('Day 1.'));
  await userEvent.keyboard(FIND);
  await query.fill('Release');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await userEvent.keyboard('{Enter}{Escape}');
  await expect.poll(() => editor.state.selection.$head.parent.textContent).toBe('Ask Ana.');
  await userEvent.keyboard('We ');

  await userEvent.keyboard(FIND);
  await query.fill('Day 40.');
  await expect.element(paragraph('Day 40.')).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await userEvent.keyboard('also ');

  expect(markdown()).toContain('We also Ask Ana.');
});

test.each([
  ['the whole page', () => userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}')],
  ['a line', () => userEvent.tripleClick(page.getByText('Approved.'))],
])(
  'the next letter goes to the end of %s marked before when Replace all leaves a title',
  async (_what, mark) => {
    const left = '<Callout type="note" title="draft">\n\nAsk Ana.\n\n</Callout>';
    const opened = await openPage(`Ship draft tomorrow.\n\n${left}\n\nApproved.`);
    const { editor, bar, query, paragraph, markdown } = opened;
    await userEvent.click(paragraph('Approved.'));
    await mark();
    await userEvent.keyboard(REPLACE);
    await query.fill('draft');
    await expect.element(bar).toMatchTextContent(/1 \/ 2/);
    await replaceAll(opened, 'release');
    await expect.element(bar).toMatchTextContent(/1 \/ 1/);
    await userEvent.keyboard('{Escape}');
    await expect.element(bar).not.toBeInTheDocument();
    await expect.poll(() => editor.view.hasFocus()).toBe(true);

    await userEvent.keyboard('X');

    expect(markdown()).toBe(`Ship release tomorrow.\n\n${left}\n\nApproved.X\n`);
  },
);

const PLAN = '<Plan herb="basil" />';

test.for([
  { block: 'below the page', other: 'Above.', text: PLAN },
  {
    block: 'taller than the pane',
    other: 'line 60.',
    text: [PLAN, ...Array.from({ length: 60 }, (_, line) => `line ${line + 1}.`)].join('\n'),
  },
])(
  'a word stepped to in a source block $block stays once another look takes it out of sight',
  async ({ other, text }, { task }) => {
    const { bar, editor, query, scroller } = await openPage(`Above.\n\n${DAYS}`);
    const block = { type: 'rawMdxFallback', content: [{ type: 'text', text }] };
    editor.commands.insertContentAt(editor.state.doc.content.size, block);
    const written = editor.getJSON();
    const lineWith = (words: string) => () =>
      [...scroller.element().querySelectorAll('.cm-line, p')].find((line) =>
        line.textContent.includes(words),
      ) ?? null;
    await expect.poll(lineWith('basil'), { timeout: task.timeout / 2 }).not.toBeNull();
    await userEvent.keyboard(FIND);
    await query.fill('basil');
    await expect.element(bar).toMatchTextContent(/1 \/ 1/);
    await userEvent.keyboard('{Enter}');
    await expect.poll(lineWith('basil')).toBeInViewport({ ratio: 1 });
    await query.fill(other);
    await expect.poll(lineWith(other)).toBeInViewport({ ratio: 1 });
    await expect.poll(lineWith('basil')).not.toBeInViewport();

    await userEvent.keyboard('{Escape}');
    await expect.element(bar).not.toBeInTheDocument();
    await userEvent.keyboard('x');

    expect(editor.getJSON()).toEqual(written);
  },
);

async function openPageWithSource(timeout: number, ...sources: string[]) {
  const opened = await openPage('Plant basil.');
  const { editor, scroller } = opened;
  for (const text of sources) {
    const block = { type: 'rawMdxFallback', content: [{ type: 'text', text }] };
    editor.commands.insertContentAt(editor.state.doc.content.size, block);
  }
  const loaded = () => scroller.element().querySelectorAll('.cm-content').length;
  await expect.poll(loaded, { timeout }).toBe(sources.length);
  const markedWord = () =>
    [...scroller.element().querySelectorAll('.cm-line .ok-find-match-active')].map((mark) => {
      const words = mark.closest('.cm-line')?.textContent ?? '';
      const before = document.createRange();
      before.setStart(mark.closest('.cm-line') ?? mark, 0);
      before.setEndBefore(mark);
      return `${before.toString()}[${mark.textContent}]${words.slice(before.toString().length + (mark.textContent?.length ?? 0))}`;
    });
  const saved = () => editor.state.doc.children.map((block) => block.textContent);
  return { ...opened, markedWord, saved };
}

test.for([
  {
    word: 'of which the top of its line is cut off is typed over',
    line: 'greenhouse',
    cutOff: 4,
    after: 'x',
  },
  {
    word: 'beyond the right edge of a line that does not wrap stays',
    line: `<Title text="${'Recommended reading. '.repeat(12)}greenhouse" />`,
    cutOff: 0,
    after: `<Title text="${'Recommended reading. '.repeat(12)}greenhouse" />`,
  },
])('a word in a source block $word', async ({ line, cutOff, after }, { task }) => {
  const rows = (word: string) =>
    Array.from({ length: 40 }, (_, row) => (row === 20 ? word : `row ${row}`)).join('\n');
  const { bar, query, saved, scroller } = await openPageWithSource(task.timeout / 2, rows(line));
  const pane = scroller.element();
  for (const content of pane.querySelectorAll<HTMLElement>('.cm-lineWrapping'))
    content.classList.toggle('cm-lineWrapping', cutOff > 0);
  await userEvent.keyboard(FIND);
  await query.fill('greenhouse');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await userEvent.keyboard('{Enter}');
  const row = () =>
    [...pane.querySelectorAll('.cm-line')].find((each) => each.textContent === line) ?? null;
  await expect.poll(row).toBeInViewport();
  if (cutOff > 0)
    pane.scrollTop +=
      (row()?.getBoundingClientRect().top ?? 0) - pane.getBoundingClientRect().top + cutOff;

  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await userEvent.keyboard('x');

  expect(saved().at(-1)).toBe(rows(after));
});

test('Enter in Find steps between words inside source without editing them, and Escape leaves the last one selected', async ({
  task,
}) => {
  const source = '<Plan herb="basil basil" />';
  const { bar, markedWord, query, saved } = await openPageWithSource(task.timeout / 2, source);
  await userEvent.keyboard(FIND);
  await query.fill('basil');
  await expect.element(bar).toMatchTextContent(/1 \/ 3/);
  expect(markedWord()).toEqual([]);

  await userEvent.keyboard('{Enter}');
  await expect.poll(markedWord).toEqual(['<Plan herb="[basil] basil" />']);
  await userEvent.keyboard('{Enter}');
  await expect.poll(markedWord).toEqual(['<Plan herb="basil [basil]" />']);
  await expect.element(bar).toMatchTextContent(/3 \/ 3/);
  expect(query.element()).toHaveFocus();
  expect(saved()).toEqual(['Plant basil.', source]);

  await userEvent.keyboard('{Escape}x');
  expect(saved()).toEqual(['Plant basil.', '<Plan herb="basil x" />']);
});

test('Enter in Replace goes on to the next word inside the changed source', async ({ task }) => {
  const { bar, markedWord, query, replacement, saved } = await openPageWithSource(
    task.timeout / 2,
    '<Plan herb="basil basil" />',
  );
  await userEvent.keyboard(REPLACE);
  await query.fill('basil');
  await expect.element(bar).toMatchTextContent(/1 \/ 3/);
  await bar.getByRole('button', { name: 'Next match' }).click();
  await replacement.fill('sage');
  await userEvent.keyboard('{Enter}');
  expect(replacement.element()).toHaveFocus();
  await expect.poll(markedWord).toEqual(['<Plan herb="sage [basil]" />']);
  expect(saved()).toEqual(['Plant basil.', '<Plan herb="sage basil" />']);
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
});

test('the shortcut for the next match takes the keyboard from the page into source and on to the next one', async ({
  task,
}) => {
  const { bar, markedWord, paragraph, query, saved, scroller } = await openPageWithSource(
    task.timeout / 2,
    '<Plan herb="basil" />',
    '<Bed herb="basil" />',
  );
  await userEvent.keyboard(FIND);
  await query.fill('basil');
  await expect.element(bar).toMatchTextContent(/1 \/ 3/);
  await userEvent.click(paragraph('Plant basil.'));
  await userEvent.keyboard(NEXT_MATCH);
  await expect.element(bar).toMatchTextContent(/2 \/ 3/);
  expect(scroller.element().querySelector('.cm-content')).toHaveFocus();
  expect(markedWord()).toEqual(['<Plan herb="[basil]" />']);
  await userEvent.keyboard(NEXT_MATCH);
  await expect.poll(markedWord).toEqual(['<Bed herb="[basil]" />']);
  await userEvent.keyboard('x');
  expect(saved()).toEqual(['Plant basil.', '<Plan herb="basil" />', '<Bed herb="x" />']);
});

test('Find in a tall block shown as source brings each line into view, typed or stepped to', async ({
  task,
}) => {
  const lines = Array.from({ length: 60 }, (_, line) => `line ${line}`);
  lines[2] = 'first needle';
  lines[57] = 'second needle';
  const { bar, editor, query, scroller } = await openPage('Above.');
  const text = lines.join('\n');
  const block = { type: 'rawMdxFallback', content: [{ type: 'text', text }] };
  editor.commands.insertContentAt(editor.state.doc.content.size, block);
  await expect
    .poll(() => scroller.element().querySelector('.cm-line'), { timeout: task.timeout / 2 })
    .not.toBeNull();
  const matchesInView = () => {
    const { top, bottom } = scroller.element().getBoundingClientRect();
    return [...scroller.element().querySelectorAll('.cm-line')].flatMap((line) => {
      const box = line.getBoundingClientRect();
      const isInView = box.top >= top && box.bottom <= bottom;
      return isInView && line.textContent.includes('needle') ? [line.textContent] : [];
    });
  };

  await userEvent.keyboard(FIND);
  await query.fill('second');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await expect.poll(matchesInView).toEqual(['second needle']);
  await query.fill('needle');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await expect.poll(matchesInView).toEqual(['first needle']);
  await userEvent.keyboard(NEXT_MATCH);
  await expect.poll(matchesInView).toEqual(['second needle']);
  await userEvent.keyboard(NEXT_MATCH);
  await expect.poll(matchesInView).toEqual(['first needle']);
  await userEvent.keyboard(NEXT_MATCH);
  await expect.poll(matchesInView).toEqual(['second needle']);

  await userEvent.keyboard('{Escape}x');
  expect(editor.state.doc.lastChild?.textContent).toBe(text.replace('second needle', 'second x'));
});

test.for([
  ['after a click into it', true],
  ['after it was put in', false],
] as const)(
  'closing Find leaves the cursor in the block shown as source it stood in, %s',
  async ([_how, isClicked], { task }) => {
    const { bar, editor, query, scroller } = await openPage('Above.');
    const block = {
      type: 'rawMdxFallback',
      content: [{ type: 'text', text: '<Foo>a</Bar> needle' }],
    };
    editor.commands.insertContentAt(editor.state.doc.content.size, block);
    const lineInBox = () => scroller.element().querySelector('.cm-line');
    await expect.poll(lineInBox, { timeout: task.timeout / 2 }).not.toBeNull();
    if (isClicked) await userEvent.click(lineInBox() as Element);

    await userEvent.keyboard(FIND);
    await query.fill('needle');
    await expect.element(bar).toMatchTextContent(/1 \/ 1/);
    await userEvent.keyboard('{Escape}');
    await expect.element(bar).not.toBeInTheDocument();
    await userEvent.keyboard('s');
    await expect
      .poll(() => editor.state.doc.textBetween(0, editor.state.doc.content.size, '|'))
      .toBe('Above.|<Foo>a</Bar> needles');
  },
);

test('Find reveals a match inside a closed section and a tab without changing the page', async () => {
  const { query, bar, markdown } = await openPage(`<details>
<summary>Growing herbs</summary>

<Tabs>
  <Tab label="Outdoors">
    Choose a sunny spot.
  </Tab>
  <Tab label="Indoors">
    Keep basil near a bright window.

    A bright window helps.
  </Tab>
</Tabs>

</details>

Plant basil in spring.
`);
  const before = markdown();
  await userEvent.keyboard(FIND);
  await expect.element(query).toHaveFocus();
  await query.fill('basil');
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  const section = page.getByText('Growing herbs').element().closest('details');
  expect(section?.open).toBe(false);

  await userEvent.keyboard('{Enter}');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  await expect
    .poll(() => document.querySelector('.tab-panel .ok-find-match-active'))
    .toBeInViewport();
  await expect
    .element(page.getByRole('tab', { name: 'Indoors' }))
    .toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Enter}');
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  expect(section?.open).toBe(true);

  await userEvent.click(page.getByText('Growing herbs'));
  await expect.poll(() => section?.open).toBe(false);
  await query.fill('bright window. Water');
  await expect.element(bar).toMatchTextContent(/No results/);
  await query.fill('bright window');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  expect(section?.open).toBe(false);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => section?.open).toBe(true);
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  expect(markdown()).toBe(before);
});

test('Replace reveals the next match, Replace all leaves matching links folded and Next opens the first', async () => {
  const { bar, query, replacement } = await openPage(`Plant basil.

> [!tip]- Watering
>
> Water basil.

<Accordion title="Harvest">

Pick [[basil]].

</Accordion>

<Accordion title="Winter">

Dry [[basil]].

</Accordion>
`);
  await userEvent.keyboard(REPLACE);
  await expect.element(query).toHaveFocus();
  await query.fill('basil');
  await expect.element(bar).toMatchTextContent(/1 \/ 4/);
  await replacement.fill('sage');
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => document.querySelector('.callout-body .ok-find-match-active'))
    .toBeInViewport();

  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  const harvest = page.getByText('Harvest').element().closest('details');
  expect(harvest?.open).toBe(false);

  await bar.getByRole('button', { name: 'Next match' }).click();
  await expect.poll(() => harvest?.open).toBe(true);
  await expect.poll(() => document.querySelector('.ok-find-atom-match-active')).toBeInViewport();
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
});

test('Find shortcuts use the latest letters when deciding which section to open', async () => {
  const { query, bar } = await openPage(`Cats.

<Accordion title="First">

Cat.

</Accordion>

<Accordion title="Second">

Cats.

</Accordion>
`);
  await userEvent.keyboard(FIND);
  await expect.element(query).toHaveFocus();
  await query.fill('cat');
  await expect.element(bar).toMatchTextContent(/1 \/ 3/);
  const openSections = () =>
    [...document.querySelectorAll('details[open] summary')].map((el) => el.textContent);
  fireEvent.change(query.element(), { target: { value: 'cats' } });
  fireEvent.keyDown(query.element(), { key: 'F3' });
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  expect(openSections()).toEqual([]);

  fireEvent.keyDown(query.element(), { key: 'F3' });
  expect(openSections()).toEqual(['Second']);
});

const HIDDEN_SOURCE = '```html preview\n<p>Harbor</p>\n```';

test.each([
  {
    where: 'before a paragraph',
    markdown: `Before.\n\n${HIDDEN_SOURCE}\n\nAfter.`,
    typed: `Before.\n\n${HIDDEN_SOURCE}\n\nXAfter.\n`,
  },
  {
    where: 'at the end of the page',
    markdown: `Before.\n\n${HIDDEN_SOURCE}`,
    typed: `Before.X\n\n${HIDDEN_SOURCE}\n`,
  },
])(
  'typing after Find leaves the hidden source of a preview $where alone',
  async ({ markdown: text, typed }) => {
    const { bar, query, markdown } = await openPage(text);
    await userEvent.keyboard(FIND);
    await query.fill('Harbor');
    await expect.element(bar).toMatchTextContent(/1 \/ 1/);
    await userEvent.keyboard('{Enter}{Escape}X');
    expect(markdown()).toBe(typed);
  },
);

test.each([
  { where: 'on the page', open: '', close: '' },
  {
    where: 'in a closed tab',
    open: '<Tabs>\n<Tab label="Outdoors">\n\nNorth.\n\n</Tab>\n<Tab label="Indoors">\n\n',
    close: '\n\n</Tab>\n</Tabs>',
  },
  {
    where: 'in a closed section',
    open: '<details>\n<summary>More</summary>\n\n',
    close: '\n\n</details>',
  },
])(
  'typing after opening a search result $where goes in the text after the preview',
  async ({ open, close }) => {
    window.location.hash = `#/${DOC_NAME}`;
    onTestFinished(() => {
      window.location.hash = '';
    });
    const { editor, markdown } = await openPage(
      `Before.\n\n${open}${HIDDEN_SOURCE}\n\nInside.${close}\n\nBelow.`,
    );
    editor.view.focus();
    revealSearchHit(DOC_NAME, 'Harbor', '<p>Harbor</p>');
    await expect
      .poll(() => editor.view.dom.querySelector('.ok-find-match-active')?.textContent)
      .toBe('Harbor');
    await userEvent.keyboard('X');
    expect(markdown()).toContain('<p>Harbor</p>');
    expect(markdown()).toContain('XInside.');
  },
);
