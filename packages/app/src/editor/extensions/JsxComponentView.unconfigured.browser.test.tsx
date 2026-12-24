import { act, screen } from '@testing-library/react';
import { EditorContent, useEditor } from '@tiptap/react';
import { expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { sharedExtensions } from './shared';

withAppStylesheet();

function UnconfiguredEmbed() {
  const editor = useEditor({
    extensions: sharedExtensions,
    content: {
      type: 'doc',
      content: [
        { type: 'jsxComponent', attrs: { componentName: 'Embed', kind: 'element', props: {} } },
        { type: 'paragraph' },
      ],
    },
    immediatelyRender: true,
  });
  return (
    <div className="p-10">
      <EditorContent editor={editor} />
    </div>
  );
}

test('a component still to be set up shows only its properties button, whatever the language', async () => {
  onTestFinished(() => act(() => dynamicActivate('en')));
  await act(() => dynamicActivate('es'));
  await act(async () => {
    renderWithI18n(<UnconfiguredEmbed />);
  });
  await userEvent.hover(document.body, { position: { x: 2, y: 2 } });

  await expect.element(screen.getByRole('button', { name: /^Propiedades/ })).toBeVisible();
  expect(screen.queryByRole('button', { name: /^Eliminar/ })).toBeNull();
});
