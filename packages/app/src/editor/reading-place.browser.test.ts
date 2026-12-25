import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { eventually } from '@/components/file-tree-window.test-helper';
import { openPaneWindow } from '@/components/pane-window.test-helper';
import { getEditorForDoc } from './active-editor';
import { peekTiptap } from './editor-cache';
import { getMarkdownSourceViewForDoc } from './full-page-cm-views';
import { isScrollRestoreSuppressed } from './scroll-restore-coordination';
import { insertParagraphAt } from './y-fragment-seed.test-helper';

const WRAPPING_TEXT = 'Words that wrap onto more lines when the editor gets narrower. '.repeat(5);
const LONG_PAGE = [
  '# Long page',
  ...Array.from({ length: 40 }, (_, index) => [
    ...(index % 10 === 0 ? [`## Part ${index / 10 + 1}`] : []),
    `Paragraph ${index + 1}. ${WRAPPING_TEXT}`,
  ]).flat(),
  Array.from({ length: 80 }, (_, index) => `- Item ${index + 1}. ${WRAPPING_TEXT}`).join('\n'),
  'Last paragraph.',
].join('\n\n');

const PROPERTIES = `---
type: daily-note
date: 2026-07-21
author: sarah
mood: ok
top3: []
gratitude: []
tags: [daily]
---
`;
const LINKING_PAGE = `${PROPERTIES}# Log\n\n${Array.from(
  { length: 60 },
  (_, index) => `Entry ${index + 1}. ${WRAPPING_TEXT} See [[other]] for detail.`,
).join('\n\n')}\n`;
const OTHER_PAGE = `${PROPERTIES}# Other page\n\nA short page.`;

const TEXTS: Record<string, string> = {
  'long.md': LONG_PAGE,
  'log.md': LINKING_PAGE,
  'other.md': OTHER_PAGE,
};

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const markdownButton = page.getByRole('button', { name: 'Markdown editor', exact: true });

async function openPages(first: string) {
  await openPaneWindow({
    documents: [first, 'other.md'],
    documentText: (path) => TEXTS[path] ?? '',
  });
  await row(first).dblClick();
  await expect.element(page.getByText(/^(Paragraph|Entry) 2\./)).toBeVisible();
}

function scroller(): HTMLElement {
  const shown = [
    ...document.querySelectorAll<HTMLElement>('[data-testid="editor-scroll-container"]'),
  ].filter((element) => element.checkVisibility({ visibilityProperty: true }));
  if (shown.length !== 1) throw new Error(`${shown.length} pages are on screen`);
  return shown[0];
}

function characterAtTop(): Range {
  const view = scroller().getBoundingClientRect();
  for (const below of [1, 12, 40]) {
    const caret = document.caretPositionFromPoint(view.left + view.width / 2, view.top + below);
    const text = caret?.offsetNode;
    if (!caret || !(text instanceof Text) || text.length === 0) continue;
    const start = Math.min(caret.offset, text.length - 1);
    const character = document.createRange();
    character.setStart(text, start);
    character.setEnd(text, start + 1);
    return character;
  }
  throw new Error('the top of the page shows no text');
}

function topOf(target: Range | Element): number {
  return target.getBoundingClientRect().top - scroller().getBoundingClientRect().top;
}

interface Place {
  readonly block: string | undefined;
  readonly top: number;
}

function place(): Place {
  const block = characterAtTop().startContainer.parentElement?.closest('p, h1, h2, .cm-line');
  return {
    block: block?.textContent?.match(/\w+ \d+/)?.[0],
    top: block ? Math.round(topOf(block)) : Number.NaN,
  };
}

function frames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) =>
      left === 0 ? resolve() : requestAnimationFrame(() => step(left - 1));
    step(count);
  });
}

const STILL_FRAMES = 10;
const MOST_FRAMES_TO_SETTLE = 60;

