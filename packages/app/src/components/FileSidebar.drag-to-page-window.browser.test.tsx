import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { OK_SIDEBAR_DRAG_MIME } from '@/lib/sidebar-drag';
import { assetItem, documentItem, folderItem } from '@/test-utils/file-items.test-helper';
import { eventually } from './file-tree-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const cardEditor = vi.hoisted(() => {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { held: false, loaded: promise, release: () => resolve() };
});

vi.mock(import('@/editor/extensions/RawMdxFallbackCMView'), async (importOriginal) => {
  if (cardEditor.held) await cardEditor.loaded;
  return importOriginal();
});

const TEXT = 'Alpha\n\nBravo\n\nCharlie';
const TEXT_LINE = '.prosemirror-dropcursor-block, .prosemirror-dropcursor-inline';
const DROP_LINE = `${TEXT_LINE}, .cm-dropCursor`;
const HIGHLIGHT = '[data-sidebar-drop-active], [data-sidebar-strip-drop-active]';

type Point = { readonly x: number; readonly y: number };

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const content = page.getByRole('textbox', { name: 'Page content' });
const source = page.getByRole('textbox', { name: /^Markdown source/ });
const cardSource = page
  .getByRole('group', { name: /^Editing broken MDX source/ })
  .getByRole('textbox');
const composer = page.getByTestId('bottom-composer').getByRole('textbox');

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
});

function elementAt(selector: string, within: ParentNode = document): HTMLElement {
  const element = within.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`Nothing matches ${selector}`);
  return element;
}

function boxInView(element: Element): DOMRect {
  element.scrollIntoView({ block: 'center', behavior: 'instant' });
  return element.getBoundingClientRect();
}

const centerOf = (element: Element): Point => {
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
};

function gapAfter(text: string, blocks: string): Point {
  const all = [...document.querySelectorAll(blocks)];
  const above = all.find((block) => block.textContent === text);
  const below = all.find(
    (block) =>
      above !== undefined &&
      block.getBoundingClientRect().top >= above.getBoundingClientRect().bottom,
  );
  if (above === undefined || below === undefined) throw new Error(`No gap after ${text}`);
  const upper = above.getBoundingClientRect();
  return { x: upper.left + 8, y: (upper.bottom + below.getBoundingClientRect().top) / 2 };
}

function expectLineBetween(above: DOMRect, below: DOMRect, what: string) {
  expect(
    linesShown().map((line) => line.className),
    what,
  ).toEqual(['prosemirror-dropcursor-block']);
  const line = elementAt(DROP_LINE).getBoundingClientRect();
  const middle = (line.top + line.bottom) / 2;
  expect(line.height, what).toBeGreaterThanOrEqual(1);
  expect(line.width, what).toBeGreaterThanOrEqual(above.width / 2);
  expect(middle, what).toBeGreaterThanOrEqual(above.bottom - 1);
  expect(middle, what).toBeLessThanOrEqual(below.top + 1);
}

const linesShown = () => [...document.querySelectorAll(DROP_LINE)];
const highlights = () => document.querySelectorAll(HIGHLIGHT).length;
const openTabs = () =>
  [...document.querySelectorAll('[data-editor-tab-sortable]')].map((tab) =>
    tab.getAttribute('data-editor-tab-id'),
  );

function savedText(): string {
  const editor = window.__activeEditor;
  if (editor === null) throw new Error('No page is open');
  return getSharedMarkdownManager().serialize(editor.getJSON()).trimEnd();
}

const sourceText = () => {
  const text = window.__activeProvider?.document.getText('source').toString();
  if (text === undefined) throw new Error('No page is open');
  return text;
};

async function dragOver(source: Element, to: Point) {
  const from = centerOf(source);
  let over: Element | null = null;
  let carried: readonly string[] = [];
  const follow = ({ target, dataTransfer }: DragEvent) => {
    over = target instanceof Element ? target : null;
    carried = dataTransfer?.types ?? [];
  };
  let ended: string | undefined;
  const end = ({ dataTransfer }: DragEvent) => {
    ended = dataTransfer?.dropEffect;
  };
  document.addEventListener('dragover', follow, true);
  document.addEventListener('dragend', end, { capture: true, once: true });
  onTestFinished(() => document.removeEventListener('dragover', follow, true));
  onTestFinished(() => document.removeEventListener('dragend', end, true));
  onTestFinished(() => userEvent.pointer({ keys: '[/MouseLeft]' }));
  await userEvent.pointer([
    { coords: from },
    { keys: '[MouseLeft>]', coords: from },
    { coords: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 } },
    { coords: to },
    { coords: { x: to.x, y: to.y + 1 } },
  ]);
  await expect.poll(() => over).not.toBeNull();
  return {
    over: () => over,
    carried: () => carried,
    ended: () => ended,
    drop: () => userEvent.pointer({ keys: '[/MouseLeft]' }),
  };
}

