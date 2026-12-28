import { act, screen } from '@testing-library/react';
import { EditorContent, type JSONContent, useEditor } from '@tiptap/react';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { sharedExtensions } from './shared';

withAppStylesheet();

interface Block {
  readonly componentName: string;
  readonly props: Readonly<Record<string, unknown>>;
}

const PICTURE = {
  src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
  alt: 'Plan',
  width: 320,
  height: 180,
};

function PageWith({ blocks, inline = [] }: { blocks: readonly Block[]; inline?: JSONContent[] }) {
  const editor = useEditor({
    extensions: sharedExtensions,
    content: {
      type: 'doc',
      content: [
        ...blocks.map((attrs) => ({ type: 'jsxComponent', attrs: { ...attrs, kind: 'element' } })),
        { type: 'paragraph', content: inline },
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

async function openImageSettings() {
  await userEvent.hover(page.getByTestId('image-slot'));
  await userEvent.click(page.getByRole('button', { name: 'Image properties' }));
}

test('a component still to be set up shows only its properties button, whatever the language', async () => {
  onTestFinished(() => act(() => dynamicActivate('en')));
  await act(() => dynamicActivate('es'));
  await act(async () => {
    renderWithI18n(<PageWith blocks={[{ componentName: 'Embed', props: {} }]} />);
  });
  await userEvent.hover(document.body, { position: { x: 2, y: 2 } });

  await expect.element(screen.getByRole('button', { name: /^Propiedades/ })).toBeVisible();
  expect(screen.queryByRole('button', { name: /^Eliminar/ })).toBeNull();
});

test('an empty block asks for its content in the chosen language, also when that changes while the page is open', async () => {
  const blocks = [
    { componentName: 'img', props: { src: '' }, asks: 'Add an image' },
    { componentName: 'CommonMarkImage', props: { src: '' }, asks: 'Add an image' },
    { componentName: 'video', props: { src: '' }, asks: 'Add a video' },
    { componentName: 'audio', props: { src: '' }, asks: 'Add audio' },
    { componentName: 'Pdf', props: { src: '' }, asks: 'Add a PDF' },
    { componentName: 'File', props: { src: '' }, asks: 'Add a file' },
    { componentName: 'Embed', props: { src: '' }, asks: 'Embed a URL' },
    { componentName: 'DollarMath', props: { formula: '' }, asks: 'Add math' },
    { componentName: 'MermaidFence', props: { chart: '' }, asks: 'Add a Mermaid diagram' },
    { componentName: 'Mirror', props: { src: '' }, asks: 'Add a mirror' },
    { componentName: 'Excalidraw', props: { src: '' }, asks: 'Add an Excalidraw board' },
  ];
  const english = blocks.map(({ asks }) => asks);
  const asked = () =>
    Array.from(
      document.querySelectorAll('[data-descriptor-placeholder]'),
      (box) => box.textContent,
    );
  onTestFinished(() => act(() => dynamicActivate('en')));
  await act(() => dynamicActivate('en'));
  await act(async () => {
    renderWithI18n(
      <PageWith blocks={blocks.map(({ componentName, props }) => ({ componentName, props }))} />,
    );
  });
  await expect.poll(asked).toEqual(english);

  await act(() => dynamicActivate('es'));

  await expect.poll(() => asked().filter((words, index) => words === english[index])).toEqual([]);
  expect(asked()).toHaveLength(english.length);
});

test('the buttons and settings of a block name it in the chosen language, also when that changes while they are open', async () => {
  onTestFinished(() => act(() => dynamicActivate('en')));
  await act(() => dynamicActivate('en'));
  await act(async () => {
    renderWithI18n(<PageWith blocks={[{ componentName: 'img', props: PICTURE }]} />);
  });
  await openImageSettings();
  const settings = (name: string) => page.getByRole('dialog', { name });
  await expect.element(settings('Image Properties').getByLabelText('Src')).toBeVisible();

  await act(() => dynamicActivate('es'));

  await expect.element(settings('Propiedades de Imagen').getByLabelText('Origen')).toBeVisible();
  const button = (name: string) => page.getByRole('button', { name, includeHidden: true });
  await expect.element(button('Propiedades de Imagen')).toBeInTheDocument();
  await expect.element(button('Eliminar Imagen')).toBeInTheDocument();
});

test('the settings of an image inside a line name it in the chosen language, also when that changes while they are open', async () => {
  onTestFinished(() => act(() => dynamicActivate('en')));
  await act(() => dynamicActivate('en'));
  const image = { type: 'jsxInline', attrs: { componentName: 'img', props: PICTURE } };
  await act(async () => {
    renderWithI18n(<PageWith blocks={[]} inline={[{ type: 'text', text: 'See ' }, image]} />);
  });
  await openImageSettings();
  await expect.element(page.getByRole('dialog', { name: 'Image Properties' })).toBeVisible();

  await act(() => dynamicActivate('es'));

  await expect.element(page.getByRole('dialog', { name: 'Propiedades de Imagen' })).toBeVisible();
  await expect
    .element(page.getByRole('button', { name: 'Propiedades de Imagen', includeHidden: true }))
    .toBeInTheDocument();
});
