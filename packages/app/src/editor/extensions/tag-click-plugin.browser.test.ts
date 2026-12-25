import { Tag } from '@inkeep/openknowledge-core/extensions/tag';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { subscribeToTagClicks, TagClickPlugin } from './tag-click-plugin';

test('clicking a tag in the page asks for that tag, and the address stays', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [StarterKit, Tag, TagClickPlugin],
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Body with ' },
            { type: 'tag', attrs: { value: 'orchard/apple' } },
          ],
        },
      ],
    },
  });
  const asked = vi.fn();
  const stopHearing = subscribeToTagClicks(asked);
  onTestFinished(() => {
    stopHearing();
    editor.destroy();
    host.remove();
  });
  const address = window.location.href;

  await page.getByText('#orchard/apple').click();

  expect(asked).toHaveBeenCalledExactlyOnceWith('orchard/apple');
  expect(window.location.href).toBe(address);
});
