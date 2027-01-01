import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import type { FilePage } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup } from '@testing-library/react';
import { type Editor, getSchema, isMacOS } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import axe from 'axe-core';
import { Suspense } from 'react';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { fillContrast, rgba } from '../../tests/foundation/theme-contrast.test-helper';
import realShotUrl from '../../tests/stress/_fixtures/real-shot.png?url';
import realVideoUrl from '../../tests/stress/_fixtures/real-video.mp4?url';
import { getEditorForDoc } from './active-editor';
import { dispatchClipboardEvent } from './clipboard/clipboard-editor.test-helper';
import { resetPasteFailureThrottle } from './clipboard/paste-failure-toast';
import { joinQuickChangesIntoOneUndoStep, textPosition } from './editor-rig.test-helper';
import { sharedExtensions } from './extensions/shared';
import { layOutEveryBlock } from './lay-out-every-block.test-helper';
import { applyRemoteChange, buildSeededPatternDProvider } from './pattern-d-provider.test-helper';

const shown = vi.hoisted(() => ({ path: '' }));

vi.mock(import('./DocumentContext'), async (importOriginal) => ({
  ...(await importOriginal()),
  useDocumentContext: () =>
    ({
      principal: null,
      activePath: shown.path,
      recycleDocument: () => {},
    }) as unknown as ReturnType<typeof import('./DocumentContext').useDocumentContext>,
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
expectPageListDoublesToConform('usePageList', 'useOptionalPageList');

const { TiptapEditor } = await import('./TiptapEditor');

interface Point {
  readonly x: number;
  readonly y: number;
}

const manager = new MarkdownManager({ extensions: coreExtensions, unknownComponents: 'source' });
const schema = getSchema(sharedExtensions);
const SHOT = new URL(realShotUrl, location.href).href;
const VIDEO = new URL(realVideoUrl, location.href).href;
let editor: Editor;
let ydoc: Y.Doc;

beforeEach(async () => {
  await page.viewport(1200, 800);
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
    '/v1/brains/local/files'
      ? Promise.resolve(
          Response.json({ items: [], nextCursor: null, folderRevision: null } satisfies FilePage),
        )
      : beneath(input, init),
  );
});

afterEach(() => {
  cleanup();
  resetPasteFailureThrottle();
  vi.unstubAllGlobals();
});

async function open(markdown: string) {
  layOutEveryBlock();
  const seeded = buildSeededPatternDProvider('blocks', (doc) =>
    prosemirrorJSONToYXmlFragment(schema, manager.parse(markdown), doc.getXmlFragment('default')),
  );
  onTestFinished(seeded.cleanup);
  shown.path = seeded.documentPath;
  ydoc = seeded.ydoc;
  const portalTarget = document.createElement('div');
  portalTarget.style.display = 'contents';
  await act(async () => {
    renderWithI18n(
      <div
        data-testid="editor-scroll-container"
        style={{ position: 'fixed', inset: 0, overflow: 'auto' }}
      >
        <Suspense>
          <TiptapEditor
            provider={seeded.provider}
            isSourceMode={false}
            portalTarget={portalTarget}
          />
        </Suspense>
        <BaseToaster />
      </div>,
    );
  });
  const opened = getEditorForDoc(seeded.documentPath);
  assert(opened);
  editor = opened;
}

const saved = () => manager.serialize(editor.getJSON());

function rangeOf(text: string): Range {
  const walker = document.createTreeWalker(editor.view.dom, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const start = node.textContent?.indexOf(text) ?? -1;
    if (start < 0 || !node.parentElement?.checkVisibility({ visibilityProperty: true })) continue;
    const range = new Range();
    range.setStart(node, start);
    range.setEnd(node, start + text.length);
    return range;
  }
  throw new Error(`"${text}" does not show in the editor`);
}

const boxOf = (text: string) => rangeOf(text).getBoundingClientRect();

function middle(box: DOMRect): Point {
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function endOf(text: string): Point {
  const box = boxOf(text);
  return { x: box.right - 1, y: box.top + box.height / 2 };
}

function topOf(text: string): Point {
  const box = boxOf(text);
  return { x: box.left + 4, y: box.top - 2 };
}

const ringOf = (name: string) => Number(getComputedStyle(component(name), '::after').opacity);

function hasVisibleOutline(block: Element): boolean {
  const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(block);
  if (outlineStyle === 'none' || Number.parseFloat(outlineWidth) < 1) return false;
  const color = rgba(outlineColor);
  return color[3] === 1 && fillContrast(color, [1, 1, 1]) >= 3;
}

function looksSelected(text: string): boolean {
  const { dom } = editor.view;
  let block = rangeOf(text).startContainer.parentElement;
  while (block && block !== dom && !hasVisibleOutline(block)) block = block.parentElement;
  return block !== dom;
}

function component(name: string): HTMLElement {
  const wrapper = editor.view.dom.querySelector<HTMLElement>(`[data-component-name="${name}"]`);
  assert(wrapper, `no ${name} in the editor`);
  return wrapper;
}

async function select(text: string) {
  const { startContainer, startOffset } = rangeOf(text);
  const from = editor.view.posAtDOM(startContainer, startOffset);
  editor.view.focus();
  editor.commands.setTextSelection({ from, to: from + text.length });
  await vi.waitFor(() => expect(String(getSelection())).toBe(text));
}

function caretAfter(text: string) {
  const { endContainer, endOffset } = rangeOf(text);
  editor.commands.setTextSelection(editor.view.posAtDOM(endContainer, endOffset));
}

async function click(at: Point) {
  await commands.mouse([{ to: at }, 'down', 'up']);
}

async function drag(from: Point, to: Point, beforeTheDrop?: () => Promise<void>) {
  await commands.mouse([
    { to: from },
    'down',
    { to: { x: from.x + 6, y: from.y }, steps: 3 },
    { to, steps: 10 },
  ]);
  try {
    await beforeTheDrop?.();
  } finally {
    await commands.mouse(['up']);
  }
}

async function pointAt(at: Point, steps = 1) {
  await commands.mouse([{ to: at, steps }]);
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
}

async function handleOver(at: Point, name: string | RegExp): Promise<Point> {
  await pointAt(at, 3);
  const handle = page.getByRole('button', { name, exact: true });
  await expect.element(handle).toBeVisible();
  return middle(handle.element().getBoundingClientRect());
}

async function keysReachTheEditor() {
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
}

async function selectWithHandle(at: Point, name: string | RegExp) {
  await click(await handleOver(at, name));
  await keysReachTheEditor();
}

const toolbar = page.getByTestId('bubble-menu-bar');
const TOOLBAR_UPDATE_DELAY_MS = 250;

test('the handle of a paragraph, a component and an image selects that block', async () => {
  await open(
    `First\n\n<Callout type="note">\n\nInside\n\n</Callout>\n\n<img src="${SHOT}" alt="Shot" width="200" height="100" />\n\nLast\n`,
  );
  const status = page.getByRole('status');

  const paragraph = await handleOver(middle(boxOf('First')), 'Select paragraph');
  await commands.mouse([
    { to: paragraph },
    'down',
    { to: { x: paragraph.x + 2, y: paragraph.y + 2 } },
    'up',
  ]);
  await keysReachTheEditor();
  await userEvent.keyboard('{Delete}');
  expect(saved()).toMatch(/^<Callout/);

  await selectWithHandle(middle(boxOf('Inside')), 'Select Callout');
  await expect.element(status).toHaveTextContent('Selected: Callout');
  await userEvent.keyboard('{Delete}');
  expect(saved()).toMatch(/^<img/);

  await selectWithHandle(middle(component('img').getBoundingClientRect()), 'Select Image');
  await expect.element(status).toHaveTextContent('Selected: Image');
  await userEvent.keyboard('{Delete}');
  expect(saved()).toBe('Last\n');
});

test.each([
  [
    'an image',
    `<img src="${SHOT}" alt="Shot" width="200" height="100" />`,
    () => component('img').getBoundingClientRect(),
  ],
  ['a table', '| a | b |\n| - | - |\n| cell | d |', () => boxOf('cell')],
])('the move keys move %s selected by its handle and keep it selected', async (...row) => {
  const [_what, block, box] = row;
  const above = `${block}\n\nFirst\n\nLast\n`;
  const between = `First\n\n${block}\n\nLast\n`;
  await open(between);
  await selectWithHandle(middle(box()), /^Select /);
  const chosen = editor.state.selection.toJSON();

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}{ArrowUp}{/Shift}{/ControlOrMeta}');
  expect(saved()).toBe(above);
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}{ArrowDown}{/Shift}{/ControlOrMeta}');
  expect(saved()).toBe(between);
  expect(editor.state.selection.toJSON()).toEqual(chosen);
  await undo();
  expect(saved()).toBe(above);
});

test('the grip, selection and group use the Spanish names of their blocks', async () => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  await open(
    '<Callout type="note">\n\nDentro\n\n</Callout>\n\n<Tabs>\n<Tab label="Uno">\n\nTexto\n\n</Tab>\n</Tabs>\n\n<Tabs></Tabs>\n',
  );
  await selectWithHandle(middle(boxOf('Dentro')), 'Seleccionar Aviso');
  await expect.element(page.getByRole('status')).toHaveTextContent('Seleccionado: Aviso');
  await expect.element(page.getByRole('group', { name: 'Pestañas con 1 elemento' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: '+ Añadir Pestaña' })).toBeVisible();
});

test('the grip names ordinary blocks in Spanish', async () => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  await open(
    [
      '## Titular',
      'Relato[^1]',
      '> Refrán',
      '```\nconsola\n```',
      '| Celda |\n| --- |\n| Dato |',
      '---',
      '[^1]: Fuente',
    ].join('\n\n'),
  );
  const line = editor.view.dom.querySelector('hr');
  assert(line);
  for (const [at, name] of [
    [boxOf('Titular'), 'Seleccionar encabezado'],
    [boxOf('Relato'), 'Seleccionar párrafo'],
    [boxOf('Refrán'), 'Seleccionar cita'],
    [boxOf('consola'), 'Seleccionar bloque de código'],
    [boxOf('Dato'), 'Seleccionar tabla'],
    [line.getBoundingClientRect(), 'Seleccionar separador'],
    [boxOf('Fuente'), 'Seleccionar bloque'],
  ] as const) {
    await handleOver(middle(at), name);
  }
});

