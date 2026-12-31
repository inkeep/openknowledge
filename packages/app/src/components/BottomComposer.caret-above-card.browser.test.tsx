import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { getVisibleEditorForDoc } from '@/editor/active-editor';
import { publishedAskComposerHeightPx } from '@/editor/ask-composer-inset';
import { CARET_REVEAL_GAP_PX } from '@/editor/caret-reveal';
import { FULL_PAGE_CM_HOST_SELECTORS, SCROLL_PIN_SLACK_PX } from '@/editor/document-scrollports';
import { getFullPageCmEntryForDoc } from '@/editor/full-page-cm-views';
import { layOutEveryBlock } from '@/editor/lay-out-every-block.test-helper';
import { type EditorModeValue, persistMode } from '@/editor/use-editor-mode';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { openBrainWindow } from './brain-window.test-helper';

withAppStylesheet();

const LINE_COUNT = 300;
const LINES = Array.from({ length: LINE_COUNT }, (_, index) => `L${index}`).join('\n');

interface Surface {
  readonly name: string;
  readonly file: string;
  readonly content: string;
}

const SURFACES = {
  visual: {
    name: 'Markdown, visual',
    file: 'notes.md',
    content: '.ProseMirror:not(.composer-prosemirror)',
  },
  source: {
    name: 'Markdown source',
    file: 'notes.md',
    content: `${FULL_PAGE_CM_HOST_SELECTORS.sourceEditor} .cm-content`,
  },
  text: {
    name: 'text file',
    file: 'code.ts',
    content: `${FULL_PAGE_CM_HOST_SELECTORS.textDocEditor} .cm-content`,
  },
  mermaid: {
    name: 'Mermaid',
    file: 'flow.mmd',
    content: `${FULL_PAGE_CM_HOST_SELECTORS.mermaidDocEditor} .cm-content`,
  },
} as const satisfies Record<string, Surface>;

const card = page.getByTestId('ask-ai-composer-card');
const prompt = page.getByRole('textbox', { name: 'Ask AI' });

const named = (surface: Surface) => ({ message: surface.name });

function shown(selector: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>(selector)].find(
    (element) => element.clientHeight > 0,
  );
}

function scrolls(element: HTMLElement): boolean {
  return (
    element.scrollHeight > element.clientHeight + 1 &&
    /auto|scroll/.test(getComputedStyle(element).overflowY)
  );
}

function scrollportOf(surface: Surface): HTMLElement {
  let port = shown(surface.content)?.parentElement;
  while (port != null && !scrolls(port)) port = port.parentElement;
  if (port == null) throw new Error(`${surface.name} has nothing that scrolls`);
  return port;
}

interface PaintedLine {
  readonly text: string;
  readonly range: Range;
}

function paintedLines(surface: Surface): PaintedLine[] {
  const content = shown(surface.content);
  if (content === undefined) return [];
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const lines: PaintedLine[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    for (const match of (node.textContent ?? '').matchAll(/L\d+/g)) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      lines.push({ text: match[0], range });
    }
  }
  return lines;
}

function boxOf(surface: Surface, text: string): DOMRect | undefined {
  const line = paintedLines(surface).find((candidate) => candidate.text === text);
  return line?.range.getBoundingClientRect();
}

function bottomOf(surface: Surface, text: string): number {
  return boxOf(surface, text)?.bottom ?? Number.POSITIVE_INFINITY;
}

function scrollRoom(surface: Surface): number {
  const { scrollHeight, clientHeight, scrollTop } = scrollportOf(surface);
  return scrollHeight - clientHeight - scrollTop;
}

function cardTop(): number {
  return card.element().getBoundingClientRect().top;
}

function clearance(surface: Surface, text: string): number {
  const port = scrollportOf(surface).getBoundingClientRect();
  return Math.min(cardTop(), port.bottom) - bottomOf(surface, text);
}

function movesTheCard({ effect }: Animation): boolean {
  if (!(effect instanceof KeyframeEffect) || effect.target === null) return false;
  return effect.target.contains(card.element()) || card.element().contains(effect.target);
}

async function atRest(surface: Surface): Promise<void> {
  await Promise.allSettled(
    document
      .getAnimations()
      .filter(movesTheCard)
      .map(({ finished }) => finished),
  );
  let previous = '';
  await expect
    .poll(
      () => {
        const { scrollTop, scrollHeight } = scrollportOf(surface);
        const now = [cardTop(), scrollTop, scrollHeight].join();
        const still = now === previous;
        previous = now;
        return still;
      },
      { ...named(surface), interval: 60 },
    )
    .toBe(true);
}

