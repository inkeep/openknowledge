import { assert, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { layOutEveryBlock } from '../lay-out-every-block.test-helper';
import { buildPageEditor, nextFrame, showOnPage } from '../page-editor.test-helper';

test('a list that begins at 1999 is drawn with every digit of its numbers, and one that begins at 1 is skipped out of sight', async () => {
  const { editor } = buildPageEditor(
    '1. Pack\n2. Go\n\nTimeline\n\n1999. Founded\n2000. Moved\n\nToday',
  );
  await showOnPage(editor);
  const { dom } = editor.view;
  const [steps, years] = dom.querySelectorAll('ol');
  assert(steps && years);
  const drawn = () => page.screenshot({ element: dom, scale: 'css', save: false });
  const contentVisibility = (element: Element) => getComputedStyle(element).contentVisibility;

  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  dom.blur();
  await expect.poll(() => contentVisibility(steps)).toBe('auto');
  const asRead = await drawn();

  layOutEveryBlock();
  await expect.poll(() => [steps, years].map(contentVisibility)).toEqual(['visible', 'visible']);
  await nextFrame();
  await nextFrame();
  const withNothingSkipped = await drawn();

  expect(asRead === withNothingSkipped, 'the page looks the same').toBe(true);
});