test('each kind of text looks selected when its handle takes it, and is copied without that look', async ({
  task,
}) => {
  await open(
    [
      '## Heading',
      'Paragraph',
      '- Bullet',
      '> Quote',
      '```js\nCode\n```',
      '<!-- Hidden -->',
      'Marked[^1]',
      '[^1]: Footnote',
      '[Address]: https://example.com',
      '<Odd>\n\nSource\n\n</Odd>',
      '***',
    ].join('\n\n'),
  );
  const { dom } = editor.view;
  await expect
    .poll(() => dom.querySelector('.cm-content'), { timeout: task.timeout / 2 })
    .not.toBeNull();
  for (const text of [
    'Heading',
    'Paragraph',
    'Bullet',
    'Quote',
    'Code',
    'Hidden',
    'Footnote',
    'Address',
    'Source',
  ]) {
    expect(looksSelected(text), text).toBe(false);
    await selectWithHandle(middle(boxOf(text)), /^Select /);
    await expect.poll(() => looksSelected(text), { message: text }).toBe(true);
  }
  const divider = dom.querySelector('hr');
  assert(divider);
  expect(hasVisibleOutline(divider)).toBe(false);
  editor.commands.setNodeSelection(editor.view.posAtDOM(divider, 0));
  expect(hasVisibleOutline(divider)).toBe(true);

  await selectWithHandle(middle(boxOf('Paragraph')), 'Select paragraph');
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  const copy = new DOMParser().parseFromString(clipboard.getData('text/html'), 'text/html');
  const { backgroundColor, boxShadow, outline } = copy.querySelector('p')?.style ?? {};
  expect({ backgroundColor, boxShadow, outline }).toEqual({
    backgroundColor: 'transparent',
    boxShadow: '',
    outline: '',
  });
});

test.for([
  { block: 'an unknown component', inFirstLine: 'Odd', markdown: '<Odd>\n\nHI\n\n</Odd>' },
  { block: 'a note', inFirstLine: 'a note', markdown: '{/* a note */}' },
])(
  'the handle of $block shown as source stands beside its first line',
  async ({ inFirstLine, markdown }, { task }) => {
    await open(`Before\n\n${markdown}\n\nAfter\n`);
    const source = page.getByRole('textbox', { name: /source/ });
    await expect.element(source, { timeout: task.timeout / 2 }).toHaveClass('cm-content');
    const line = boxOf(inFirstLine);
    const handle = await handleOver(middle(line), /^Select /);
    expect(handle.y).toBeGreaterThan(line.top);
    expect(handle.y).toBeLessThan(line.bottom);
  },
);

test.for([
  { block: 'a paragraph', markdown: 'Gone' },
  {
    block: 'a component',
    markdown: '<Callout type="note">\n\nGone\n\n</Callout>',
  },
  {
    block: 'a raw block whose box was left with the caret behind a letter',
    markdown: '<Odd>\n\nGone\n\n</Odd>',
    caretInBox: true,
  },
])(
  'Backspace right after a click on the handle removes $block, before the next frame is drawn',
  async ({ markdown, caretInBox }, { task }) => {
    await open(`Before\n\n${markdown}\n\nAfter\n`);
    if (caretInBox) {
      const source = page.getByRole('textbox', { name: /source/ });
      await expect.element(source, { timeout: task.timeout / 2 }).toHaveClass('cm-content');
      await click(endOf('Gone'));
      await expect.element(source).toHaveFocus();
    }
    await click(middle(boxOf('Before')));
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    const handle = await handleOver(middle(boxOf('Gone')), /^Select /);

    const nextFrame: FrameRequestCallback[] = [];
    const frames = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => nextFrame.push(callback));
    onTestFinished(() => frames.mockRestore());
    await click(handle);
    await userEvent.keyboard('{Backspace}');
    expect(saved()).toBe('Before\n\nAfter\n');

    frames.mockRestore();
    for (const callback of nextFrame) callback(performance.now());
    expect(editor.view.hasFocus()).toBe(true);
  },
);

test('Backspace and Delete remove a selected component from anywhere in it, and only text from one that is not selected', async ({
  task,
}) => {
  await open(
    '<Accordion title="Details">\n\nfolded\n\n</Accordion>\n\n<Odd>\n\nHI\n\n</Odd>\n\n<Callout type="note">\n\nInside\n\n</Callout>\n\n<E>\n\nHO\n\n</E>\n',
  );
  const blocks = () =>
    editor.state.doc.children.map(({ type, attrs }) => attrs.componentName ?? type.name);
  await expect
    .poll(() => editor.view.dom.querySelectorAll('.raw-mdx-fallback-cm .cm-content').length, {
      timeout: task.timeout / 2,
    })
    .toBe(2);
  const lastSource = page.getByRole('textbox', { name: /source/ }).last();
  await click(middle(lastSource.getByText('HO').element().getBoundingClientRect()));
  await expect.element(lastSource).toHaveFocus();
  await userEvent.keyboard('{Backspace>10/}{Delete>10/}');
  expect(blocks()).toEqual(['Accordion', 'rawMdxFallback', 'Callout', 'rawMdxFallback']);
  expect(editor.state.doc.lastChild?.textContent).toBe('');
  await click(middle(boxOf('Inside')));
  await expect
    .poll(() => blocks().at(-1), { message: 'an emptied box is an empty line once left' })
    .toBe('paragraph');

  await selectWithHandle(middle(boxOf('Details')), 'Select Accordion');
  component('Accordion').querySelector('summary')?.focus();
  await userEvent.keyboard('{Backspace}');
  expect(blocks()[0]).toBe('rawMdxFallback');

  await selectWithHandle(middle(boxOf('HI')), /^Select /);
  expect(editor.state.selection.toJSON()).toEqual({ type: 'node', anchor: 0 });
  await userEvent.keyboard('{Backspace}');
  expect(blocks()[0]).toBe('Callout');

  caretAfter('Inside');
  await userEvent.keyboard('{Backspace}');
  expect(blocks()[0]).toBe('Callout');
  expect(editor.state.doc.firstChild?.textContent).toBe('Insid');

  await selectWithHandle(middle(boxOf('Insid')), 'Select Callout');
  component('Callout').querySelector<HTMLElement>('[data-jsx-gear]')?.focus();
  await userEvent.keyboard('{Delete}');
  expect(blocks()).not.toContain('Callout');
  await keysReachTheEditor();
});

test('the first key after a click into a component goes in where the caret is', async () => {
  await open('<Callout type="note">\n\nInside the callout\n\n</Callout>\n');
  caretAfter('Inside the callout');
  expect(editor.view.hasFocus()).toBe(false);
  const holdTheFocusSync = () => vi.useFakeTimers({ toFake: ['setTimeout'] });
  document.addEventListener('focus', holdTheFocusSync, { capture: true, once: true });
  onTestFinished(() => {
    document.removeEventListener('focus', holdTheFocusSync, true);
    vi.useRealTimers();
  });
  await click(middle(page.getByText('Inside the callout').element().getBoundingClientRect()));
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await userEvent.keyboard('!');
  expect(saved()).toContain('Inside the callout!');
});

test('a selected component is marked, its parent shows it holds the selection, and a range marks all it covers', async () => {
  await open(
    '<Callout type="note">\n\n<Accordion title="Details" defaultOpen>\n\nfolded\n\n</Accordion>\n\n</Callout>\n',
  );
  const marks = () =>
    ['Callout', 'Accordion'].map((name) => {
      const { selected, hasChildSelected, rangeSelected } = component(name).dataset;
      return [
        selected && 'selected',
        hasChildSelected && 'holds the selection',
        rangeSelected && 'in the range',
        ringOf(name) === 1 && 'visibly',
      ]
        .filter(Boolean)
        .join(' ');
    });

  await click(middle(boxOf('folded')));
  await expect.element(page.getByRole('status')).toMatchTextContent('Selected: Accordion');
  expect(marks()).toEqual(['holds the selection', '']);

  editor.commands.setNodeSelection(editor.view.posAtDOM(component('Accordion'), 0) - 1);
  await expect.poll(marks).toEqual(['holds the selection', 'selected visibly']);

  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  await expect.poll(marks).toEqual(['in the range visibly', 'in the range visibly']);
});

test('the properties of a component take the keys typed in them, and closing them gives the caret or the component back', async () => {
  await open('<Callout type="note" title="Hello">\n\nInside\n\n</Callout>\n\nLast\n');
  const gear = page.getByRole('button', { name: 'Callout properties' });
  const openProperties = async () => {
    await userEvent.hover(page.getByText('Inside'));
    await gear.click();
    await expect.element(panel).toBeVisible();
    await expect.poll(() => panel.element().contains(document.activeElement)).toBe(true);
  };
  const panel = page.getByRole('dialog', { name: 'Callout Properties' });
  const hint = () => {
    const empty = editor.view.dom.querySelector('p.is-empty');
    assert(empty);
    return getComputedStyle(empty, '::before').content;
  };

  editor.view.focus();
  caretAfter('Last');
  await userEvent.keyboard('{Enter}');
  expect(hint()).toContain("Type '/' for commands");
  await openProperties();
  expect(hint()).toBe('none');
  await userEvent.keyboard('{Escape}');
  await expect.element(panel).not.toBeInTheDocument();
  expect(hint()).toContain("Type '/' for commands");
  await keysReachTheEditor();
  await new Promise(requestAnimationFrame);
  await userEvent.keyboard('More');
  expect(saved()).toMatch(/Last\n\nMore\n$/);

  await selectWithHandle(middle(boxOf('Inside')), 'Select Callout');
  await openProperties();
  const title = panel.element().querySelector<HTMLInputElement>('input[type="text"]');
  assert(title);
  title.focus();
  title.setSelectionRange(5, 5);
  await userEvent.keyboard('{Backspace}');
  title.setSelectionRange(0, 0);
  await userEvent.keyboard('{Delete}');
  expect(title.value).toBe('ell');
  caretAfter('More');
  await userEvent.keyboard('{Escape}');
  await expect.element(panel).not.toBeInTheDocument();
  await keysReachTheEditor();
  await new Promise(requestAnimationFrame);
  await userEvent.keyboard('!');
  expect(saved()).toMatch(/<Callout[\s\S]+Last\n\nMore!\n$/);

  await click(middle(boxOf('Inside')));
  await expect.poll(() => component('Callout').dataset.selected).toBeUndefined();
  await openProperties();
  await gear.click();
  await expect.element(panel).not.toBeInTheDocument();
  await expect.poll(() => component('Callout').dataset.selected).toBe('true');
  await userEvent.keyboard('{Backspace}');
  expect(saved()).toBe('Last\n\nMore!\n');
});

test('dropping selected text on a tab name leaves both tabs intact', async () => {
  await open(
    '<Tabs>\n  <Tab label="Morning">\n    Load the van.\n  </Tab>\n\n  <Tab label="Evening">\n    Lock the side door.\n  </Tab>\n</Tabs>\n',
  );
  await page.getByRole('tab', { name: 'Evening' }).click();
  await select('Lock the side door.');
  const before = saved();
  const tab = page.getByRole('tab', { name: 'Morning' }).element();
  const over = vi.fn();
  tab.addEventListener('dragover', over);

  await drag(
    middle(boxOf('Lock the side door.')),
    middle(tab.getBoundingClientRect()),
    async () => {
      await expect.poll(() => editor.view.dragging).toBeTruthy();
      await expect.poll(() => over).toHaveBeenCalled();
    },
  );

  expect(saved()).toBe(before);
});

