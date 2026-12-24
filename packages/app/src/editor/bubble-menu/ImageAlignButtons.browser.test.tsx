import { act, screen } from '@testing-library/react';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from '../extensions/shared';
import { BubbleMenuBar } from './BubbleMenuBar';

const IMAGE = {
  type: 'jsxComponent',
  attrs: {
    componentName: 'CommonMarkImage',
    kind: 'element',
    attributes: [],
    props: { src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', alt: 'Floor plan' },
  },
};

function SelectedImage({ onCreated }: { onCreated: (editor: Editor) => void }) {
  const editor = useEditor({
    extensions: sharedExtensions,
    content: { type: 'doc', content: [IMAGE, { type: 'paragraph' }] },
    immediatelyRender: true,
    onCreate: ({ editor }) => {
      editor.chain().setNodeSelection(0).focus().run();
      onCreated(editor);
    },
  });
  return (
    <PageListProvider enabled={false}>
      <BubbleMenuBar editor={editor} />
      <EditorContent editor={editor} />
    </PageListProvider>
  );
}

const option = (name: string) => screen.getByRole('button', { name });

test('a selected image is aligned by a press or from the keyboard', async () => {
  const created = Promise.withResolvers<Editor>();
  await act(async () => {
    renderWithI18n(<SelectedImage onCreated={created.resolve} />);
  });
  const editor = await created.promise;
  const image = () => editor.getJSON().content?.[0]?.attrs;
  expect(await screen.findByRole('button', { name: 'Align center' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await userEvent.click(option('Align left'));
  await expect.element(option('Align left')).toHaveAttribute('aria-pressed', 'true');
  expect(editor.view.hasFocus()).toBe(true);
  expect(image()).toMatchObject({ componentName: 'img', props: { align: 'left' } });
  await userEvent.click(option('Align left'));
  expect(option('Align left')).toHaveAttribute('aria-pressed', 'true');

  option('Align left').focus();
  await userEvent.keyboard('{ArrowRight}{Enter}');
  await expect.element(option('Align center')).toHaveAttribute('aria-pressed', 'true');
  expect(option('Align left')).toHaveAttribute('aria-pressed', 'false');
});