async function roomForTheCardIsClosed(surface: Surface): Promise<void> {
  await expect.poll(publishedAskComposerHeightPx, named(surface)).toBe(0);
  const closing = shown(surface.content)?.getAnimations() ?? [];
  await Promise.allSettled(closing.map(({ finished }) => finished));
}

async function scrollTo(surface: Surface, roomBelow: () => number): Promise<void> {
  let previous = Number.NaN;
  scrollportOf(surface).dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
  await expect
    .poll(() => {
      const port = scrollportOf(surface);
      const target = Math.round(port.scrollHeight - port.clientHeight - roomBelow());
      if (Math.abs(port.scrollTop - target) >= 1) port.scrollTop = target;
      const settled = port.scrollHeight === previous && Math.abs(port.scrollTop - target) < 1;
      previous = port.scrollHeight;
      return settled;
    })
    .toBe(true);
}

function caretLine(surface: Surface): string | undefined {
  if (surface === SURFACES.visual)
    return getVisibleEditorForDoc(surface.file)?.state.selection.$head.parent.textContent;
  const state = getFullPageCmEntryForDoc(surface.file)?.view.state;
  return state?.doc.lineAt(state.selection.main.head).text;
}

async function putCaretOn(surface: Surface, line: PaintedLine): Promise<void> {
  const box = line.range.getBoundingClientRect();
  const click = {
    ...browserPoint(box.left + 1, box.top + box.height / 2),
    button: 'left',
  } as const;
  await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...click, clickCount: 1 });
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...click, clickCount: 1 });
  await expect.poll(() => caretLine(surface), named(surface)).toBe(line.text);
}

async function liftsAboveAConflictFooter(surface: Surface): Promise<void> {
  await atRest(surface);
  const cardBottom = () => card.element().getBoundingClientRect().bottom;
  const resting = cardBottom();
  document.documentElement.style.setProperty('--conflict-footer-height', '60px');
  await expect.poll(cardBottom).toBeCloseTo(resting - 60);
  document.documentElement.style.removeProperty('--conflict-footer-height');
  await expect.poll(cardBottom).toBeCloseTo(resting);
}

const midDocument = (surface: Surface) => () => {
  const port = scrollportOf(surface);
  return (port.scrollHeight - port.clientHeight) / 2;
};

async function lineByLine(): Promise<void> {
  await prompt.click();
  await userEvent.keyboard('Explain{Shift>}{Enter}{Enter}{Enter}{Enter}{Enter}{Enter}{/Shift}');
}

const allAtOnce = () => prompt.fill('Explain every step of this page. '.repeat(24));

async function growsAtTheEnd(surface: Surface, write: () => Promise<void>): Promise<void> {
  const last = `L${LINE_COUNT - 1}`;
  await atRest(surface);
  await scrollTo(surface, () => 0);
  await expect
    .poll(() => {
      const port = scrollportOf(surface);
      port.scrollTop = port.scrollHeight;
      return clearance(surface, last);
    }, named(surface))
    .toBeGreaterThan(0);
  const restingTop = cardTop();
  const restingClearance = clearance(surface, last);

  await write();
  await expect.poll(() => restingTop - cardTop(), named(surface)).toBeGreaterThan(restingClearance);
  await atRest(surface);
  await expect.poll(() => clearance(surface, last), named(surface)).toBeGreaterThan(0);
  const grownTop = cardTop();
  await prompt.fill('');
  await expect.poll(cardTop, named(surface)).toBeGreaterThan(grownTop + 28);
}

async function reopensOverTheCaret(surface: Surface, roomBelow: () => number): Promise<void> {
  const top = cardTop();
  await page.getByRole('button', { name: 'Collapse Ask AI' }).click();
  const reopen = page.getByTestId('ask-ai-reopen-badge');
  await expect.element(reopen).toBeVisible();
  await roomForTheCardIsClosed(surface);
  await scrollTo(surface, midDocument(surface));
  await scrollTo(surface, roomBelow);
  const covered = () => {
    const bottom = scrollportOf(surface).getBoundingClientRect().bottom;
    return paintedLines(surface).findLast(({ range }) => {
      const box = range.getBoundingClientRect();
      return box.bottom > top && box.bottom < bottom - 1;
    });
  };
  await expect.poll(covered, named(surface)).toBeDefined();
  const line = covered();
  if (line === undefined) throw new Error(`${surface.name} has no line where the card lands`);
  await putCaretOn(surface, line);
  expect(bottomOf(surface, line.text), surface.name).toBeGreaterThan(top);

  await reopen.click();
  await expect.element(prompt).toHaveFocus();
  await atRest(surface);
  const clear = clearance(surface, line.text);
  expect(clear, surface.name).toBeGreaterThan(0);
  if (scrollRoom(surface) > SCROLL_PIN_SLACK_PX)
    expect(clear, `${surface.name} is moved no further than it has to be`).toBeLessThanOrEqual(
      CARET_REVEAL_GAP_PX + (boxOf(surface, line.text)?.height ?? 0),
    );
}