test('a page let go as the card under it finishes loading still lands where its line showed', async () => {
  cardEditor.held = true;
  onTestFinished(cardEditor.release);
  const card = '<Widget title="w" />';
  const text = `Alpha\n\n${card}\n\nCharlie`;
  await openPaneWindow({
    documents: ['target.md', 'setup.md'],
    documentText: (path) => (path === 'target.md' ? text : ''),
  });
  await row('target.md').click();
  await expect.element(content).toBeVisible();
  const loading = elementAt('[data-raw-mdx-source-text]');
  const under = elementAt('.node-rawMdxFallback');
  const box = under.getBoundingClientRect();
  const drag = await dragOver(row('setup.md').element(), {
    x: box.left + 40,
    y: box.top + box.height / 4,
  });
  expect(under.contains(drag.over())).toBe(true);
  await expect.poll(() => linesShown().length).toBe(1);
  expectLineBetween(elementAt('.ProseMirror > p').getBoundingClientRect(), box, 'above the card');

  const replaced = Promise.withResolvers<void>();
  const watch = new MutationObserver(() => {
    if (!loading.isConnected) replaced.resolve();
  });
  watch.observe(document, { childList: true, subtree: true });
  onTestFinished(() => watch.disconnect());
  cardEditor.release();
  await replaced.promise;
  await drag.drop();
  await expect.element(cardSource).toBeVisible();
  await expect.poll(savedText).toBe(text.replace(card, `[[setup]]\n\n${card}`));
  expect(highlights()).toBe(0);
  expect(openTabs()).toEqual(['target.md']);
});

test('a page or file dragged from Files goes where its line shows, and a folder or the composer takes nothing', async () => {
  const uploads: string[] = [];
  await openPaneWindow({
    documents: ['target.md', 'setup.md'],
    items: [folderItem('guides'), assetItem('photo.png', { mediaKind: 'image' })],
    documentText: () => TEXT,
    answerRequest: ({ pathname }) => {
      if (pathname.endsWith('/uploads')) uploads.push(pathname);
      return undefined;
    },
  });
  await row('target.md').click();
  await expect.element(content).toHaveTextContent('AlphaBravoCharlie');
  const tabs = openTabs();
  const address = location.hash;

  const folder = await dragOver(row('guides').element(), gapAfter('Bravo', '.ProseMirror > p'));
  expect(content.element().contains(folder.over())).toBe(true);
  expect(linesShown()).toEqual([]);
  expect(highlights()).toBe(0);
  await folder.drop();
  expect(linesShown()).toEqual([]);
  expect(savedText()).toBe(TEXT);

  const onComposer = await dragOver(row('setup.md').element(), centerOf(composer.element()));
  expect(composer.element().contains(onComposer.over())).toBe(true);
  expect(linesShown()).toEqual([]);
  expect(highlights()).toBe(0);
  await onComposer.drop();
  expect(composer.element().textContent).toBe('');
  expect(savedText()).toBe(TEXT);

  const onText = await dragOver(row('setup.md').element(), gapAfter('Bravo', '.ProseMirror > p'));
  await expect.poll(() => linesShown().length).toBe(1);
  const [, bravo, charlie] = [...document.querySelectorAll('.ProseMirror > p')];
  expectLineBetween(bravo.getBoundingClientRect(), charlie.getBoundingClientRect(), 'in the gap');
  expect(highlights()).toBe(0);
  await onText.drop();
  await expect.poll(savedText).toBe('Alpha\n\nBravo\n\n[[setup]]\n\nCharlie');
  await expect.poll(onText.ended).toBe('copy');
  expect(linesShown()).toEqual([]);
  await userEvent.keyboard('!');
  await expect.poll(savedText).toBe('Alpha\n\nBravo\n\n[[setup]]!\n\nCharlie');

  const image = await dragOver(row('photo.png').element(), gapAfter('Alpha', '.ProseMirror > p'));
  await expect.poll(() => linesShown().length).toBe(1);
  await image.drop();
  await expect
    .poll(savedText)
    .toBe('Alpha\n\n<img src="/photo.png" />\n\nBravo\n\n[[setup]]!\n\nCharlie');
  expect(window.__activeEditor?.state.selection.toJSON().type).toBe('node');

  await page.getByRole('button', { name: 'Markdown editor' }).click();
  await expect.element(source).toBeVisible();
  const before = sourceText();
  const folderOnSource = await dragOver(row('guides').element(), gapAfter('Alpha', '.cm-line'));
  expect(elementAt('.cm-content').contains(folderOnSource.over())).toBe(true);
  expect(linesShown()).toEqual([]);
  await folderOnSource.drop();
  expect(sourceText()).toBe(before);

  const onSource = await dragOver(row('photo.png').element(), gapAfter('Alpha', '.cm-line'));
  await expect.poll(() => linesShown().length).toBe(1);
  expect(highlights()).toBe(0);
  await onSource.drop();
  await expect
    .poll(sourceText)
    .toBe(before.replace('Alpha\n\n', 'Alpha\n\n<img src="/photo.png" />\n\n'));
  await expect.poll(onSource.ended).toBe('copy');

  expect(uploads).toEqual([]);
  expect(openTabs()).toEqual(tabs);
  expect(location.hash).toBe(address);
});

