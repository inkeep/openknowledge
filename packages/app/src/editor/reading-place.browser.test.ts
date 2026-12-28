import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { openPaneWindow } from '@/components/pane-window.test-helper';
import { documentContent } from '@/test-utils/document-versions-fetch.test-helper';
import { getEditorForDoc } from './active-editor';
import { peekTiptap } from './editor-cache';
import { getMarkdownSourceViewForDoc } from './full-page-cm-views';
import { isScrollRestoreSuppressed } from './scroll-restore-coordination';
import { insertParagraphAt } from './y-fragment-seed.test-helper';

const WRAPPING_TEXT = 'Words that wrap onto more lines when the editor gets narrower. '.repeat(5);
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
const LONG_PAGE = [
  `${PROPERTIES}# Long page`,
  ...Array.from({ length: 40 }, (_, index) => [
    ...(index % 10 === 0 ? [`## Part ${index / 10 + 1}`] : []),
    `Paragraph ${index + 1}. ${WRAPPING_TEXT} See [[other]].`,
  ]).flat(),
  Array.from({ length: 80 }, (_, index) => `- Item ${index + 1}. ${WRAPPING_TEXT}`).join('\n'),
  'Last paragraph.',
].join('\n\n');
const TALL_PAGE = `${PROPERTIES}# Tall page\n\n${Array.from(
  { length: 40 },
  (_, index) => `Entry ${index + 1}. ${WRAPPING_TEXT.repeat(4)} See [[other]].`,
).join('\n\n')}\n`;
const OTHER_PAGE = `${PROPERTIES}# Other page\n\nA short page.`;

const SETTLES = { timeout: 10_000 };

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const markdownButton = page.getByRole('button', { name: 'Markdown editor', exact: true });
const properties = page.getByTestId('property-panel').getByRole('button', { name: /^properties/i });

function answerLinkPreview({ pathname }: URL): Response | undefined {
  if (pathname.endsWith('/documents/content'))
    return Response.json(documentContent('other.md', OTHER_PAGE));
  if (pathname.endsWith('/links/backlink-counts')) return Response.json({ counts: {} });
}

async function openPages(text = LONG_PAGE) {
  await openPaneWindow({
    documents: ['long.md', 'other.md'],
    documentText: (path) => (path === 'long.md' ? text : OTHER_PAGE),
    answerRequest: answerLinkPreview,
  });
  await row('long.md').dblClick();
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
  readonly block: string;
  readonly top: number;
}

function place(): Place {
  const view = scroller().getBoundingClientRect();
  for (const below of [1, 12, 40]) {
    const shown = document
      .elementFromPoint(view.left + view.width / 2, view.top + below)
      ?.closest('p, h1, h2, .cm-line');
    const block = shown?.textContent?.match(/\w+ \d+/)?.[0];
    if (shown && block !== undefined) return { block, top: Math.round(topOf(shown)) };
  }
  throw new Error('the top of the page shows no numbered block');
}

async function otherPageShows() {
  await expect.element(page.getByText('A short page.')).toBeVisible();
}

const propertiesOpen = () => properties.element().getAttribute('aria-expanded');

