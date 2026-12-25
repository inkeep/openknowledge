import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { EditorContent, useEditor } from '@tiptap/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from './shared';
import { WikiLinkEmbedImageView } from './WikiLinkEmbedImageView';

const TARGET = 'attachments/broken.png';
const BROKEN_PNG = 'data:image/png;base64,AAAA';
const ONE_PIXEL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function WikiImageHost({
  target = TARGET,
  alias = 'Broken production wiki image',
  resolvedSrc = BROKEN_PNG,
}: {
  target?: string;
  alias?: string;
  resolvedSrc?: string;
}) {
  const editor = useEditor({
    extensions: sharedExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'wikiLinkEmbed',
              attrs: { target, alias, anchor: null, resolvedSrc },
            },
          ],
        },
      ],
    },
    immediatelyRender: true,
  });
  return <EditorContent editor={editor} />;
}

describe('WikiLinkEmbedImageView', () => {
  test('the production WikiLinkEmbed image NodeView wires the shared placeholder', async () => {
    renderWithI18n(<WikiImageHost />);

    const slot = page.getByTestId('image-slot');
    await expect.element(slot).toHaveAttribute('data-image-error-kind', 'undisplayable');
    const wrapper = slot.element().closest('[data-wiki-embed]');
    expect(wrapper).toHaveAttribute('data-target', TARGET);
    await expect
      .element(
        slot.getByRole('img', {
          name: "Image couldn't be displayed: Broken production wiki image",
        }),
      )
      .toBeVisible();
  });

  test('the production WikiLinkEmbed image NodeView displays the resolved source', async () => {
    renderWithI18n(
      <WikiImageHost
        target="attachments/missing-at-this-path.png"
        alias="Resolved wiki image"
        resolvedSrc={ONE_PIXEL_PNG}
      />,
    );

    await expect
      .poll(() => {
        const image = document.querySelector<HTMLImageElement>('img[alt="Resolved wiki image"]');
        return image?.complete && image.currentSrc === ONE_PIXEL_PNG
          ? image.naturalWidth
          : undefined;
      })
      .toBe(1);
    await expect
      .element(page.getByRole('img', { name: 'Resolved wiki image', exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByTestId('image-slot'))
      .not.toHaveAttribute('data-image-error-kind');
  });
});

test('a desktop window showing a local brain addresses a wiki image embed on its server origin', () => {
  const brainId =
    parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
    expect.unreachable('the brain id parses');
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    Reflect.deleteProperty(window, 'okDesktop');
  });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { windowKind: 'main', config: {} },
  });
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:54321',
    name: 'notes',
    folder: '/Users/someone/notes',
  });

  renderWithI18n(<WikiLinkEmbedImageView src="/attachments/photo.png" alt="Photo" />);

  expect(document.querySelector('img')?.getAttribute('src')).toBe(
    `http://127.0.0.1:54321/attachments/photo.png?openknowledge-brain-id=${brainId}`,
  );
});
