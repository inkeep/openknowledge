import { Editor, EditorContent } from '@tiptap/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from './shared';

afterEach(() => {
  __resetServerCapabilitiesStoreForTests();
});

test('a brain that keeps no list of tags still lets you type one, without asking it for the list', async () => {
  setAdvertisedServerCapabilities({ linkGraph: false });
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  });
  onTestFinished(() => editor.destroy());
  renderWithI18n(<EditorContent editor={editor} />);

  await userEvent.click(editor.view.dom);
  await userEvent.keyboard('#pilot');
  await expect.element(page.getByRole('option', { selected: true })).toBeVisible();
  await expect
    .element(page.getByText("Couldn't load tags", { exact: false }))
    .not.toBeInTheDocument();
  await userEvent.keyboard('{Enter}');

  expect(editor.state.doc.firstChild?.firstChild?.attrs.value).toBe('pilot');
});