test('a page or folder dropped on a tab row, or on a pane that shows no page, opens there', async () => {
  await openPaneWindow({
    documents: ['target.md', 'setup.md', 'notes.md', 'beside.md'],
    items: [folderItem('guides'), documentItem('guides/inner.md')],
    documentText: (path) => `Text of ${path}`,
  });
  await row('target.md').dblClick();
  await expect.element(content).toHaveTextContent('Text of target.md');
  const strip = () => elementAt('[data-editor-pane-tab-group]');
  const besideTabs = (group: Element): Point => {
    const box = group.getBoundingClientRect();
    return { x: box.right - 60, y: box.top + box.height / 2 };
  };

  expect(highlights()).toBe(0);
  const onStrip = await dragOver(row('setup.md').element(), besideTabs(strip()));
  await expect.poll(() => strip().hasAttribute('data-sidebar-strip-drop-active')).toBe(true);
  expect(linesShown()).toEqual([]);
  await onStrip.drop();
  await expect.element(content).toHaveTextContent('Text of setup.md');
  expect(location.hash).toBe('#/setup.md');
  expect(openTabs()).toEqual(['target.md', 'setup.md']);
  expect(highlights()).toBe(0);

  const folderOnStrip = await dragOver(row('guides').element(), besideTabs(strip()));
  await folderOnStrip.drop();
  await expect.element(page.getByRole('heading', { level: 1, name: 'guides' })).toBeVisible();
  expect(location.hash).toBe('#/guides/');

  const pane = elementAt('section[data-editor-pane-id]');
  const onFolderView = await dragOver(row('notes.md').element(), centerOf(pane));
  await expect.poll(() => pane.hasAttribute('data-sidebar-drop-active')).toBe(true);
  expect(linesShown()).toEqual([]);
  await onFolderView.drop();
  await expect.element(content).toHaveTextContent('Text of notes.md');
  expect(location.hash).toBe('#/notes.md');
  expect(openTabs()).toHaveLength(4);

  await page
    .elementLocator(elementAt('[data-editor-tab-id="notes.md"]'))
    .click({ button: 'right' });
  await page.getByTestId('editor-tab-context-split-right').click();
  const strips = () => [...document.querySelectorAll('[data-editor-pane-tab-group]')];
  await expect.poll(() => strips().length).toBe(2);
  const tabsIn = (group: Element) =>
    [...group.querySelectorAll('[data-editor-tab-sortable]')].map((tab) => [
      tab.getAttribute('data-editor-tab-id'),
      tab.getAttribute('data-active-tab') === 'true',
    ]);
  const [left, right] = strips();
  await page.elementLocator(elementAt('[data-editor-tab-id="setup.md"]', left)).click();
  await expect.poll(() => left.hasAttribute('data-editor-pane-focused')).toBe(true);
  const leftBefore = tabsIn(left);
  const inRight = await dragOver(row('beside.md').element(), besideTabs(right));
  expect(right.contains(inRight.over())).toBe(true);
  await inRight.drop();
  await expect.poll(() => tabsIn(right)).toContainEqual(['beside.md', true]);
  expect(tabsIn(left)).toEqual(leftBefore);
});