async function jumpsToTheEnd(surface: Surface): Promise<void> {
  await scrollTo(surface, midDocument(surface));
  shown(surface.content)?.focus({ preventScroll: true });
  await userEvent.keyboard(
    primaryModifierKey() === 'Meta' ? '{Meta>}{ArrowDown}{/Meta}' : '{Control>}{End}{/Control}',
  );
  const last = `L${LINE_COUNT - 1}`;
  await expect.poll(() => clearance(surface, last), named(surface)).toBeGreaterThan(0);
  expect(bottomOf(surface, last)).toBeGreaterThan(
    scrollportOf(surface).getBoundingClientRect().top,
  );
  expect(shown(surface.content)).toHaveFocus();
}

async function moveHeldPointer(x: number, y: number): Promise<void> {
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    ...browserPoint(x, y),
    button: 'left',
    buttons: 1,
  });
}

async function dragsOverTheLineAboveTheCard(surface: Surface): Promise<void> {
  await scrollTo(surface, midDocument(surface));
  const port = scrollportOf(surface);
  const lineAboveTheCard = () =>
    paintedLines(surface).findLast(
      ({ range }) => range.getBoundingClientRect().bottom < cardTop() - 8,
    );
  await expect.poll(lineAboveTheCard, named(surface)).toBeDefined();
  const line = lineAboveTheCard();
  if (line === undefined) throw new Error(`${surface.name} has no line above the card`);
  const box = line.range.getBoundingClientRect();
  const y = box.top + box.height / 2;
  const button = { button: 'left', clickCount: 1 } as const;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const resting = port.scrollTop;
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    ...browserPoint(box.left + 1, y),
    ...button,
    buttons: 1,
  });
  await moveHeldPointer(box.right - 1, y);
  await expect.poll(() => document.getSelection()?.toString()).toMatch(/\d/);
  vi.advanceTimersByTime(200);
  expect(port.scrollTop, 'dragging over text above the card').toBe(resting);
  const edge = port.getBoundingClientRect().bottom - 2;
  await moveHeldPointer(box.right - 1, edge);
  await expect
    .poll(
      () => {
        vi.advanceTimersByTime(50);
        return port.scrollTop;
      },
      { message: 'holding the drag at the bottom edge' },
    )
    .toBeGreaterThan(resting);
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    ...browserPoint(box.right - 1, edge),
    ...button,
    buttons: 0,
  });
  vi.useRealTimers();
}

async function openWindow(mode: EditorModeValue, documents: readonly string[]): Promise<void> {
  persistMode(mode);
  await openBrainWindow({
    viewport: { width: 1280, height: 800 },
    documents,
    documentText: () => LINES,
    threads: [],
  });
}

async function linesPainted(surface: Surface): Promise<void> {
  await expect
    .poll(() => paintedLines(surface).length, { ...named(surface), timeout: 10_000 })
    .toBeGreaterThan(0);
}

async function openFile(surface: Surface): Promise<void> {
  await page.getByRole('treeitem', { name: surface.file, exact: true }).dblClick();
  await linesPainted(surface);
  await expect.element(card).toBeVisible();
}

describe('the line you are on stays above Ask AI as its box grows and as it opens again', () => {
  test('in Markdown, visual and source, where the end key and a drag respect it too', async () => {
    layOutEveryBlock();
    const { visual, source } = SURFACES;
    await openWindow('wysiwyg', [visual.file]);
    await openFile(visual);
    getVisibleEditorForDoc(visual.file)?.commands.setContent(
      LINES.split('\n').map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
    );
    await liftsAboveAConflictFooter(visual);
    await growsAtTheEnd(visual, lineByLine);
    await reopensOverTheCaret(visual, midDocument(visual));

    await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
    await linesPainted(source);
    await growsAtTheEnd(source, allAtOnce);
    await reopensOverTheCaret(source, midDocument(source));
    await jumpsToTheEnd(source);
    await dragsOverTheLineAboveTheCard(source);
  });

  test('in a text file, near its end and at its end too, and in Mermaid', async () => {
    const { text, mermaid } = SURFACES;
    await openWindow('source', [text.file, mermaid.file]);
    await openFile(text);
    await growsAtTheEnd(text, allAtOnce);
    for (const roomBelow of [midDocument(text), () => 64, () => 0])
      await reopensOverTheCaret(text, roomBelow);

    await openFile(mermaid);
    await growsAtTheEnd(mermaid, allAtOnce);
    await reopensOverTheCaret(mermaid, midDocument(mermaid));
  });
});