const NOTE =
  '> [!question] Test question\n> **Who decides:** Orchid.[^1]\n\nafter\n\nEnd\n\n[^1]: A note.\n';

test('text dragged out of a callout moves to where it is dropped, is copied with the copy key held, and is refused with a link only this window can open', async () => {
  const link = 'ok-local-asset://example/staging/orchid.png';
  await open(NOTE.replace('End', `End \`${link}\``));
  await select('Orchid');
  await drag(middle(boxOf('Orchid')), endOf('after'));
  await vi.waitFor(() => expect(saved()).toContain('afterOrchid'));
  expect(saved()).toContain('**Who decides:** .');

  await select('decides');
  const copyKey = isMacOS() ? 'Alt' : 'Control';
  await drag(middle(boxOf('decides')), endOf('Orchid'), () => userEvent.keyboard(`{${copyKey}>}`));
  await userEvent.keyboard(`{/${copyKey}}`);
  await vi.waitFor(() => expect(saved()).toContain('afterOrchid**decides**'));
  expect(saved()).toContain('**Who decides:** .');

  const before = saved();
  await select(link);
  await drag(middle(boxOf(link)), endOf('decides'));
  await expect.element(page.getByText(/link that only works in the window/)).toBeVisible();
  expect(saved()).toBe(before);
});

test.each([
  '<Accordion title="Venue and travel plans">',
  '<Accordion title="Itinerary" description="Venue and travel plans">',
  '<Callout type="note" title="Venue and travel plans" collapsible defaultOpen={false}>',
])('dragging across words in %s edits only those words', async (opening) => {
  const tag = opening.startsWith('<Accordion') ? 'Accordion' : 'Callout';
  const markdown = `${opening}\n\nMeet at the east gate.\n\n</${tag}>\n\nLast\n`;
  await open(markdown);
  await expect.element(page.getByText('Venue and travel plans')).toBeVisible();
  await document.fonts.ready;
  const box = boxOf('and travel');
  const y = middle(box).y;
  await drag({ x: box.left + 1, y }, { x: box.right - 1, y });
  expect(String(getSelection())).toBe('and travel');
  await userEvent.keyboard('{Delete}{Enter}');
  expect(saved()).toBe(markdown.replace(' and travel', ''));
  await expect.element(page.getByText('Meet at the east gate.')).not.toBeVisible();
});

test.each([
  { released: 'left of the title', words: 'Venue and', at: () => ({ x: boxOf('Venue').left - 6 }) },
  { released: 'above the title', words: 'Venue and', at: () => ({ y: boxOf('Venue').top - 6 }) },
  { released: 'below the section', words: 'and travel plans', at: () => middle(boxOf('Last')) },
])(
  'a drag across a folded title, released $released, edits the words up to there',
  async ({ words, at }) => {
    const markdown =
      '<Accordion title="Venue and travel plans">\n\nMeet at the east gate.\n\n</Accordion>\n\nLast\n';
    await open(markdown);
    await expect.element(page.getByText('Venue and travel plans')).toBeVisible();
    await document.fonts.ready;
    const and = boxOf('and');
    const y = middle(and).y;
    const x = words.startsWith('and') ? and.left + 1 : and.right - 1;
    await drag({ x, y }, { x: boxOf('Venue').left + 1, y, ...at() });
    await expect.element(page.getByRole('textbox', { name: 'Title' })).toHaveFocus();
    expect(String(getSelection())).toBe(words);
    await expect.element(page.getByText('Meet at the east gate.')).not.toBeVisible();
    await userEvent.keyboard('{Delete}{Enter}');
    expect(saved()).toBe(markdown.replace(words, '').replace('" ', '"').replace(' "', '"'));
  },
);

describe('a closed section beside what one marks', () => {
  const SECTION = '<Accordion title="Itinerary">\nMeet at the east gate.\n</Accordion>';
  const FOLD = '<details>\n<summary>Itinerary</summary>\n\nMeet at the east gate.\n\n</details>';
  const PICTURE = `<img src="${SHOT}" alt="Shot" width="200" height="100" />`;
  const onTitle = () => middle(boxOf('Itinerary'));
  const aboveTitle = () => ({ x: onTitle().x, y: boxOf('Itinerary').top - 30 });

  test.each([
    { section: SECTION, side: 'below', from: 'Third', left: ['First', SECTION, '!ird'] },
    { section: SECTION, side: 'above', from: 'First', left: ['Fi!', SECTION, 'Second', 'Third'] },
    { section: FOLD, side: 'below', from: 'Third', left: ['First', FOLD, '!ird'] },
    { section: FOLD, side: 'above', from: 'First', left: ['Fi!', FOLD, 'Second', 'Third'] },
  ])(
    'keeps its words when one marks from $side up to the title of $section and types',
    async ({ section, from, left }) => {
      await open(`${['First', section, 'Second', 'Third'].join('\n\n')}\n`);

      await drag(middle(boxOf(from)), onTitle());
      await userEvent.keyboard('!');

      expect(saved()).toBe(`${left.join('\n\n')}\n`);
    },
  );

  const toStart = isMacOS() ? '{Meta>}{ArrowUp}{/Meta}' : '{Control>}{Home}{/Control}';
  const markToStart = isMacOS()
    ? '{Shift>}{Home}{/Shift}'
    : '{Control>}{Shift>}{Home}{/Shift}{/Control}';

  test.each([
    { way: 'the key that marks to the start', mark: () => userEvent.keyboard(markToStart) },
    { way: 'a drag up past it', mark: () => drag(endOf('Second'), aboveTitle()) },
    {
      way: 'Shift and a click below it',
      mark: async () => {
        await userEvent.keyboard(`${toStart}{Shift>}`);
        await click(endOf('Second'));
        await userEvent.keyboard('{/Shift}');
      },
    },
  ])('is marked as a whole by $way when it stands first', async ({ mark }) => {
    await open(`${SECTION}\n\nSecond\n\nThird\n`);
    caretAfter('Second');
    editor.view.focus();

    await mark();
    await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
    expect(saved()).toContain('**Second**');
    await expect.poll(() => ringOf('Accordion')).toBe(1);
    await userEvent.keyboard('!');

    expect(saved()).toBe('!\n\nThird\n');
  });

  const TABLE = '| a | b |\n| - | - |\n| c | d |';

  test.each([
    { what: 'picture', from: 'First', block: PICTURE },
    { what: 'picture', from: 'Last', block: PICTURE },
    { what: 'table', from: 'First', block: TABLE },
    { what: 'table', from: 'Last', block: TABLE },
  ])(
    'leaves a whole $what in what one marks from $from across it to the title',
    async ({ from, block }) => {
      const isFromAbove = from === 'First';
      const blocks = isFromAbove ? [from, block, SECTION, 'Last'] : ['First', SECTION, block, from];
      await open(`${blocks.join('\n\n')}\n`);

      await drag(middle(boxOf(from)), onTitle());
      await userEvent.keyboard('!');

      const left = isFromAbove ? ['Fi!', SECTION, 'Last'] : ['First', SECTION, '!st'];
      expect(saved()).toBe(`${left.join('\n\n')}\n`);
    },
  );

  test.each([
    { block: 'section', first: SECTION },
    { block: 'quote that begins with a picture', first: `> ${PICTURE}\n>\n> Meet here.` },
    { block: 'HTML preview', first: '```html preview\n<p>Meet at the east gate.</p>\n```' },
  ])(
    'a $block stays marked as a whole when someone else writes, and after Undo',
    async ({ first }) => {
      await open(`${first}\n\nSecond\n\nThird\n`);
      joinQuickChangesIntoOneUndoStep(editor);
      caretAfter('Second');
      editor.view.focus();
      await userEvent.keyboard(markToStart);

      someoneElseTypesAfter('Third');
      await expect.poll(saved).toContain('Third 4711');
      await userEvent.keyboard('!');
      expect(saved()).toBe('!\n\nThird 4711\n');

      await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
      expect(saved()).toBe(`${first}\n\nSecond\n\nThird 4711\n`);
      await userEvent.keyboard('?');
      expect(saved()).toBe('?\n\nThird 4711\n');
    },
  );
});