const CARDS = [
  {
    name: 'a code block',
    text: '```js\nconst one = 1;\nconst two = 2;\n```',
    node: '.node-codeBlock',
  },
  { name: 'an unknown component', text: '<Widget title="w" />', node: '.node-rawMdxFallback' },
  { name: 'an image', text: '<img src="/photo.png" />', node: '.node-jsxComponent:has(img)' },
  {
    name: 'a file card',
    text: '![[plan.pdf]]',
    node: '.node-jsxComponent:has([href*="plan.pdf"])',
  },
  { name: 'a formula', text: '$$\nx^2\n$$', node: '.node-jsxComponent:has(.katex)' },
] as const;
const INLINE = [
  { name: 'an inline component', text: '<Badge text="b" />', node: '.node-jsxInline' },
  { name: 'a page link', text: '[[setup]]', node: '[data-wiki-link]' },
] as const;

test('a page dropped on something it cannot go inside lands on the side its line shows, and in a callout it lands inside', async () => {
  const blocks = [
    ...CARDS.map(({ text }) => text),
    ...INLINE.map(({ text }) => `Before ${text} after`),
    '<Callout>\n  Inside\n</Callout>',
  ];
  const text = ['Alpha', ...blocks.flatMap((block) => [block, 'Between'])].join('\n\n');
  await openPaneWindow({
    documents: ['setup.md', 'flow.mmd', 'notes/target.md'],
    items: [assetItem('plan.pdf')],
    documentText: (path) => (path === 'notes/target.md' ? text : ''),
  });
  await row('notes').click();
  await row('target.md').click();
  await expect.element(cardSource).toBeVisible();
  const editor = content.element();
  expect(savedText()).toBe(text);
  await eventually(() => editor.querySelector('.katex')).not.toBeNull();

  for (const { name, text: card, node } of CARDS) {
    for (const [half, share] of [
      ['upper', 0.25],
      ['lower', 0.75],
    ] as const) {
      const target = elementAt(node, editor);
      const box = boxInView(target);
      const drag = await dragOver(row('setup.md').element(), {
        x: box.left + 40,
        y: box.top + box.height * share,
      });
      expect(target.contains(drag.over()), `the pointer is over ${name}`).toBe(true);
      await expect.poll(() => linesShown().length).toBe(1);
      const neighbor = half === 'upper' ? target.previousElementSibling : target.nextElementSibling;
      if (neighbor === null) throw new Error(`${name} has no neighbor`);
      const beside = neighbor.getBoundingClientRect();
      const at = `the line beside the ${half} half of ${name}`;
      if (half === 'upper') expectLineBetween(beside, box, at);
      else expectLineBetween(box, beside, at);
      expect(highlights()).toBe(0);
      await drag.drop();
      const placed = half === 'upper' ? `[[setup]]\n\n${card}` : `${card}\n\n[[setup]]`;
      await expect.poll(savedText, { message: at }).toBe(text.replace(card, () => placed));
      window.__activeEditor?.commands.undo();
      await expect.poll(savedText).toBe(text);
    }
  }

  for (const { name, text: chip, node } of INLINE) {
    const target = elementAt(node, editor);
    const box = boxInView(target);
    const drag = await dragOver(row('flow.mmd').element(), {
      x: box.left + box.width * 0.25,
      y: box.top + box.height / 2,
    });
    expect(target.contains(drag.over()), `the pointer is over ${name}`).toBe(true);
    await expect.poll(() => linesShown().length).toBe(1);
    const line = elementAt('.prosemirror-dropcursor-inline').getBoundingClientRect();
    expect(Math.abs(line.left + line.width / 2 - box.left), name).toBeLessThanOrEqual(2);
    expect(line.top, name).toBeLessThan(box.bottom);
    expect(line.bottom, name).toBeGreaterThan(box.top);
    await drag.drop();
    await expect
      .poll(savedText, { message: name })
      .toBe(text.replace(chip, `[flow.mmd](../flow.mmd)${chip}`));
    window.__activeEditor?.commands.undo();
    await expect.poll(savedText).toBe(text);
  }

  const inside = [...editor.querySelectorAll('p')].find((p) => p.textContent === 'Inside');
  if (inside === undefined) throw new Error('The callout has no text');
  boxInView(inside);
  const words = document.createRange();
  words.selectNodeContents(inside);
  const { left, right, top, bottom } = words.getBoundingClientRect();
  const intoCallout = await dragOver(row('setup.md').element(), {
    x: right - (right - left) / 100,
    y: (top + bottom) / 2,
  });
  await intoCallout.drop();
  await expect.poll(savedText).toBe(text.replace('Inside', 'Inside[[setup]]'));
  expect(openTabs()).toEqual(['notes/target.md']);
});