function returnHoldsPage(): boolean {
  return scroller().style.overflowAnchor === 'none';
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
  await expect.poll(placeWithinAPixel, { ...SETTLES, message: when }).toEqual(expected);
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
  await expect.poll(() => Math.abs(scroller().clientWidth - width), SETTLES).toBeGreaterThan(50);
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

test('opening and closing the side panel keeps a reader inside a long list', async () => {
  await openPages();
  await page.getByText(/^Paragraph 2\./).click();
  await scrollTo(/^Item 40\./, 300);
  expect(place().block).toMatch(/^Item/);
  await sidePanelKeepsLine('a long list');
});

test('opening and closing the side panel keeps a line whose letters are just above the view, and a section jumped to', async () => {
  await openPages();
  await page.getByText(/^Paragraph 2\./).click();
  await scrollTo(/^Paragraph 28\./);
  const letter = characterAtTop();
  const lettersEnd = () => topOf(letter) + letter.getBoundingClientRect().height;
  scroller().scrollTop += lettersEnd() + 1;
  await pageHoldsStill();
  expect(lettersEnd()).toBeLessThan(0);
  expect(topOf(characterAtTop())).toBe(topOf(letter));
  await sidePanelKeepsLine('a line whose letters are just above the view');

  await page
    .getByRole('navigation', { name: 'Document outline' })
    .getByRole('button', { name: 'Part 4', exact: true })
    .click();
  await expectPlace({ block: 'Part 4', top: 0 }, 'after the jump');
  await expect.poll(() => isScrollRestoreSuppressed('long.md'), SETTLES).toBe(false);
  await sidePanelKeepsLine('a section jumped to');
});

test('closing the page in front shows the line that was being read, and the side panel keeps it', async () => {
  await openPages(TALL_PAGE);
  const spaceBelowText = () => {
    const text = scroller().querySelector('.ProseMirror');
    if (text === null) throw new Error('the page has no text');
    return Math.round(
      scroller().scrollHeight - scroller().scrollTop - topOf(text) - text.clientHeight,
    );
  };
  const spaceAtFirst = spaceBelowText();

  const last = shownBlock(/^Entry 34\./);
  while (topOf(last) > 100) {
    scroller().scrollTop += 600;
    await frames(2);
  }
  await pageHoldsStill();
  const paragraph = place();
  const heightRead = scroller().scrollHeight;
  const propertiesBefore = propertiesOpen();
  expect(paragraph.block).toMatch(/^Entry 3\d$/);
  const link = [...scroller().querySelectorAll('[data-wiki-link]')].find(
    (candidate) => topOf(candidate) > 100,
  );
  if (link === undefined) throw new Error('no link on screen');
  await userEvent.hover(link);
  const blockHandle = scroller().querySelector('.ok-block-controls');
  await expect
    .poll(() => blockHandle?.checkVisibility({ visibilityProperty: true }), {
      ...SETTLES,
      message: 'the handle of a block far down the page shows',
    })
    .toBe(true);
  await userEvent.click(link);
  await otherPageShows();
  await properties.click();
  await page.getByRole('button', { name: 'Close other.md' }).click();
  await expect.element(page.getByText(/^Entry 2\./)).toBeVisible();
  await expectPlace(paragraph, 'after closing the other page');
  expect(scroller().scrollHeight, 'the text above is estimated shorter again').toBeLessThan(
    heightRead - scroller().clientHeight,
  );
  expect(propertiesOpen()).not.toBe(propertiesBefore);
  expect(spaceBelowText()).toBeLessThanOrEqual(spaceAtFirst + 64);
  expect(returnHoldsPage()).toBe(true);
  await sidePanelKeepsLine('a paragraph just returned to');
});

test('going back to a page in the file list shows the line that was being read, and the side panel keeps it', async () => {
  await openPages();
  await scrollTo(/^Item 40\./, 300);
  const item = place();
  const propertiesBefore = propertiesOpen();
  expect(item.block).toMatch(/^Item/);
  await row('other.md').click();
  await otherPageShows();
  await properties.click();
  await row('long.md').click();
  await expect.element(page.getByText(/^Paragraph 2\./)).toBeVisible();
  await expectPlace(item, 'after toggling Properties on the other page');
  expect(propertiesOpen()).not.toBe(propertiesBefore);
  expect(returnHoldsPage()).toBe(true);
  anotherPersonAddsAtTheTop('long.md', 'A paragraph from someone else.');
  await expect.element(page.getByText('A paragraph from someone else.')).toBeInTheDocument();
  await expectPlace(item, 'after someone else added a paragraph above');

  await row('other.md').click();
  await otherPageShows();
  anotherPersonAddsAtTheTop('long.md', 'A paragraph added while away.');
  await row('long.md').click();
  await expect.element(page.getByText('A paragraph added while away.')).toBeVisible();
  await expectPlace(item, 'after someone else added a paragraph while another page was open');
  await sidePanelKeepsLine('a list just returned to');

  const last = place();
  await row('other.md').click();
  await otherPageShows();
  await row('long.md').click();
  await expect.element(page.getByText(/^Paragraph 2\./)).toBeVisible();
  await expectPlace(last, 'after a second return');
  await userEvent.click(scroller());
  expect(returnHoldsPage()).toBe(false);
  await sidePanelKeepsLine('a page clicked after the return');
});

test('switching to Markdown and back keeps the block being read and both carets', async () => {
  await openPages();
  const caret = () => getEditorForDoc('long.md')?.state.selection.head;
  const markdownCaret = () => getMarkdownSourceViewForDoc('long.md')?.state.selection.main.head;
  await page.getByText(/^Paragraph 2\./).click();
  const caretBefore = caret();
  expect(caretBefore).toBeGreaterThan(1);

  const switchTo = async (mode: 'Markdown' | 'visual') => {
    await markdownButton.click();
    await expect
      .poll(
        () => characterAtTop().startContainer.parentElement?.closest('.cm-line') !== null,
        SETTLES,
      )
      .toBe(mode === 'Markdown');
  };
  for (const paragraph of ['Paragraph 14', 'Paragraph 33']) {
    await scrollTo(new RegExp(`^${paragraph}\\.`));
    await switchTo('Markdown');
    await expectPlace({ block: paragraph, top: 0 }, 'in Markdown');
    expect(markdownCaret()).toBe(0);
    const from = scroller().scrollTop;
    await userEvent.wheel(scroller(), { delta: { y: -900 } });
    await expect.poll(() => scroller().scrollTop).toBeLessThan(from);
    await pageHoldsStill();
    const { block } = place();
    expect(block).toMatch(/^Paragraph/);
    expect(block).not.toBe(paragraph);
    await switchTo('visual');
    await expectPlace({ block, top: 0 }, 'back in the visual editor');
    expect(caret()).toBe(caretBefore);
  }
  await expect.poll(() => isScrollRestoreSuppressed('long.md'), SETTLES).toBe(false);
  await sidePanelKeepsLine('a page back from Markdown');
});
