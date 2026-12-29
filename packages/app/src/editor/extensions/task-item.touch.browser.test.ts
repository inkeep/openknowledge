import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import { cdp, commands, page } from 'vitest/browser';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { sharedExtensions } from './shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

test('a tap beside or below the box of a to-do ticks that one', async () => {
  const stylesheet = document.head.appendChild(document.createElement('style'));
  stylesheet.textContent = await commands.buildAppStylesheet();
  const host = document.body.appendChild(document.createElement('div'));
  host.style.padding = '1rem';
  const editor = new Editor({ element: host, extensions: sharedExtensions });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    stylesheet.remove();
  });
  editor.commands.setContent(markdown.parse('- [ ] Tickets\n- [ ] Lunch\n- [ ] Tide\n'));

  const tapFromBoxOf = async (name: string, right: number, down: number) => {
    const box = page.getByRole('checkbox', { name }).element().getBoundingClientRect();
    const point = browserPoint(box.left + box.width / 2 + right, box.top + box.height / 2 + down);
    await cdp().send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const ticked = () => markdown.serialize(editor.getJSON());

  await tapFromBoxOf('Lunch', 12, 0);
  await expect.poll(ticked).toBe('- [ ] Tickets\n- [x] Lunch\n- [ ] Tide\n');
  await tapFromBoxOf('Tickets', -14, 12);
  await expect.poll(ticked).toBe('- [x] Tickets\n- [x] Lunch\n- [ ] Tide\n');
  await tapFromBoxOf('Tide', 0, -12);
  await expect.poll(ticked).toBe('- [x] Tickets\n- [x] Lunch\n- [x] Tide\n');
});