async function pageHoldsStill() {
  let top = scroller().scrollTop;
  let still = 0;
  for (let frame = 1; still < STILL_FRAMES; frame += 1) {
    if (frame > MOST_FRAMES_TO_SETTLE)
      throw new Error(`the page still scrolled after ${MOST_FRAMES_TO_SETTLE} frames`);
    await frames(1);
    const now = scroller().scrollTop;
    still = now === top ? still + 1 : 0;
    top = now;
  }
}

async function expectPlace(expected: Place, when: string) {
  const placeWithinAPixel = () => {
    const now = place();
    return now.block === expected.block && Math.abs(now.top - expected.top) <= 1 ? expected : now;
  };
  await expect.poll(placeWithinAPixel, { message: when }).toEqual(expected);
  await pageHoldsStill();
  expect(placeWithinAPixel(), `${when}, once the page held still`).toEqual(expected);
}

function shownBlock(text: string | RegExp): Element {
  const shown = page
    .getByText(text)
    .elements()
    .filter((element) => element.checkVisibility({ visibilityProperty: true }));
  if (shown.length !== 1) throw new Error(`${shown.length} blocks on the page shown say ${text}`);
  return shown[0];
}

async function scrollTo(text: string | RegExp, past = 0) {
  const target = shownBlock(text);
  const offTop = () => Math.abs(topOf(target));
  for (let frame = 0; frame < MOST_FRAMES_TO_SETTLE; frame += 2) {
    scroller().scrollTop += topOf(target);
    await frames(2);
    if (offTop() < 1) break;
  }
  expect(offTop()).toBeLessThan(1);
  if (past !== 0) {
    const from = scroller().scrollTop;
    await userEvent.wheel(scroller(), { delta: { y: past } });
    await expect.poll(() => scroller().scrollTop).toBeGreaterThan(from);
  }
  await pageHoldsStill();
}

function anotherPersonAddsAtTheTop(documentPath: string, text: string) {
  const document = peekTiptap(documentPath)?.ytext.doc;
  if (!document) throw new Error(`${documentPath} is not open`);
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(document));
  insertParagraphAt(theirs.getXmlFragment('default'), 0, text);
  Y.applyUpdate(document, Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(document)), theirs);
  theirs.destroy();
}

async function toggleSidePanel() {
  const width = scroller().clientWidth;
  await page.getByRole('button', { name: /^(Hide|Show) panel/ }).click();
  await expect.poll(() => Math.abs(scroller().clientWidth - width)).toBeGreaterThan(50);
}

async function sidePanelKeepsLine(where: string) {
  const line = characterAtTop();
  const top = topOf(line);
  const moved = () => (line.startContainer.isConnected ? Math.abs(topOf(line) - top) : null);
  for (const action of ['closing', 'opening']) {
    await toggleSidePanel();
    await pageHoldsStill();
    expect(moved(), `${action} the side panel moved ${where}`).toBeLessThanOrEqual(3);
  }
}

test('opening and closing the side panel keeps the line being read', async () => {
  await openPages('long.md');
  await page.getByText(/^Paragraph 2\./).click();

  await scrollTo(/^Paragraph 28\./, 300);
  await sidePanelKeepsLine('a paragraph');

  await scrollTo(/^Paragraph 28\./);
  scroller().scrollTop += 25;
  await pageHoldsStill();
  await sidePanelKeepsLine('a paragraph whose first letters are just above the view');

  await scrollTo(/^Item 40\./, 300);
  await sidePanelKeepsLine('a long list');
});

