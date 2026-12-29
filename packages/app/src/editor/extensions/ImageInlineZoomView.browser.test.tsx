import { type Editor, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { imageRequestsDuring } from '../../../tests/foundation/image-requests.test-helper';
import {
  dragPressedBlockTo,
  pressPointerOn,
} from '../../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { markdown, mountClipboardEditor } from '../clipboard/clipboard-editor.test-helper';
import { EditorContent } from '../EditorContent';
import { admitAssetUpload, uploadAndInsert } from '../image-upload/index.ts';
import { layOutEveryBlock } from '../lay-out-every-block.test-helper';
import { setEditorPath } from './doc-context';
import { ImageInlineZoom } from './image-inline-zoom';

vi.mock(import('../image-upload/index.ts'), { spy: true });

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

interface Offer {
  readonly types: readonly string[];
  readonly files: number;
  readonly text: string;
}

async function shownMap(): Promise<Element> {
  const picture = page.getByRole('img', { name: 'Map' });
  await expect.element(picture).toHaveProperty('naturalWidth', 8);
  await expect.poll(() => picture.element().getBoundingClientRect().width).toBe(8);
  await expect.element(page.getByRole('status', { name: 'Loading image' })).not.toBeInTheDocument();
  return picture.element();
}

async function dragToTheEndOf(target: Editor, image: Element): Promise<Offer | undefined> {
  let offer: Offer | undefined;
  document.addEventListener(
    'dragstart',
    ({ dataTransfer }) => {
      if (!dataTransfer) return;
      const { types, files } = dataTransfer;
      const text = types.map((type) => dataTransfer.getData(type)).join('\n');
      offer = { types: [...types], files: files.length, text };
    },
    { once: true },
  );
  const box = image.getBoundingClientRect();
  const end = target.view.coordsAtPos(target.state.doc.content.size - 1);
  await pressPointerOn(image);
  await dragPressedBlockTo(
    { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 },
    { clientX: end.left + 1, clientY: (end.top + end.bottom) / 2 },
  );
  return offer;
}

const MAP = { written: 'map.svg', shown: '/journal/map.svg' };
const HIDDEN_MAP = '%%\n\nSee ![Map](map.svg) here.\n\n%%';

test.each([
  ['a sentence', 'See ![Map](map.svg) here.', 'See  here.'],
  ['a hidden note', HIDDEN_MAP, '%%\n\nSee  here.\n\n%%'],
])(
  'dragging an inline picture from %s moves it with its relative address',
  async (where, before, after) => {
    layOutEveryBlock();
    await imageRequestsDuring(MAP, async () => {
      const editor = await mountClipboardEditor(`${before}\n\nAfter\n`, 'journal/today');
      const offer = await dragToTheEndOf(editor, await shownMap());
      if (where === 'a hidden note') expect(offer?.types).toEqual([]);
      expect(markdown.serialize(editor.getJSON())).toBe(`${after}\n\nAfter![Map](map.svg)\n`);
    });
  },
);

test('a picture in a hidden note offers nothing of itself from a page that can only be read', async () => {
  await imageRequestsDuring(MAP, async () => {
    const editor = await mountClipboardEditor(`${HIDDEN_MAP}\n\nAfter\n`, 'journal/today');
    editor.setEditable(false);
    const offer = await dragToTheEndOf(editor, await shownMap());
    expect(offer?.files).toBe(0);
    expect(offer?.text).not.toContain('map.svg');
  });
});

test('an inline picture dragged into another page is uploaded there and stays in its own', async () => {
  vi.mocked(admitAssetUpload).mockReturnValueOnce(true);
  vi.mocked(uploadAndInsert).mockResolvedValueOnce(undefined);
  await imageRequestsDuring(MAP, async () => {
    const today = await mountClipboardEditor('See ![Map](map.svg) here.', 'journal/today');
    const other = await mountClipboardEditor('Plan', 'trips/plan');
    await dragToTheEndOf(other, await shownMap());
    // UPSTREAM(@tiptap/core@3.30.5): 10 ms after a drop it deletes what is selected in the page the drag came from.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(markdown.serialize(today.getJSON())).toBe('See ![Map](map.svg) here.\n');
    expect(markdown.serialize(other.getJSON())).toBe('Plan\n');
    expect(uploadAndInsert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'map.svg' }),
      other,
      'Plan'.length + 1,
      { entry: 'drop', batch: expect.any(Symbol) },
    );
    const [file] = vi.mocked(uploadAndInsert).mock.lastCall ?? [];
    expect(await file?.text()).toContain('<svg');
  });
});