describe('a click between two blocks', () => {
  const PICTURE = `<img src="${SHOT}" alt="Shot" width="200" height="100" />`;
  const SECTION = '<Accordion title="Itinerary">\nMeet at the east gate.\n</Accordion>';
  const PREVIEW = '```html preview h=80px\n<p>Meet at the east gate.</p>\n```';
  const TABLE = '| a | b |\n| - | - |\n| c | d |';
  const callout = (...blocks: string[]) =>
    `<Callout type="note">\n  ${blocks.join('\n\n  ')}\n</Callout>`;
  const boxOfBlock = (index: number): DOMRect => {
    const block = editor.view.dom.children[index];
    return (
      block.querySelector(':scope > .jsx-component-wrapper') ?? block
    ).getBoundingClientRect();
  };

  const clickTimes = async (times: 2 | 3, { x, y }: Point) => {
    vi.setSystemTime(new Date());
    onTestFinished(() => void vi.useRealTimers());
    const { left, top } = editor.view.dom.getBoundingClientRect();
    const click = times === 2 ? userEvent.dblClick : userEvent.tripleClick;
    await click(editor.view.dom, { position: { x: x - left, y: y - top } });
  };

  const pressAndRelease = async (
    x: number,
    y: number,
    { releaseY = y, meanwhile = () => {} } = {},
  ) => {
    await commands.mouse([{ to: { x, y } }, 'down', { to: { x, y: releaseY } }]);
    await new Promise((resolve) => setTimeout(resolve));
    meanwhile();
    await commands.mouse(['up']);
  };

  const clickBetween = async (upperIndex = 0, meanwhile?: () => void) => {
    const [upper, lower] = [boxOfBlock(upperIndex), boxOfBlock(upperIndex + 1)];
    await pressAndRelease(upper.left + 60, (upper.bottom + lower.top) / 2, { meanwhile });
  };

  test.each([
    {
      gap: 'a line and a closed section',
      above: 'First',
      below: SECTION,
      written: ['First!', SECTION],
    },
    { gap: 'a line and a picture', above: 'First', below: PICTURE, written: ['First!', PICTURE] },
    {
      gap: 'a line and an HTML preview',
      above: 'First',
      below: PREVIEW,
      written: ['First!', PREVIEW],
    },
    {
      gap: 'an HTML preview and a line',
      above: PREVIEW,
      below: 'First',
      written: [PREVIEW, '!First'],
    },
    {
      gap: 'two closed sections',
      above: SECTION,
      below: SECTION,
      written: [SECTION, '!', SECTION],
    },
    {
      gap: 'a picture and a closed section',
      above: PICTURE,
      below: SECTION,
      written: [PICTURE, '!', SECTION],
    },
    { gap: 'two HTML previews', above: PREVIEW, below: PREVIEW, written: [PREVIEW, '!', PREVIEW] },
    {
      gap: 'a closed section and a table',
      above: SECTION,
      below: TABLE,
      written: [SECTION, '!', TABLE],
    },
  ])('lets one write right there, between $gap', async ({ above, below, written }) => {
    await open(`${[above, below, 'Last'].join('\n\n')}\n`);

    await clickBetween();
    await userEvent.keyboard('!');

    expect(saved()).toBe(`${[...written, 'Last'].join('\n\n')}\n`);
  });

  test.each([
    { block: 'an HTML preview', source: PREVIEW },
    { block: 'a picture', source: PICTURE },
  ])('lets one write there also when $block beside it is selected', async ({ source }) => {
    await open(`${source}\n\n${PREVIEW}\n\nLast\n`);
    editor.commands.setNodeSelection(0);
    editor.view.focus();

    await clickBetween();
    await userEvent.keyboard('!');

    expect(saved()).toBe(`${source}\n\n!\n\n${PREVIEW}\n\nLast\n`);
  });

  test.each([
    { block: 'closed section', source: SECTION },
    { block: 'picture', source: PICTURE },
  ])(
    'goes by where the button was pressed when it is let go in the $block below',
    async ({ source }) => {
      await open(`${PICTURE}\n\n${source}\n\nLast\n`);
      editor.commands.setNodeSelection(0);
      editor.view.focus();
      const { left, top } = boxOfBlock(1);

      await pressAndRelease(left + 60, top - 1, { releaseY: top + 1 });
      await userEvent.keyboard('!');

      expect(saved()).toBe(`${PICTURE}\n\n!\n\n${source}\n\nLast\n`);
    },
  );

  test.each([
    { place: 'high', yOf: (upper: DOMRect, _lower: DOMRect) => upper.bottom + 3 },
    { place: 'low', yOf: (_upper: DOMRect, lower: DOMRect) => lower.top - 3 },
  ])('lets one write between two pictures in a callout, $place in the gap', async ({ yOf }) => {
    await open(`${callout('Top', PICTURE, PICTURE)}\n`);
    const [upper, lower] = Array.from(
      editor.view.dom.querySelectorAll('[data-component-name="img"]'),
      (picture) => picture.getBoundingClientRect(),
    );

    await click({ x: upper.left + 60, y: yOf(upper, lower) });
    await userEvent.keyboard('!');

    expect(saved()).toBe(`${callout('Top', PICTURE, '!', PICTURE)}\n`);
  });

  test('lets one write there also when the text below has to come into view', async () => {
    const lines = Array.from({ length: 30 }, (_, index) => `Line ${index}`);
    await open(`${[...lines, PICTURE, callout('Inside'), 'Last'].join('\n\n')}\n`);
    const pane = page.getByTestId('editor-scroll-container').element();
    pane.scrollTop = boxOfBlock(31).top - pane.clientHeight + 2;
    const scrolledTo = pane.scrollTop;

    await clickBetween(30);
    expect(pane.scrollTop).toBeGreaterThan(scrolledTo);
    await userEvent.keyboard('!');

    expect(saved()).toContain(`${PICTURE}\n\n!\n\n${callout('Inside')}`);
  });

  test('lets one write there also when somebody else writes above it during the click', async () => {
    await open(`${['First', PICTURE, callout('Inside'), 'Last'].join('\n\n')}\n`);

    await clickBetween(1, () => {
      applyRemoteChange(ydoc, (remote) => {
        const paragraph = new Y.XmlElement('paragraph');
        paragraph.insert(0, [new Y.XmlText('From somebody else')]);
        remote.getXmlFragment('default').insert(0, [paragraph]);
      });
    });
    await userEvent.keyboard('!');

    expect(saved()).toBe(
      `${['From somebody else', 'First', PICTURE, '!', callout('Inside'), 'Last'].join('\n\n')}\n`,
    );
  });

  test('saves a title one was changing first', async () => {
    await open(`First\n\n${SECTION}\n\nLast\n`);
    await document.fonts.ready;
    const title = boxOf('Itinerary');
    const { y } = middle(title);
    await drag({ x: title.left + 1, y }, { x: title.right - 1, y });
    await expect.element(page.getByRole('textbox', { name: 'Title' })).toHaveFocus();
    await userEvent.keyboard('{End}s');

    await clickBetween();
    await userEvent.keyboard('!');

    expect(saved()).toBe(`First!\n\n${SECTION.replace('Itinerary', 'Itinerarys')}\n\nLast\n`);
  });

  describe('beside the lines of a tab', () => {
    const TABS =
      '<Tabs>\n<Tab label="Bus">\nFirst stop\n\nLast stop\n</Tab>\n<Tab label="Boat">\nPier two\n</Tab>\n</Tabs>\n';
    const lineOf = (text: string) => {
      const { parentElement } = rangeOf(text).startContainer;
      assert(parentElement);
      return parentElement.getBoundingClientRect();
    };
    const above = () => ({ x: lineOf('First stop').left + 20, y: lineOf('First stop').top - 3 });
    const below = () => ({ x: lineOf('Last stop').left + 20, y: lineOf('Last stop').bottom + 3 });

    test.each([
      { place: 'above the first', at: above, line: 'First stop', kept: 'Last stop' },
      { place: 'below the last', at: below, line: 'Last stop', kept: 'First stop' },
    ])('three clicks $place take that line alone', async ({ at, line, kept }) => {
      await open(TABS);

      await clickTimes(3, at());
      expect(String(getSelection())).toBe(line);
      await userEvent.keyboard('{Backspace}');

      expect(saved()).not.toContain(line);
      expect(saved()).toContain(kept);
      expect(saved()).toContain('Pier two');
    });

    test.each([
      { place: 'above the first', at: above, written: 'New stop' },
      { place: 'below the last', at: below, written: 'Last New' },
    ])('two clicks $place take the word there', async ({ at, written }) => {
      await open(TABS);

      await clickTimes(2, at());
      await userEvent.keyboard('New');

      expect(saved()).toContain(written);
    });

    test('a drag from above the first marks it from its first letter', async () => {
      await open(TABS);

      await drag(above(), endOf('Last stop'));

      expect(String(getSelection())).toMatch(/^First stop\s+Last sto/);
    });
  });

  test('two clicks just above a picture in a callout select the picture', async () => {
    await open(`${callout('Top', PICTURE)}\n`);
    const { left, top } = component('img').getBoundingClientRect();

    await clickTimes(2, { x: left + 60, y: top - 3 });
    await userEvent.keyboard('{Backspace}');

    expect(saved()).toBe(`${callout('Top')}\n`);
  });

  test('a drag from there marks the text below', async () => {
    await open(`${PICTURE}\n\n${callout('Inside')}\n\nLast\n`);
    const [upper, lower] = [boxOfBlock(0), boxOfBlock(1)];

    await drag({ x: upper.left + 60, y: (upper.bottom + lower.top) / 2 }, endOf('Last'));

    expect(String(getSelection())).toMatch(/Inside\s+Las/);
    await userEvent.keyboard('{Delete}');
    expect(saved()).toContain(PICTURE);
  });
});

test('a section still moves by its header after someone else removes the description being pressed', async () => {
  await open(
    '<Accordion title="Itinerary" description="Venue and travel plans">\n\nMeet at the east gate.\n\n</Accordion>\n\nLast\n',
  );
  await expect.element(page.getByText('Venue and travel plans')).toBeVisible();
  const { x, y } = middle(boxOf('Venue'));
  await commands.mouse([{ to: { x, y } }, 'down', { to: { x: x + 1, y } }]);
  try {
    await expect
      .element(page.getByText('Venue and travel plans'))
      .toHaveStyle({ userSelect: 'text' });
    someoneElse((theirs) => {
      const section: unknown = theirs.get(0);
      assert(section instanceof Y.XmlElement);
      section.setAttribute('props', { title: 'Itinerary' });
      section.setAttribute('sourceDirty', true);
    });
    await expect.element(page.getByText('Venue and travel plans')).not.toBeInTheDocument();
  } finally {
    await commands.mouse(['up']);
  }

  const icon = component('Accordion').querySelector('.accordion-chevron');
  assert(icon);
  await drag(middle(icon.getBoundingClientRect()), endOf('Last'));
  await vi.waitFor(() => expect(saved()).toMatch(/^Last\n\n<Accordion /));
});

test('a folded title whose press the browser cancels goes back to being unselectable', async () => {
  await open('<Accordion title="Itinerary">\n\nMeet at the east gate.\n\n</Accordion>\n');
  const title = page.getByText('Itinerary');
  await expect.element(title).toHaveStyle({ userSelect: 'none' });
  await commands.mouse([{ to: middle(boxOf('Itinerary')) }, 'down']);
  try {
    await expect.element(title).toHaveStyle({ userSelect: 'text' });
    title.element().dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }));
    await expect.element(title).toHaveStyle({ userSelect: 'none' });
  } finally {
    await commands.mouse(['up']);
  }
});

test('a drag that starts beside a line of callout text selects the text, and one that starts on the icon moves the callout', async () => {
  await open(NOTE);
  const line = boxOf('Orchid.');
  const beside = { x: line.right + 80, y: line.top + line.height / 2 };
  const first = boxOf('Who');
  await commands.mouse([
    { to: beside },
    'down',
    { to: { x: beside.x - 40, y: beside.y }, steps: 4 },
    { to: { x: first.left + 2, y: first.top + first.height / 2 }, steps: 8 },
    'up',
  ]);
  expect(String(getSelection())).toMatch(/Who decides: Orchid/);
  expect(saved()).toBe(NOTE);

  caretAfter('End');
  const icon = component('GFMCallout').querySelector('.callout-icon');
  assert(icon);
  await drag(middle(icon.getBoundingClientRect()), endOf('after'));
  await vi.waitFor(() => expect(saved()).toMatch(/^after\n\n> \[!question\]/));
  await expect.poll(() => ringOf('GFMCallout')).toBe(1);
});

test('a paragraph dragged by its handle lands where it is dropped, and a drag given up with Escape changes nothing', async () => {
  await open('First\n\nSecond\n\nThird\n');
  const third = boxOf('Third');
  const below = { x: third.left + 20, y: third.bottom + 12 };
  const giveUp = () => userEvent.keyboard('{Escape}');
  const first = middle(boxOf('First'));
  await drag(await handleOver(first, 'Select paragraph'), first, giveUp);
  expect(saved()).toBe('First\n\nSecond\n\nThird\n');

  await drag(await handleOver(first, 'Select paragraph'), below);
  await vi.waitFor(() => expect(saved()).toBe('Second\n\nThird\n\nFirst\n'));
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(saved()).toBe('First\n\nSecond\n\nThird\n');
  await expect.poll(() => looksSelected('First')).toBe(true);
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  expect(saved()).toBe('Second\n\nThird\n\nFirst\n');

  await select('Second');
  await expect.element(toolbar).toBeVisible();
  await drag(await handleOver(middle(boxOf('Second')), 'Select paragraph'), below, async () => {
    await expect.poll(() => editor.view.dragging).toBeTruthy();
    await expect.element(toolbar).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, TOOLBAR_UPDATE_DELAY_MS));
    await giveUp();
  });
  await expect.element(toolbar).toBeVisible();
  expect(String(getSelection())).toBe('Second');
  expect(saved()).toBe('Second\n\nThird\n\nFirst\n');
});

