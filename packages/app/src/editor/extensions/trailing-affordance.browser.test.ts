import type { Editor } from '@tiptap/core';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { publishAskComposerHeight } from '../ask-composer-inset';
import { OPT_OUT_ATTR } from '../clipboard/index.ts';
import {
  boxOfLastBlock,
  buildPageEditor,
  nextFrame,
  savedMarkdown,
  showOnPage,
} from '../page-editor.test-helper';

const CODE = '```js\nx\n```';
const QUOTE = '> Quoted words';
const TABLE = '| a | b |\n| - | - |\n| one | two |';
const COMPOSER_PX = 120;

const plusOn =
  ({ view }: Editor) =>
  () =>
    view.dom.querySelector<HTMLElement>('.ok-trailing-affordance-plus');

async function openPage(markdown: string) {
  const { editor } = buildPageEditor(markdown);
  return { editor, pane: await showOnPage(editor) };
}

function coverPageEndWithComposer(): void {
  publishAskComposerHeight(COMPOSER_PX);
  onTestFinished(() => publishAskComposerHeight(null));
}

function pointBelow(editor: Editor) {
  const { left, bottom } = boxOfLastBlock(editor);
  return { x: left + 80, y: bottom + 12 };
}

test('a click between the last block of a long page and the Ask AI card starts a line there, and typing goes into it', async () => {
  coverPageEndWithComposer();
  const lines = Array.from({ length: 60 }, (_, index) => `Line ${index}`);
  const { editor, pane } = await openPage([...lines, CODE].join('\n\n'));
  await expect
    .poll(async () => {
      pane.scrollTop = pane.scrollHeight;
      const drawnAt = boxOfLastBlock(editor).bottom;
      await nextFrame();
      await nextFrame();
      return boxOfLastBlock(editor).bottom - drawnAt;
    })
    .toBe(0);
  const top = boxOfLastBlock(editor).bottom;
  const cardTop = pane.getBoundingClientRect().bottom - COMPOSER_PX;
  expect(cardTop).toBeGreaterThan(top);

  await commands.mouse([{ to: { x: 200, y: (top + cardTop) / 2 } }, 'down', 'up']);
  await userEvent.keyboard('Next');

  await expect.poll(() => savedMarkdown(editor).split('Line 59')[1]).toBe(`\n\n${CODE}\n\nNext\n`);
});

test('a "+" marks the place while the pointer is below the last block, and clicking it starts the line', async () => {
  const { editor } = await openPage(QUOTE);
  const plus = plusOn(editor);
  const below = pointBelow(editor);
  await expect.poll(plus).toBeNull();

  await commands.mouse([{ to: below }]);
  await expect.poll(plus).toBeVisible();
  const hint = plus()?.parentElement;
  expect(hint).toHaveAttribute('aria-hidden', 'true');
  expect(hint).toHaveAttribute('contenteditable', 'false');
  expect(hint).toHaveAttribute(OPT_OUT_ATTR, 'true');

  await commands.mouse([{ to: { x: below.x, y: boxOfLastBlock(editor).top + 4 } }]);
  await expect.poll(plus).toBeNull();
  await commands.mouse([{ to: below }]);
  await expect.poll(plus).toBeVisible();
  await commands.mouse([
    { to: { x: editor.view.dom.getBoundingClientRect().right + 4, y: below.y } },
  ]);
  await expect.poll(plus).toBeNull();

  await commands.mouse([{ to: below }]);
  const glyph = plus();
  assert(glyph);
  await userEvent.click(glyph);
  await expect.poll(plus).toBeNull();
  await userEvent.keyboard('Next');
  await expect.poll(() => savedMarkdown(editor)).toBe(`${QUOTE}\n\nNext\n`);
});

test('a drag that starts below the last block selects the text it passes', async () => {
  const { editor } = await openPage(QUOTE);
  const { left, top } = boxOfLastBlock(editor);

  await commands.mouse([
    { to: pointBelow(editor) },
    'down',
    { to: { x: left + 20, y: top + 4 }, steps: 6 },
    'up',
  ]);

  const { from, to } = editor.state.selection;
  expect(editor.state.doc.textBetween(from, to)).toBe('Quoted words');
  expect(savedMarkdown(editor)).toBe(`${QUOTE}\n`);
});

type Press = readonly ['pointerdown' | 'pointerup' | 'pointercancel', PointerEventInit];

function play(editor: Editor, presses: readonly Press[]): void {
  for (const [type, init] of presses) {
    editor.view.dom.dispatchEvent(
      new PointerEvent(type, { pointerId: 1, bubbles: true, cancelable: true, ...init }),
    );
  }
}

