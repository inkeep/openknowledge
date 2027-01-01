import { Editor, EditorContent } from '@tiptap/react';
import { expect, onTestFinished, test } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { browserPoint, tapAt, tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { playAnimationsAtTheirOwnSpeed } from '../../../tests/foundation/animation-speed';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { sharedExtensions } from '../extensions/shared';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import { TableCellHandles } from './TableCellHandles';

async function openTable() {
  const editor = new Editor({
    extensions: sharedExtensions,
    content: getSharedMarkdownManager().parse(
      '| Fruit | Count | Price |\n| --- | --- | --- |\n| Pear | 4 | 8 |\n| Plum | 6 | 2 |\n',
    ),
  });
  onTestFinished(() => editor.destroy());
  renderWithI18n(
    <div className="tiptap-editor relative m-12">
      <EditorContent editor={editor} />
      <TableCellHandles editor={editor} />
    </div>,
  );
  await tapElementCenter(page.getByRole('cell', { name: '4' }).element());
  return editor;
}

async function handleBesideCell(name: string) {
  const handle = page.getByRole('button', { name });
  const cell = page.getByRole('cell', { name: '4' }).element().getBoundingClientRect();
  await expect
    .poll(() => {
      const box = handle.query()?.getBoundingClientRect() ?? new DOMRect();
      const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
      return name === 'Row options'
        ? y > cell.top && y < cell.bottom
        : x > cell.left && x < cell.right;
    })
    .toBe(true);
  return handle;
}

function tapHandleOnTheSideAwayFromItsMenu(handle: Element, name: string) {
  const { left, top, width, height } = handle.getBoundingClientRect();
  return tapAt(
    name === 'Row options'
      ? browserPoint(left + 1, top + height / 2)
      : browserPoint(left + width / 2, top + 1),
  );
}

test.each([
  ['Row options', 'Delete row', 'Pear', 'Count'],
  ['Column options', 'Delete column', 'Count', 'Pear'],
])(
  'a tap on %s opens the menu, the next one closes it, and it stays open to choose %s',
  async (name, action, removed, kept) => {
    playAnimationsAtTheirOwnSpeed();
    const editor = await openTable();
    const handle = await handleBesideCell(name);
    const item = page.getByRole('menuitem', { name: action });
    await tapElementCenter(handle.element());
    await expect.element(item).toBeVisible();
    await settleAnimations();
    await tapHandleOnTheSideAwayFromItsMenu(handle.element(), name);
    await expect.element(item).not.toBeInTheDocument();
    await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
    await tapElementCenter(handle.element());
    await settleAnimations();
    expect(handle.element().getAttribute('aria-expanded')).toBe('true');
    await expect.element(item).toBeVisible();
    await tapElementCenter(item.element());
    await expect.poll(() => editor.getText()).not.toContain(removed);
    expect(editor.getText()).toContain(kept);
  },
);

test.each([
  ['Row options', ['Fruit Count Price', 'Plum 6 2', 'Pear 4 8']],
  ['Column options', ['Fruit Price Count', 'Pear 8 4', 'Plum 2 6']],
] as const)(
  'dragging %s by touch moves the selection without opening a menu, also when another finger presses the handle',
  async (name, expected) => {
    const editor = await openTable();
    const handle = await handleBesideCell(name);
    await settleAnimations();
    const { x, y, width, height } = handle.element().getBoundingClientRect();
    const target = page.getByRole('cell', { name: '2' }).element().getBoundingClientRect();
    const onHandle = { x: x + width / 2, y: y + height / 2 };
    const end =
      name === 'Row options'
        ? { x: onHandle.x, y: target.bottom - 4 }
        : { x: target.right - 4, y: onHandle.y };
    const halfway = { x: (onHandle.x + end.x) / 2, y: (onHandle.y + end.y) / 2 };
    const besideHandle =
      name === 'Row options'
        ? { x: onHandle.x + 40, y: onHandle.y }
        : { x: onHandle.x, y: onHandle.y + 40 };
    const start = Date.now() / 1000;
    const touch = (
      type: 'touchStart' | 'touchMove' | 'touchEnd',
      finger: number,
      at: { x: number; y: number },
      elapsed: number,
    ) =>
      cdp().send('Input.dispatchTouchEvent', {
        type,
        touchPoints: [{ ...browserPoint(at.x, at.y), id: finger }],
        timestamp: start + elapsed,
      });
    await touch('touchStart', 0, onHandle, 0);
    await touch('touchMove', 0, halfway, 0.1);
    await touch('touchStart', 1, onHandle, 0.2);
    await touch('touchMove', 0, end, 0.3);
    await touch('touchMove', 1, besideHandle, 0.4);
    await touch('touchEnd', 1, besideHandle, 0.5);
    const textWhileHeld = editor.getText();
    await touch('touchEnd', 0, end, 0.6);
    expect(textWhileHeld).toMatch(/Count\s+Price\s+Pear\s+4\s+8\s+Plum/);
    await settleAnimations();
    const rows = Array.from(editor.view.dom.querySelectorAll('tr'), (row) =>
      Array.from(row.cells, (cell) => cell.textContent).join(' '),
    );
    expect(rows).toEqual(expected);
    expect(page.getByRole('menu').elements()).toHaveLength(0);
  },
);