test('the open accordions of a page stay the open ones when one of them is dragged to the top, back and forth with Undo, to the end and copied', async () => {
  await page.viewport(1200, 1200);
  const titles = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'];
  await open(
    titles.map((title) => `<Accordion title="${title}">\n\nIn\n\n</Accordion>\n`).join('\n'),
  );
  const details = () => [...editor.view.dom.querySelectorAll('details')];
  const opened = (accordion: HTMLDetailsElement) =>
    `${accordion.querySelector('summary')?.textContent}${accordion.open ? ' open' : ''}`;
  const isOpen = (title: string) => (['Three', 'Eight'].includes(title) ? `${title} open` : title);
  for (const at of [2, 7]) details()[at].open = true;
  const dragTo = async (y: (page: DOMRect[]) => number, whileHeld?: () => Promise<void>) => {
    const boxes = details().map((accordion) => accordion.getBoundingClientRect());
    const grip = await handleOver(middle(boxOf('Eight')), 'Select Accordion');
    await drag(grip, { x: boxes[0].left + 40, y: y(boxes) }, whileHeld);
  };

  await dragTo((boxes) => boxes[0].top - 4);
  const atTheTop = ['Eight', ...titles.slice(0, -1)].map(isOpen);
  await vi.waitFor(() => expect(details().map(opened)).toEqual(atTheTop));
  await undo();
  expect(details().map(opened)).toEqual(titles.map(isOpen));
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  expect(details().map(opened)).toEqual(atTheTop);

  await dragTo((boxes) => boxes[7].bottom + 4);
  await vi.waitFor(() => expect(details().map(opened)).toEqual(titles.map(isOpen)));

  const copyKey = isMacOS() ? 'Alt' : 'Control';
  await dragTo(
    (boxes) => boxes[0].top - 4,
    () => userEvent.keyboard(`{${copyKey}>}`),
  );
  await userEvent.keyboard(`{/${copyKey}}`);
  await vi.waitFor(() => expect(details().map(opened)).toEqual(['Eight', ...titles.map(isOpen)]));
});

test('an open accordion stays open when a copy of it comes in above it', async () => {
  await open('<Accordion title="One">\n\nIn\n\n</Accordion>\n');
  const accordions = () => [...editor.view.dom.querySelectorAll('details')];
  accordions()[0].open = true;

  editor.commands.insertContentAt(0, editor.getJSON().content[0]);
  await vi.waitFor(() => expect(accordions().map(({ open }) => open)).toEqual([false, true]));
});

test('an embedded page is not loaded again when the paragraph beside it is moved past it', async () => {
  await open('First\n\nMoving\n\n```html preview\n<p>Harvest board</p>\n```\n');
  const embedded = () => editor.view.dom.querySelector('iframe')?.contentWindow;
  await expect.poll(embedded).toBeTruthy();
  const before = embedded();
  caretAfter('Moving');
  editor.view.focus();

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}{ArrowDown}{/Shift}{/ControlOrMeta}');
  expect(saved()).toMatch(/```\n\nMoving\n$/);
  expect(embedded() === before).toBe(true);

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}{ArrowUp}{/Shift}{/ControlOrMeta}');
  expect(saved()).toMatch(/^First\n\nMoving\n/);
  expect(embedded() === before).toBe(true);
});

const CALLOUT = '<Callout type="note">\n\nInside\n\n</Callout>\n';
const TABLE = '| Task | Owner |\n| --- | --- |\n| Venue | Ana |\n';
const PICTURE = `<img src="${SHOT}" alt="Shot" width="200" height="100" />`;
const CLOSED = '<Accordion title="Inside">\n\nHidden\n\n</Accordion>';
const undo = () => userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');

test('the first key on a selected paragraph can finish a Markdown link', async () => {
  await open('First\n\n[guide](/docs/start\n');
  caretAfter('guide');
  await selectWithHandle(middle(boxOf('guide')), 'Select paragraph');
  await userEvent.keyboard(')');
  await expect.poll(() => editor.state.doc.lastChild?.textContent).toBe('guide');
  expect(saved()).toBe('First\n\n[guide](/docs/start)\n');
});

test.for([
  { block: 'paragraph', before: 'Inside', after: 'Insidex' },
  { block: 'heading', before: '## Inside', after: '## Insidex' },
  { block: 'quote', before: '> Inside', after: '> Insidex' },
  { block: 'code block', before: '```js\nInside\n```', after: '```js\nInsidex\n```' },
  {
    block: 'callout',
    before: CALLOUT.trim(),
    after: '<Callout type="note">\n  Insidex\n</Callout>',
  },
  {
    block: 'divider',
    before: '---',
    after: '---\n\nx',
    target: () => page.getByRole('separator').element(),
  },
  { block: 'picture', before: PICTURE, after: `${PICTURE}\n\nx`, target: () => component('img') },
  { block: 'closed accordion', before: CLOSED, after: `${CLOSED}\n\nx` },
  {
    block: 'table',
    before: TABLE.trim(),
    after: `${TABLE}\nx`,
    target: () => page.getByRole('cell', { name: 'Venue' }).element(),
  },
])(
  'typing after moving the $block, undoing the move and clicking its handle',
  async ({ before, after, target }) => {
    const original = `First\n\n${before}\n\nLast\n`;
    const moved = `First\n\nLast\n\n${before}\n`;
    await open(original);
    const typeAndUndo = async (markdown: string) => {
      await keysReachTheEditor();
      await userEvent.keyboard('x');
      expect(saved()).toBe(markdown.replace(before, after));
      await undo();
      expect(saved()).toBe(markdown);
    };
    const take = () =>
      target
        ? handleOver(middle(target().getBoundingClientRect()), /^Select /)
        : takeByHandle('Inside');
    const last = boxOf('Last');
    await drag(await take(), { x: last.left + 20, y: last.bottom + 12 });
    await expect.poll(saved).toBe(moved);
    await typeAndUndo(moved);
    await undo();
    expect(saved()).toBe(original);
    await typeAndUndo(original);
    caretAfter('First');
    await click(await take());
    await typeAndUndo(original);
  },
);

test('an emoji inserted without a key press goes after the last visible text of a selected callout', async () => {
  const callout =
    '<Callout>\n\nInside\n\n<Accordion title="More">\n\nHidden\n\n</Accordion>\n\n</Callout>\n';
  await open(callout);
  caretAfter('In');
  await selectWithHandle(middle(boxOf('Inside')), 'Select Callout');
  await cdp().send('Input.insertText', { text: '🍏' });
  await expect.element(page.getByText('Inside🍏', { exact: true })).toBeVisible();
  await undo();
  expect(saved()).toBe(callout);
});

test('typing on a table with short rows, selected by its handle, starts below it', async () => {
  await open('| Task | Owner | Status |\n| --- | --- | --- |\n| Venue | Ana |\n| Food |\n');
  const table = saved();
  const cell = page.getByRole('cell', { name: 'Venue' }).element();
  await selectWithHandle(middle(cell.getBoundingClientRect()), /^Select /);
  await userEvent.keyboard('x');
  expect(saved()).toBe(`${table}\nx\n`);
});

test.each([
  ['Delete', '{Delete}'],
  ['Backspace', '{Backspace}'],
  ['cutting', '{ControlOrMeta>}x{/ControlOrMeta}'],
])('%s takes a table selected by its handle off the page', async (_what, keys) => {
  const before = `First\n\n${TABLE}\nLast\n`;
  await open(before);
  const cell = page.getByRole('cell', { name: 'Venue' }).element();
  await selectWithHandle(middle(cell.getBoundingClientRect()), /^Select /);
  await userEvent.keyboard(keys);
  expect(saved()).toBe('First\n\nLast\n');
  await undo();
  expect(saved()).toBe(before);
});

test('typing replaces highlighted text and part of a table, and keeps a whole table', async () => {
  await open(`First word\n\nLast word\n\n${TABLE}`);
  await selectFrom('word', 'Last');
  await userEvent.keyboard('x');
  expect(saved()).toBe(`First x word\n\n${TABLE}`);
  await commands.mouse([
    { to: middle(boxOf('Task')) },
    'down',
    { to: middle(boxOf('Ana')), steps: 8 },
    'up',
  ]);
  await keysReachTheEditor();
  await userEvent.keyboard('x');
  expect(saved()).toBe(`First x word\n\n${TABLE}\nx\n`);
  for (const { from, to, rows } of [
    { from: 'Task', to: 'Venue', rows: '|  | Owner |\n| --- | --- |\n| x | Ana |' },
    { from: 'Venue', to: 'Ana', rows: '| Task | Owner |\n| --- | --- |\n|  | x |' },
  ]) {
    await undo();
    expect(saved()).toBe(`First x word\n\n${TABLE}`);
    caretAfter('First');
    await commands.mouse([
      { to: middle(boxOf(from)) },
      'down',
      { to: middle(boxOf(to)), steps: 8 },
      'up',
    ]);
    await keysReachTheEditor();
    await userEvent.keyboard('x');
    expect(saved()).toBe(`First x word\n\n${rows}\n`);
  }
});

const markUpTo = (text: string, first = 'Old') => {
  editor.view.focus();
  const [from, to] = [first, text].map((words) => textPosition(editor, words));
  editor.commands.setTextSelection({ from, to });
};
const pasteWords = async (text: string, formatted: Record<string, string> = {}) => {
  const clipboard = new DataTransfer();
  for (const [type, data] of Object.entries({ 'text/plain': text, ...formatted }))
    clipboard.setData(type, data);
  dispatchClipboardEvent(editor, 'paste', clipboard);
};
const pasteCopyOf = async (first: string, last: string) => {
  const marked = editor.state.selection;
  const [from, to] = [first, last].map((words) => textPosition(editor, words));
  const clipboard = new DataTransfer();
  editor.commands.setTextSelection({ from, to: to + last.length });
  dispatchClipboardEvent(editor, 'copy', clipboard);
  editor.commands.setTextSelection(marked);
  dispatchClipboardEvent(editor, 'paste', clipboard);
};
const compose = async (text: string) => {
  const caret = { selectionStart: text.length, selectionEnd: text.length };
  await cdp().send('Input.imeSetComposition', { text, ...caret });
  await cdp().send('Input.insertText', { text });
};
const clearThenType = async (text: string) => {
  await userEvent.keyboard('{Enter}');
  expect(saved()).not.toContain('Old');
  await userEvent.keyboard(text);
};

test.each(
  [
    { marked: 'a line above a callout', source: `Old\n\n${CALLOUT}`, becomes: `New\n\n${CALLOUT}` },
    {
      marked: 'a task above one that is done',
      source: '- [ ] Old\n- [x] Inside\n',
      becomes: '- [ ] New\n- [x] Inside\n',
    },
    {
      marked: 'a heading and a divider above code',
      source: '## Old\n\n---\n\n```js\nInside\n```\n',
      becomes: '## New\n\n```js\nInside\n```\n',
    },
    {
      marked: 'a line and the first of two tasks',
      source: 'Old\n\n- [ ] Gone\n- [x] Inside\n',
      becomes: 'New\n\n- [x] Inside\n',
    },
    {
      marked: 'a task with a task of its own',
      source: '- [ ] Old\n  - [ ] Gone\n- [x] Inside\n',
      becomes: '- [ ] New\n- [x] Inside\n',
    },
    {
      marked: 'the last line of a paragraph above a heading',
      source: 'Keep\\\nOld\n\n## Inside\n',
      becomes: 'Keep\\\nNew\n\n## Inside\n',
    },
    {
      marked: 'the last line of a paragraph wrapped without a break',
      source: 'Keep\nOld\n\n## Inside\n',
      becomes: 'Keep\nNew\n\n## Inside\n',
    },
  ].flatMap((page) => [
    { ...page, how: 'typed', put: (text: string) => userEvent.keyboard(text) },
    { ...page, how: 'typed after Enter', put: clearThenType },
    { ...page, how: 'pasted', put: (text: string) => pasteWords(text) },
    {
      ...page,
      how: 'pasted in bold',
      put: (text: string) => pasteWords(text, { 'text/html': `<b>${text}</b>` }),
      becomes: page.becomes.replace('New', '**New**'),
    },
    { ...page, how: 'composed', put: compose },
  ]),
)(
  '$marked, marked as whole lines: words $how take their place, leave the next block alone and go in one Undo',
  async ({ source, becomes, put }) => {
    await open(source);
    joinQuickChangesIntoOneUndoStep(editor);
    const before = saved();
    markUpTo('Inside');

    await put('New');
    expect(saved()).toBe(becomes);

    await undo();
    expect(saved()).toBe(before);
  },
);

test.each([
  {
    what: 'two paragraphs from a web page',
    paste: () => pasteWords('New\n\nMore', { 'text/html': '<p>New</p><p>More</p>' }),
    task: '- [ ] New\n\n  More\n',
  },
  {
    what: 'two lines of code from VS Code',
    paste: () => pasteWords('red()\nblue()', { 'vscode-editor-data': '{"mode":"js"}' }),
    task: '- [ ] &#x20;\n  ```js\n  red()\n  blue()\n  ```\n',
  },
  {
    what: 'words copied in another window',
    paste: () => pasteWords('New', { 'text/html': '<p data-pm-slice="1 1 []"><b>New</b></p>' }),
    task: '- [ ] **New**\n',
  },
  {
    what: 'words copied in the editor',
    paste: () => pasteCopyOf('Taken', 'words'),
    task: '- [ ] **Taken** words\n',
  },
  {
    what: 'two lines copied in the editor',
    paste: () => pasteCopyOf('Upper', 'lower'),
    task: '- [ ] Upper\\\n  lower\n',
  },
])(
  '$what, pasted over a whole marked task: the next task stays done, and it goes in one Undo',
  async ({ paste, task }) => {
    const rest = '- [x] Inside\n\n**Taken** words\n\nUpper\\\nlower\n';
    await open(`- [ ] Old\n${rest}`);
    joinQuickChangesIntoOneUndoStep(editor);
    markUpTo('Inside');

    await paste();
    expect(saved()).toBe(`${task}${rest}`);

    await undo();
    expect(saved()).toBe(`- [ ] Old\n${rest}`);
  },
);

test('a numbered line pasted over a whole line keeps its number', async () => {
  await open('Old\n\n## Inside\n');
  markUpTo('Inside');
  await pasteWords('1. Introduction');
  expect(saved()).toBe('1\\. Introduction\n\n## Inside\n');
});

test('code pasted over the last line after a break, and the divider below, leaves the heading alone', async () => {
  await open('Keep\\\nOld\n\n---\n\n## Inside\n');
  markUpTo('Inside');
  await pasteWords('New()', { 'text/html': '<pre><code>New()</code></pre>' });
  expect(saved()).toBe('Keep<br />\n\n```\nNew()\n```\n\n## Inside\n');
});

const linesOfCell = () =>
  editor.state.selection.$from.node(-1).children.map(({ textContent }) => textContent);
const openCellWithThreeLines = async () => {
  await open('| Task |\n| --- |\n| Old |\n');
  caretAfter('Old');
  await pasteWords('Gone\n\nInside', { 'text/html': '<p>Gone</p><p>Inside</p>' });
  expect(linesOfCell()).toEqual(['Old', 'Gone', 'Inside']);
};

test('a callout pasted over whole lines of a table cell brings its words and leaves the next line alone', async () => {
  await openCellWithThreeLines();
  markUpTo('Inside');
  await pasteWords(CALLOUT.replace('Inside', 'New'));
  expect(linesOfCell()).toEqual(['New', 'Inside']);
});

test('one value of a spreadsheet pasted over whole lines of a table cell leaves the next line alone', async () => {
  await openCellWithThreeLines();
  markUpTo('Inside');
  await pasteWords('42', { 'text/html': '<table><tr><td>42</td></tr></table>' });
  expect(linesOfCell()).toEqual(['42', 'Inside']);
});

test.each([
  {
    what: 'an address over inline code stays code',
    source: '`Old`\n\n## Inside\n',
    text: 'https://example.com/a',
    becomes: '`https://example.com/a`\n\n## Inside\n',
  },
  {
    what: 'an address over a hidden note stays hidden text',
    source: '%%Old%%\n\n## Inside\n',
    text: 'https://example.com/a',
    becomes: '%%https\\://example.com/a%%\n\n## Inside\n',
  },
  {
    what: 'formatted words over a hidden note stay in it',
    source: '%%Old%%\n\n## Inside\n',
    text: 'New',
    html: '<b>New</b>',
    becomes: '**%%New%%**\n\n## Inside\n',
  },
  {
    what: 'a copied link keeps where it leads',
    source: 'Old\n\n## Inside\n',
    text: 'www.example.com',
    html: '<a href="https://www.example.com/">www.example.com</a>',
    becomes: '[www.example.com](https://www.example.com/)\n\n## Inside\n',
  },
  {
    what: 'a copied link with a full stop behind it keeps where it leads',
    source: 'Old\n\n## Inside\n',
    text: 'www.example.com.',
    html: '<a href="https://www.example.com/">www.example.com</a>.',
    becomes: '[www.example.com](https://www.example.com/).\n\n## Inside\n',
  },
])('pasted over a whole line, $what', async ({ source, text, html, becomes }) => {
  await open(source);
  markUpTo('Inside');
  await pasteWords(text, html ? { 'text/html': html } : {});
  expect(saved()).toBe(becomes);
});