test('no other press starts a line', async () => {
  coverPageEndWithComposer();
  const { editor } = await openPage(QUOTE);
  const { x, y } = pointBelow(editor);
  const inZone = (init: PointerEventInit = {}) => {
    const { x: clientX, y: clientY } = pointBelow(editor);
    return { clientX, clientY, ...init };
  };
  const at = (clientX: number, clientY: number, init: PointerEventInit = {}) => ({
    clientX,
    clientY,
    ...init,
  });
  const click = (init: PointerEventInit): Press[] => [
    ['pointerdown', init],
    ['pointerup', init],
  ];
  const { bottom: edge } = boxOfLastBlock(editor);
  const { left, right, bottom } = editor.view.dom.getBoundingClientRect();
  const started: string[] = [];
  const tryPresses = (presses: Readonly<Record<string, readonly Press[]>>) => {
    for (const [name, press] of Object.entries(presses)) {
      const before = editor.state.doc;
      play(editor, press);
      if (editor.state.doc.eq(before)) continue;
      started.push(name);
      editor.commands.undo();
    }
  };

  tryPresses({
    'a drag to the side': [
      ['pointerdown', at(x, y)],
      ['pointerup', at(x + 60, y)],
    ],
    'a drag straight up': [
      ['pointerdown', at(x, y)],
      ['pointerup', at(x, edge + 1)],
    ],
    'a cancelled touch': [
      ['pointerdown', at(x, y)],
      ['pointercancel', at(x, y)],
      ['pointerup', at(x, y)],
    ],
    'a press begun on the last block': [
      ['pointerdown', at(x, edge - 1)],
      ['pointerup', at(x, edge + 1)],
    ],
    'the second of two fingers': [
      ['pointerdown', at(x, y)],
      ['pointerdown', at(x, y, { pointerId: 2 })],
      ['pointerup', at(x, y, { pointerId: 2 })],
      ['pointercancel', at(x, y)],
    ],
    'a right click': click(at(x, y, { button: 2 })),
    'a Control-click': click(at(x, y, { ctrlKey: true })),
    'a click on the last block': click(at(x, edge - 4)),
    'a click left of the page': click(at(left - 4, y)),
    'a click right of the page': click(at(right + 4, y)),
    'a click under the Ask AI card': click(at(x, bottom - COMPOSER_PX / 2)),
  });
  editor.commands.selectAll();
  tryPresses({ 'a click that ends a selection': click(at(x, y)) });
  editor.commands.setTextSelection(3);
  editor.setEditable(false);
  tryPresses({ 'a click on a read-only page': click(inZone()) });
  expect(started).toEqual([]);

  editor.setEditable(true);
  play(editor, [
    ['pointerdown', inZone()],
    ['pointerdown', inZone({ pointerId: 2 })],
    ['pointercancel', inZone({ pointerId: 2 })],
    ['pointerup', inZone()],
  ]);
  expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
  const withLine = editor.state.doc;
  play(editor, click(inZone()));
  expect(editor.state.doc.eq(withLine)).toBe(true);
});

test('the "+" stays up while a finger is the pointer, and only on a page that can be edited', async () => {
  const listeners = new Set<() => void>();
  const finger = {
    matches: false,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  };
  const matchMedia = window.matchMedia.bind(window);
  const spy = vi
    .spyOn(window, 'matchMedia')
    .mockImplementation((query) =>
      query === '(pointer: coarse)' ? (finger as unknown as MediaQueryList) : matchMedia(query),
    );
  onTestFinished(() => spy.mockRestore());
  const { editor } = await openPage('## Plans');
  const plus = plusOn(editor);
  await expect.poll(plus).toBeNull();

  finger.matches = true;
  for (const listener of listeners) listener();
  await expect.poll(plus).toBeVisible();
  editor.setEditable(false);
  await expect.poll(plus).toBeNull();
  editor.setEditable(true);
  await expect.poll(plus).toBeVisible();

  expect(listeners.size).toBeGreaterThan(0);
  editor.destroy();
  expect(listeners.size).toBe(0);
});

test('the caret below a last table can be seen on a dark page', async () => {
  document.documentElement.classList.add('dark');
  onTestFinished(() => document.documentElement.classList.remove('dark'));
  const { editor } = await openPage(TABLE);
  editor.commands.focus('end');

  await userEvent.keyboard('{ArrowDown}');
  const caret = editor.view.dom.querySelector('.ProseMirror-gapcursor');
  assert(caret);

  const probe = document.createElement('i');
  probe.style.color = 'var(--foreground)';
  caret.append(probe);
  const text = getComputedStyle(probe).color;
  probe.remove();
  assert.notEqual(text, 'rgb(0, 0, 0)');
  expect(getComputedStyle(caret, '::after').borderTopColor).toBe(text);
});