test('a page returned to shows the line that was being read, and the side panel keeps it', async () => {
  await openPages('log.md');
  const spaceBelowText = () => {
    const text = scroller().querySelector('.ProseMirror');
    if (text === null) throw new Error('the page has no text');
    return Math.round(
      scroller().scrollHeight - scroller().scrollTop - topOf(text) - text.clientHeight,
    );
  };
  const spaceAtFirst = spaceBelowText();
  const properties = () =>
    page.getByTestId('property-panel').getByRole('button', { name: /^properties/i });

  await userEvent.wheel(scroller(), { delta: { y: 3000 } });
  await expect.poll(() => scroller().scrollTop).toBeGreaterThan(2500);
  await pageHoldsStill();
  const read = place();
  expect(read.block, 'a line in the middle of the page').toMatch(/^Entry [1-4]\d$/);
  const block = document.elementFromPoint(
    scroller().getBoundingClientRect().left + scroller().clientWidth / 2,
    scroller().getBoundingClientRect().top + scroller().clientHeight / 2,
  );
  if (block === null) throw new Error('nothing under the pointer');
  await userEvent.hover(block);
  await expect
    .poll(() =>
      scroller().querySelector('.ok-block-controls')?.checkVisibility({ visibilityProperty: true }),
    )
    .toBe(true);

  const link = [...scroller().querySelectorAll('[data-wiki-link]')].find(
    (candidate) => topOf(candidate) > 100,
  );
  if (link === undefined) throw new Error('no link on screen');
  await userEvent.click(link);
  await expect.element(page.getByText('A short page.')).toBeVisible();
  await properties().click();
  await page.getByRole('button', { name: 'Close other.md' }).click();
  await expect.element(page.getByText(/^Entry 2\./)).toBeVisible();
  await expectPlace(read, 'after closing the other page');
  expect(spaceBelowText()).toBeLessThanOrEqual(spaceAtFirst + 64);

  await row('other.md').click();
  await expect.element(page.getByText('A short page.')).toBeVisible();
  await properties().click();
  await row('log.md').click();
  await expect.element(page.getByText(/^Entry 2\./)).toBeVisible();
  await expectPlace(read, 'after opening Properties on the other page');
  expect(scroller().style.overflowAnchor, 'the return still holds the page').toBe('none');
  anotherPersonAddsAtTheTop('log.md', 'A paragraph from someone else.');
  await expect.element(page.getByText('A paragraph from someone else.')).toBeInTheDocument();
  await expectPlace(read, 'after someone else added a paragraph above');

  await row('other.md').click();
  await expect.element(page.getByText('A short page.')).toBeVisible();
  anotherPersonAddsAtTheTop('log.md', 'A paragraph added while away.');
  await row('log.md').click();
  await expect.element(page.getByText('A paragraph added while away.')).toBeVisible();
  await expectPlace(read, 'after someone else added a paragraph while another page was open');
  await sidePanelKeepsLine('a page just returned to');
});

test('switching to Markdown and back keeps the block being read and both carets', async () => {
  await openPages('long.md');
  const caret = () => getEditorForDoc('long.md')?.state.selection.head;
  const markdownCaret = () => getMarkdownSourceViewForDoc('long.md')?.state.selection.main.head;
  await page.getByText(/^Paragraph 2\./).click();
  const caretBefore = caret();
  expect(caretBefore).toBeGreaterThan(1);

  const switchTo = async (mode: 'Markdown' | 'visual') => {
    await markdownButton.click();
    await expect
      .element(markdownButton)
      .toHaveAttribute('aria-pressed', String(mode === 'Markdown'));
    await eventually(
      () => characterAtTop().startContainer.parentElement?.closest('.cm-line') !== null,
    ).toBe(mode === 'Markdown');
  };
  for (const paragraph of ['Paragraph 14', 'Paragraph 33']) {
    await scrollTo(new RegExp(`^${paragraph}\\.`));
    await switchTo('Markdown');
    await expectPlace({ block: paragraph, top: 0 }, 'in Markdown');
    expect(markdownCaret()).toBe(0);
    await switchTo('visual');
    await expectPlace({ block: paragraph, top: 0 }, 'back in the visual editor');
    expect(caret()).toBe(caretBefore);
  }
  await expect.poll(() => isScrollRestoreSuppressed('long.md')).toBe(false);
  await sidePanelKeepsLine('a page back from Markdown');
});
