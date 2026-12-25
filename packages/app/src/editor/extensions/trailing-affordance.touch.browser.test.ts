import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { buildPageEditor, savedMarkdown, showOnPage } from '../page-editor.test-helper';

const TABLE = '| a | b |\n| - | - |\n| one | two |';

test('on a phone the "+" is inside the page without a hover, stays, and a tap on it starts a line', async () => {
  await page.viewport(390, 780);
  onTestFinished(() => page.viewport(414, 896));
  const { editor } = buildPageEditor(TABLE);
  await showOnPage(editor);
  const glyph = () => {
    const found = editor.view.dom.querySelector<HTMLElement>('.ok-trailing-affordance-plus');
    if (found === null) throw new Error('the page shows no "+"');
    return found;
  };

  await expect.poll(glyph).toBeInViewport({ ratio: 1 });
  const { left } = editor.view.dom.getBoundingClientRect();
  expect(glyph().getBoundingClientRect().left).toBeGreaterThanOrEqual(left);

  for (const type of ['mousemove', 'mouseleave']) {
    editor.view.dom.dispatchEvent(
      new MouseEvent(type, { bubbles: true, clientX: 100, clientY: 5 }),
    );
  }
  await expect.poll(glyph).toBeInViewport({ ratio: 1 });

  await tapElementCenter(glyph());
  await userEvent.keyboard('Next');
  await expect.poll(() => savedMarkdown(editor)).toBe(`${TABLE}\n\nNext\n`);

  editor.commands.deleteNode('paragraph');
  await expect.poll(() => savedMarkdown(editor)).toBe(`${TABLE}\n`);
  await expect.poll(glyph).toBeInViewport({ ratio: 1 });
});
