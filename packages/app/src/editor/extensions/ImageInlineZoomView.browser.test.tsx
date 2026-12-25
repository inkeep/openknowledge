import { useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { imageRequestsDuring } from '../../../tests/foundation/image-requests.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { EditorContent } from '../EditorContent';
import { setEditorPath } from './doc-context';
import { ImageInlineZoom } from './image-inline-zoom';

const extensions = [StarterKit, ImageInlineZoom.configure({ inline: true })];

function InlineImageEditor({ src, pane }: { src: string; pane: string }) {
  const editor = useEditor({
    extensions,
    immediatelyRender: true,
    onCreate: ({ editor }) => {
      setEditorPath(editor, 'journal/today');
      editor.commands.setContent({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'image', attrs: { src, alt: 'Plan' } }] }],
      });
    },
  });
  return <EditorContent key={pane} editor={editor} />;
}

test('an inline image asks only for the resolved address when another pane takes the editor over', async () => {
  const written = './assets/taken-over.svg';
  const shown = '/journal/assets/taken-over.svg';
  const image = page.getByRole('img', { name: 'Plan' });

  const requested = await imageRequestsDuring({ written, shown }, async () => {
    const { rerender } = renderWithI18n(<InlineImageEditor src={written} pane="first" />);
    await expect.element(image).toHaveProperty('naturalWidth', 8);
    rerender(<InlineImageEditor src={written} pane="second" />);
    await expect.element(image).toHaveProperty('naturalWidth', 8);
  });

  expect(requested).toEqual([shown]);
});