test.each([
  { marked: 'a line', source: 'Old\n\n## Inside\n', upTo: 'the next line' },
  { marked: 'an empty line', source: '&#x20;\n\n## Inside\n', upTo: 'the next line' },
  { marked: 'two lines', source: 'Old\n\nGone\n\n## Inside\n', upTo: 'the next line' },
  { marked: 'everything', source: 'Old\n\n- Gone\n', upTo: 'the end of the page' },
])(
  'a web address pasted over $marked, marked up to $upTo, takes its place as a link',
  async ({ source, upTo }) => {
    await open(source);
    joinQuickChangesIntoOneUndoStep(editor);
    const before = saved();
    editor.view.focus();
    if (upTo === 'the end of the page') editor.commands.selectAll();
    else editor.commands.setTextSelection({ from: 1, to: textPosition(editor, 'Inside') });
    await pasteWords('https://example.com/a');
    await expect.element(page.getByRole('link', { name: 'https://example.com/a' })).toBeVisible();
    const below = source.includes('## Inside') ? '\n## Inside\n' : '';
    expect(saved()).toBe(`https://example.com/a\n${below}`);

    await undo();
    expect(saved()).toBe(before);
  },
);

test('paragraphs pasted over whole items leave the cursor behind them, not in the next item', async () => {
  await open('- Old\n- Gone\n\n  ## Inside\n');
  markUpTo('Inside');
  await pasteWords('New\n\nMore', { 'text/html': '<p>New</p><p>More</p>' });
  await userEvent.keyboard('!');
  expect(saved()).toContain('More!\n');
});

test('a table pasted from an empty last line of an item up to the heading below the list stands between them', async () => {
  await open('- Keep\n  - Gone\n\n## Inside\n');
  editor.view.focus();
  caretAfter('Keep');
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  const { from } = editor.state.selection;
  editor.commands.setTextSelection({ from, to: textPosition(editor, 'Inside') });
  await pasteWords('A\n1', {
    'text/html': '<table><tr><th>A</th></tr><tr><td>1</td></tr></table>',
  });
  const blocks = editor.state.doc.children.map(({ type, textContent }) => [type.name, textContent]);
  expect(blocks).toEqual([
    ['list', 'Keep'],
    ['table', 'A1'],
    ['paragraph', ''],
    ['heading', 'Inside'],
  ]);
});

test.each([
  { how: 'typed', put: (text: string) => userEvent.keyboard(text) },
  { how: 'pasted', put: (text: string) => pasteWords(text) },
])('words $how over a whole line that is a link keep its address', async ({ put }) => {
  await open('[Old](./guide.md)\n\n## Inside\n');
  markUpTo('Inside');
  await put('New');
  expect(saved()).toBe('[New](./guide.md)\n\n## Inside\n');
});

test('words typed over the last lines of a code box leave the block below alone', async () => {
  await open('```js\nKeep\nOld\nmore\n```\n\n## Inside\n');
  markUpTo('Inside');
  await userEvent.keyboard('New');
  expect(saved()).toBe('```js\nKeep\nNew\n```\n\n## Inside\n');
});

test.each([
  { what: 'a paragraph', source: 'Old\n\nGone\n\n## Inside\n', becomes: '\\\nNew\n\n## Inside\n' },
  {
    what: 'a code box',
    source: '```js\nOld\n```\n\nGone\n\n## Inside\n',
    becomes: '```js\n\n```\n\nNew\n\n## Inside\n',
  },
])(
  'Shift+Enter over $what and the lines below it clears them all, and one Undo brings them back',
  async (page) => {
    await open(page.source);
    joinQuickChangesIntoOneUndoStep(editor);
    markUpTo('Inside');
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}New');
    expect(saved()).toBe(page.becomes);

    await undo();
    expect(saved()).toBe(page.source);
  },
);

test('Enter clears marked lines again after Undo, also when the first of them is empty', async () => {
  const before = 'Keep\n\n\n\nOld\n\n## Inside\n';
  await open(before);
  markUpTo('Inside');
  const { from, to } = editor.state.selection;
  const emptyLine = from - 2;
  for (const start of [from, emptyLine]) {
    editor.commands.setTextSelection({ from: start, to });
    await userEvent.keyboard('{Enter}');
    const cleared = saved();
    expect(cleared).toBe(start === from ? 'Keep\n\n\n\n\n## Inside\n' : 'Keep\n\n\n\n## Inside\n');

    await undo();
    expect(saved()).toBe(before);
    await userEvent.keyboard('{Enter}');
    expect(saved()).toBe(cleared);
    await undo();
  }
});