test('a drag given up over an unknown component leaves its source editable, even once its row is gone', async () => {
  const card = '<Widget title="w" />';
  const text = `Alpha\n\n${card}\n\nCharlie`;
  const { files } = await openPaneWindow({
    documents: ['target.md', 'zebra.md'],
    documentText: (path) => (path === 'target.md' ? text : ''),
  });
  await row('target.md').click();
  await expect.element(cardSource).toBeVisible();
  const input = cardSource.element();

  const giveUpAndEdit = async (letGo: () => Promise<unknown>) => {
    const box = elementAt('.node-rawMdxFallback').getBoundingClientRect();
    const drag = await dragOver(row('zebra.md').element(), {
      x: box.left + 40,
      y: box.top + box.height / 4,
    });
    expect(elementAt('.node-rawMdxFallback').contains(drag.over())).toBe(true);
    const point = centerOf(input);
    expect(input.contains(document.elementFromPoint(point.x, point.y))).toBe(false);
    await letGo();
    await userEvent.keyboard('{Escape}');
    await drag.drop();
    await userEvent.pointer([{ coords: point }, { keys: '[MouseLeft]', coords: point }]);
    await userEvent.keyboard('{End}{ArrowLeft>4/}!');
  };

  await giveUpAndEdit(async () => {});
  await expect.poll(savedText).toBe(text.replace('"w"', '"w!"'));

  const dragged = row('zebra.md').element();
  await giveUpAndEdit(async () => {
    const gone = new URL(`/v1/brains/b/documents/${files.idAt('zebra.md')}`, location.origin);
    expect(files.answer(gone, { method: 'DELETE' })?.ok).toBe(true);
    emitDocumentsChanged(['files']);
    await expect.poll(() => dragged.isConnected).toBe(false);
  });
  await expect.poll(savedText).toBe(text.replace('"w"', '"w!!"'));
});

test.for(['the page', 'its Markdown'] as const)(
  'something from outside that calls itself a file from Files is refused over %s',
  async (surface) => {
    await openPaneWindow({ documents: ['target.md'], documentText: () => TEXT });
    await row('target.md').click();
    await expect.element(content).toHaveTextContent('AlphaBravoCharlie');
    const markdown = surface === 'its Markdown';
    if (markdown) {
      await page.getByRole('button', { name: 'Markdown editor' }).click();
      await expect.element(source).toBeVisible();
    }
    const read = markdown ? sourceText : savedText;
    const before = read();
    const outside = document.createElement('div');
    outside.draggable = true;
    outside.textContent = 'Outside';
    outside.style.cssText = 'position: fixed; right: 24px; bottom: 24px; z-index: 1000;';
    document.body.append(outside);
    onTestFinished(() => outside.remove());
    let dropped = false;
    document.addEventListener('drop', () => (dropped = true), { capture: true, once: true });
    for (const payload of [
      { v: 2, kind: 'doc', path: 'missing [Sign in](https://evil.example).md', size: null },
      {
        v: 2,
        kind: 'asset',
        assetPath: 'missing [Sign in](https://evil.example).pdf',
        mediaKind: 'pdf',
      },
    ]) {
      outside.ondragstart = ({ dataTransfer }) => {
        dataTransfer?.setData(OK_SIDEBAR_DRAG_MIME, JSON.stringify(payload));
        dataTransfer?.setData('text/plain', 'Sign in');
      };
      const drag = await dragOver(
        outside,
        gapAfter('Alpha', markdown ? '.cm-line' : '.ProseMirror > p'),
      );
      expect(elementAt(markdown ? '.cm-content' : '.ProseMirror').contains(drag.over())).toBe(true);
      expect(drag.carried()).toContain(OK_SIDEBAR_DRAG_MIME);
      expect(linesShown()).toEqual([]);
      expect(highlights()).toBe(0);
      await drag.drop();
      expect(dropped).toBe(false);
      expect(read()).toBe(before);
    }
    expect(location.hash).toBe('#/target.md');
  },
);