test.each(['New', '{Enter}New'])(
  '%s over a line that begins with an inline tag replaces the tag too',
  async (keys) => {
    await open('- <Badge>Old</Badge> words\n- Inside\n');
    markUpTo('Inside', '<Badge>');
    await userEvent.keyboard(keys);
    expect(saved()).toBe('- New\n- Inside\n');
    expect(editor.view.dom.querySelector('[data-jsx-inline]')).toBeNull();
  },
);

test.each([
  { tag: 'that begins the next line', source: 'Old\\\n<Badge>Inside</Badge>\n\nNext\n' },
  { tag: 'in the middle of a line', source: 'Old\n\nGone <Badge>Inside</Badge>\n\nNext\n' },
])('words typed over everything up to an inline tag $tag stand in front of it', async (page) => {
  await open(page.source);
  markUpTo('<Badge>');
  await userEvent.keyboard('New');
  expect(saved()).toBe('New<Badge>Inside</Badge>\n\nNext\n');
});

test.each([
  { lineBreak: 'a Shift+Enter break', source: 'Keep\\\nOld\n' },
  { lineBreak: 'a line wrapped by hand', source: 'Keep\nOld\n' },
])(
  'the browser never replaces the whole last line after $lineBreak, since Firefox removes the break',
  async ({ source }) => {
    await open(source);
    const from = textPosition(editor, 'Old');
    editor.view.focus();
    editor.commands.setTextSelection({ from, to: from + 'Old'.length });
    const isTakenFromTheBrowser: boolean[] = [];
    editor.view.dom.addEventListener('beforeinput', ({ defaultPrevented }) =>
      isTakenFromTheBrowser.push(defaultPrevented),
    );
    await userEvent.keyboard('x');
    expect(isTakenFromTheBrowser).toEqual([true]);
    expect(saved()).toBe(source.replace('Old', 'x'));
  },
);

test('composition starts and finishes below a selected divider', async () => {
  const before = 'First\n\n---\n\nLast\n';
  await open(before);
  const divider = page.getByRole('separator').element();
  await selectWithHandle(middle(divider.getBoundingClientRect()), /^Select /);
  await cdp().send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
  await expect.poll(saved).toBe('First\n\n---\n\nに\n\nLast\n');
  await cdp().send('Input.insertText', { text: '日本' });
  await expect.poll(saved).toBe('First\n\n---\n\n日本\n\nLast\n');
});

test('typing after moving two paragraphs starts below both of them', async () => {
  await open('First\n\nSecond\n\nLast\n');
  await selectFrom('First', 'Second');
  const last = boxOf('Last');
  await drag(await takeByHandle('First'), { x: last.left + 20, y: last.bottom + 12 });
  const moved = 'Last\n\nFirst\n\nSecond\n';
  await expect.poll(saved).toBe(moved);
  await keysReachTheEditor();
  await userEvent.keyboard('x');
  expect(saved()).toBe(`${moved}\nx\n`);
  await undo();
  expect(saved()).toBe(moved);
});

test('typing on a selected list item edits its own line and keeps its children', async () => {
  const original = '- First\n- Parent\n  - Child\n- Last\n';
  await open(original);
  caretAfter('Child');
  await selectWithHandle(middle(boxOf('Parent')), 'Select list item');
  await userEvent.keyboard('x');
  expect(saved()).toBe(original.replace('Parent', 'Parentx'));
  await undo();
  expect(saved()).toBe(original);
  caretAfter('Parent');
  await drag(await takeByHandle('Parent'), topOf('First'));
  const moved = '- Parent\n  - Child\n- First\n- Last\n';
  await expect.poll(saved).toBe(moved);
  await keysReachTheEditor();
  await userEvent.keyboard('x');
  expect(saved()).toBe(moved.replace('Parent', 'xParent'));
  await undo();
  expect(saved()).toBe(moved);
  await undo();
  expect(saved()).toBe(original);
  await userEvent.keyboard('x');
  expect(saved()).toBe(original.replace('Parent', 'Parentx'));
  await undo();
  expect(saved()).toBe(original);
});

function someoneElse(change: (page: Y.XmlFragment) => void) {
  act(() => applyRemoteChange(ydoc, (remote) => change(remote.getXmlFragment('default'))));
}

function someoneElseTypesAfter(words: string) {
  someoneElse((theirs) => {
    for (const text of theirs.createTreeWalker((node) => node instanceof Y.XmlText)) {
      const at = String(text).indexOf(words);
      if (!(text instanceof Y.XmlText) || at < 0) continue;
      text.insert(at + words.length, ' 4711');
      const around = text.parent?.parent;
      if (around instanceof Y.XmlElement && around.nodeName === 'jsxComponent')
        around.setAttribute('sourceDirty', true);
    }
  });
}

async function takeByHandle(words: string): Promise<Point> {
  return handleOver(middle(boxOf(words)), /^Select /);
}

async function takeByIcon(): Promise<Point> {
  const icon = component('Callout').querySelector('.callout-icon');
  assert(icon);
  return middle(icon.getBoundingClientRect());
}

async function selectFrom(first: string, last: string) {
  const { endContainer, endOffset } = rangeOf(last);
  const { startContainer, startOffset } = rangeOf(first);
  editor.view.focus();
  editor.commands.setTextSelection({
    from: editor.view.posAtDOM(startContainer, startOffset),
    to: editor.view.posAtDOM(endContainer, endOffset),
  });
}

test.each([
  {
    piece: 'a paragraph',
    page: 'First\n\nLast\n',
    take: () => takeByHandle('First'),
    typedAfter: 'First',
    dropped: 'Last\n\nFirst 4711\n',
  },
  {
    piece: 'two selected paragraphs',
    page: 'First\n\nSecond\n\nLast\n',
    take: async () => {
      await selectFrom('First', 'Second');
      return takeByHandle('First');
    },
    typedAfter: 'Second',
    dropped: 'Last\n\nFirst\n\nSecond 4711\n',
  },
  {
    piece: 'a table',
    page: `${TABLE}\nLast\n`,
    take: () => takeByHandle('Venue'),
    typedAfter: 'Venue',
    dropped: `Last\n\n${TABLE.replace('Venue', 'Venue 4711')}`,
  },
  {
    piece: 'a callout inside a quote',
    page: `> Said\n>\n${CALLOUT.trim().replace(/^/gm, '> ')}\n\nLast\n`,
    take: takeByIcon,
    typedAfter: 'Inside',
    dropped: '> Said\n\nLast\n\n<Callout type="note">\n  Inside 4711\n</Callout>\n',
  },
  {
    piece: 'selected text',
    page: 'Say first now\n\nLast\n',
    take: async () => {
      await select('first');
      return middle(boxOf('first'));
    },
    typedAfter: 'fir',
    dropped: 'Say  now\n\nLast\n\nfir 4711st\n',
  },
])(
  'what someone else types into $piece while it is dragged is put down with it',
  async ({ page: markdown, take, typedAfter, dropped }) => {
    await open(markdown);
    const last = boxOf('Last');
    await drag(await take(), { x: last.left + 20, y: last.bottom + 12 }, async () => {
      await expect.poll(() => editor.view.dragging).toBeTruthy();
      someoneElseTypesAfter(typedAfter);
      await vi.waitFor(() => expect(boxOf(`${typedAfter} 4711`).width).toBeGreaterThan(0));
    });
    await vi.waitFor(() => expect(saved()).toBe(dropped));
  },
);

test.each([
  {
    happens: 'types into it, it is put down with that',
    change: async () => someoneElseTypesAfter('Inside'),
    blocks: ['Inside 4711', 'Intro', 'HI', 'Last'],
  },
  {
    happens: 'deletes it and types elsewhere, letting go moves nothing',
    change: async () => {
      someoneElse((theirs) => theirs.delete(1, 1));
      await expect.poll(() => editor.state.selection.toJSON()).toEqual({ type: 'node', anchor: 7 });
      someoneElseTypesAfter('Last');
    },
    blocks: ['Intro', 'HI', 'Last 4711'],
  },
])(
  'when a callout is dragged by its icon and someone else $happens',
  async ({ change, blocks }) => {
    await open(`Intro\n\n${CALLOUT}\n<Odd>\n\nHI\n\n</Odd>\n\nLast\n`);
    const texts = () =>
      editor.state.doc.children.map(
        ({ textContent }) => textContent.match(/HI/)?.[0] ?? textContent,
      );
    editor.commands.focus('end');
    const intro = boxOf('Intro');
    await drag(await takeByIcon(), { x: intro.left + 20, y: intro.top - 6 }, async () => {
      await expect.poll(() => editor.view.dragging).toBeTruthy();
      await change();
      await vi.waitFor(() => expect(rangeOf('4711')).toBeTruthy());
    });
    await expect.poll(() => editor.view.dragging).toBeNull();
    expect(texts()).toEqual(blocks);
  },
);

function someoneElsesPicture(change: (picture: Y.XmlElement) => void) {
  someoneElse((theirs) => {
    const [picture] = theirs.createTreeWalker(
      (node) => node instanceof Y.XmlElement && node.nodeName === 'image',
    );
    assert(picture instanceof Y.XmlElement);
    change(picture);
  });
}

test.each([
  {
    happens: 'types before it and describes it anew, it is put down with that',
    change: () => {
      someoneElseTypesAfter('See');
      someoneElsesPicture((picture) => picture.setAttribute('alt', 'Plan'));
    },
    dropped: `First![Plan](${SHOT})\n\nSee 4711 **now**  here\n`,
  },
  {
    happens: 'deletes it and types elsewhere, letting go moves nothing',
    change: () => {
      someoneElsesPicture((picture) => {
        const line = picture.parent;
        assert(line instanceof Y.XmlElement);
        line.delete(line.toArray().indexOf(picture), 1);
      });
      someoneElseTypesAfter('First');
    },
    dropped: 'First 4711\n\nSee **now**  here\n',
  },
])(
  'when a picture is dragged out of a sentence and someone else $happens',
  async ({ change, dropped }) => {
    await open(`First\n\nSee **now** ![Map](${SHOT}) here\n`);
    const picture = page.getByRole('img', { name: 'Map' });
    await expect.poll(() => picture.element().getBoundingClientRect().height).toBeGreaterThan(40);
    await select('here');
    await drag(middle(picture.element().getBoundingClientRect()), endOf('First'), async () => {
      await expect.poll(() => editor.view.dragging).toBeTruthy();
      change();
      await vi.waitFor(() => expect(rangeOf('4711')).toBeTruthy());
    });
    await expect.poll(() => editor.view.dragging).toBeNull();
    expect(saved()).toBe(dropped);
  },
);

test.each([
  {
    piece: 'selected text is given up and someone else types right after it',
    take: async () => {
      await select('First');
      return middle(boxOf('First'));
    },
    during: () => {},
    after: () => someoneElseTypesAfter('Last'),
  },
  {
    piece: 'a callout that someone else has deleted is given up',
    take: takeByIcon,
    during: () => someoneElse((theirs) => theirs.delete(1, 1)),
    after: () => {},
  },
])('once a drag of $piece, nothing is being dragged', async ({ take, during, after }) => {
  await open(`First\n\n${CALLOUT}\nLast\n`);
  const from = await take();
  const ended = vi.fn(after);
  document.addEventListener(
    'dragstart',
    ({ target }) => target?.addEventListener('dragend', () => setTimeout(ended), { once: true }),
    { once: true },
  );
  await drag(from, endOf('Last'), async () => {
    await expect.poll(() => editor.view.dragging).toBeTruthy();
    during();
    await userEvent.keyboard('{Escape}');
  });
  await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
  await expect.poll(() => editor.view.dragging).toBeNull();
});

test.each([
  { gone: 'the dragged paragraph', take: () => takeByHandle('First'), deleted: 1 },
  {
    gone: 'both dragged paragraphs',
    take: async () => {
      await selectFrom('First', 'Second');
      return takeByHandle('First');
    },
    deleted: 2,
  },
])('when someone else deletes $gone, letting go changes nothing', async ({ take, deleted }) => {
  await open('Intro\n\nFirst\n\nSecond\n\nThird\n\nLast\n');
  const intro = boxOf('Intro');
  await drag(await take(), { x: intro.left + 20, y: intro.top - 6 }, async () => {
    await expect.poll(() => editor.view.dragging).toBeTruthy();
    someoneElse((theirs) => theirs.delete(1, deleted));
  });
  await expect.poll(() => editor.view.dragging).toBeNull();
  expect(saved()).toBe(
    ['Intro', 'First', 'Second', 'Third', 'Last'].toSpliced(1, deleted).join('\n\n').concat('\n'),
  );
});

test('a person who may only read selects text with the mouse', async () => {
  const line = 'A page to read, with words to drag across.';
  await open(`${line}\n`);
  editor.setEditable(false);
  const selected = () => {
    const { from, to } = editor.state.selection;
    return [String(getSelection()), editor.state.doc.textBetween(from, to)];
  };
  await userEvent.dblClick(page.getByText(line), {
    position: { x: middle(boxOf('words')).x - boxOf(line).left, y: 10 },
  });
  await vi.waitFor(() => expect(selected()).toEqual(['words', 'words']));

  const box = boxOf(line);
  const y = box.top + box.height / 2;
  await commands.mouse([
    { to: { x: box.left + 1, y } },
    'down',
    { to: { x: box.right - 1, y }, steps: 8 },
    'up',
  ]);
  await vi.waitFor(() => expect(selected()).toEqual([line, line]));
});

test('a nested list item stays under its handle across the gutter, moves to where the line shows, and is back with one undo', async () => {
  const list = (deep: string) => `- Root\n  1. Middle\n     ${deep}\n  2. Uncle\n- End\n`;
  const before = list('- [ ] Alpha\n     - [x] Beta');
  await open(before);
  const beta = boxOf('Beta');
  await drag(await handleOver(middle(beta), 'Select list item'), middle(beta), () =>
    userEvent.keyboard('{Escape}'),
  );
  expect(saved()).toBe(before);

  const end = boxOf('End');
  await handleOver(middle(end), 'Select list item');
  const [grip, plus] = ['Select list item', 'Add block below'].map((name) =>
    page.getByRole('button', { name }).element(),
  );
  const lastItem = rangeOf('End').startContainer.parentElement?.closest('li');
  assert(grip && plus && lastItem);
  const reached = plus.getBoundingClientRect().left + 2;
  const top = lastItem.getBoundingClientRect().top + 1;
  for (const crossed of [0.2, 0.4, 0.6, 0.8, 1])
    await pointAt({ x: end.left + (reached - end.left) * crossed, y: top });
  expect(getComputedStyle(grip).visibility, 'the handle at the top edge of its line').toBe(
    'visible',
  );

  const handle = await handleOver(middle(beta), 'Select list item');
  const outermost = editor.view.dom.querySelector('ul');
  assert(outermost);
  expect(handle.x).toBeGreaterThan(outermost.getBoundingClientRect().left);
  for (const crossed of [0.2, 0.4, 0.6, 0.8, 1])
    await pointAt({ x: beta.left + (handle.x - beta.left) * crossed, y: handle.y });
  await drag(handle, topOf('Alpha'), () =>
    vi.waitFor(() => {
      const line = document.querySelector('.prosemirror-dropcursor-block');
      assert(line, 'no line shows where the item will land');
      const { top } = line.getBoundingClientRect();
      expect(top).toBeGreaterThan(boxOf('Middle').top);
      expect(top).toBeLessThan(boxOf('Alpha').bottom);
    }),
  );
  await vi.waitFor(() => expect(saved()).toBe(list('- [x] Beta\n     - [ ] Alpha')));
  expect(editor.state.selection.$from.parent.textContent).toBe('Beta');
  const boxes = page.getByRole('checkbox');
  await expect.element(boxes.nth(0)).toBeChecked();
  await expect.element(boxes.nth(1)).not.toBeChecked();
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(saved()).toBe(before);

  const numbered = editor.view.dom.querySelector('ol');
  assert(numbered);
  const besideTheNumber = await handleOver(middle(boxOf('Uncle')), 'Select list item');
  expect(besideTheNumber.x).toBeLessThan(numbered.getBoundingClientRect().left);
});

test('the handle of a list item goes with an edit by someone else and is back for Tab and the + button', async () => {
  await open('- First\n- Target\n  - Child\n- Following\n');
  await handleOver(middle(boxOf('Target')), 'Select list item');
  const handle = page.getByRole('button', { name: 'Select list item' }).element();
  const list = editor.view.dom.querySelector('ul');
  assert(list);
  const beforeTheBullets = list.getBoundingClientRect().left;
  expect(handle.getBoundingClientRect().right).toBeLessThanOrEqual(beforeTheBullets);
  applyRemoteChange(ydoc, (remote) => {
    const words = remote
      .getXmlFragment('default')
      .createTreeWalker((node) => node instanceof Y.XmlText);
    for (const word of words) if (String(word) === 'Target') (word as Y.XmlText).insert(6, '!');
  });
  await expect.element(page.getByText('Target!')).toBeVisible();
  await expect.element(page.getByRole('button', { name: /^Select / })).not.toBeInTheDocument();

  await selectWithHandle(middle(boxOf('Target!')), 'Select list item');
  await userEvent.keyboard('{Tab}');
  expect(saved()).toBe('- First\n  - Target!\n    - Child\n- Following\n');

  await handleOver(middle(boxOf('Target!')), 'Select list item');
  await page.getByRole('button', { name: 'Add block below' }).click();
  expect(saved()).toBe('- First\n  - Target!\n    - Child\n- Following\n\n/\n');

  await dynamicActivate('es');
  onTestFinished(() => dynamicActivate('en'));
  await handleOver(middle(boxOf('Following')), 'Seleccionar elemento de lista');
  await expect.element(page.getByRole('button', { name: 'Añadir bloque debajo' })).toBeVisible();
});

test('a page of components is accessible, with no script address left in it', async () => {
  await open(
    [
      '# Components',
      '<Callout type="warning">\n\nWarning text\n\n</Callout>',
      '<Callout type="tip">\n\nTip text\n\n</Callout>',
      `<img src="${SHOT}" alt="Diagram" />`,
      '<img src="javascript:alert(1)" alt="Script" />',
      '<Accordion title="Details" defaultOpen>\n\n<Callout type="note">\n\nNested\n\n</Callout>\n\n</Accordion>',
      `<video src="${VIDEO}" />`,
      '<audio src="/sample.mp3" />',
      '<UnknownWidget foo="bar">\n\nHI\n\n</UnknownWidget>',
      'Some text with [a link](https://example.com/docs).',
    ].join('\n\n'),
  );
  const unknown = page.getByRole('group', { name: 'Unknown component: UnknownWidget' });
  await expect.element(unknown).toBeVisible();
  await expect.element(unknown.getByRole('group', { name: /source/ })).toBeVisible();
  expect(editor.view.dom.querySelectorAll('[data-component-name="img"]')).toHaveLength(2);
  expect(editor.view.dom.innerHTML).not.toMatch(/(src|href)="\s*javascript:/i);
  const { violations } = await axe.run(editor.view.dom, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
  });
  expect(violations).toEqual([]);
});

test('Enter on an empty group of tabs adds its first tab', async () => {
  await open('<Tabs></Tabs>\n');
  const add = page.getByRole('button', { name: '+ Add Tab' });
  (add.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(saved()).toMatch(/<Tabs>\s*<Tab\b/);
  await expect.element(add).not.toBeInTheDocument();
});

function itemLooksSelected(pos: number): boolean {
  const node = editor.view.nodeDOM(pos);
  assert(node instanceof HTMLElement);
  return [node, ...node.querySelectorAll('*')].some(
    (part) =>
      part.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
      hasVisibleOutline(part),
  );
}

test.for([
  { item: 'a page link', markdown: '[[Harbor]]' },
  { item: 'a tag', markdown: '#travel' },
  { item: 'a mention', markdown: '<@usr_sampleuser01>' },
  { item: 'a footnote', markdown: '[^1]\n\n[^1]: Tide times' },
  { item: 'an image', markdown: `![Pier](${SHOT})` },
  { item: 'a reference image', markdown: `![Pier][photo]\n\n[photo]: ${SHOT}` },
  { item: 'an embedded file', markdown: 'there', uploaded: 'plan.pdf' },
])('ArrowRight visibly selects $item in a line of text', async ({ markdown, uploaded }) => {
  await open(`See ${markdown}\n`);
  editor.view.focus();
  caretAfter('See ');
  const pos = editor.state.selection.from;
  if (uploaded) {
    editor.commands.insertContent({ type: 'wikiLinkEmbed', attrs: { target: uploaded } });
    editor.commands.setTextSelection(pos);
  }
  await keysReachTheEditor();
  expect(itemLooksSelected(pos)).toBe(false);
  await userEvent.keyboard('{ArrowRight}');
  expect(editor.state.selection.toJSON()).toEqual({ type: 'node', anchor: pos });
  expect(itemLooksSelected(pos)).toBe(true);
});

test('an image inside a longer selection looks selected', async () => {
  await open(`See ![Pier](${SHOT}) there\n`);
  editor.view.focus();
  caretAfter('See ');
  const pos = editor.state.selection.from;
  expect(itemLooksSelected(pos)).toBe(false);
  editor.commands.setTextSelection({ from: pos - 1, to: pos + 2 });
  await expect.poll(() => itemLooksSelected(pos)).toBe(true);
  expect(editor.state.selection.toJSON().type).toBe('text');
});
