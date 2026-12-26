import { sharedExtensions } from '@inkeep/openknowledge-core';
import { screen } from '@testing-library/react';
import { Editor, getSchema } from '@tiptap/core';
import type { NodeViewProps } from '@tiptap/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { SelectionStatePlugin } from '../extensions/selection-state-plugin';

const pdfPage = {
  getViewport: ({ scale }: { scale: number }) => ({ width: 200 * scale, height: 300 * scale }),
  render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
};

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.mjs' },
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 2,
      getPage: async () => pdfPage,
      loadingTask: { destroy: async () => undefined },
    }),
    destroyed: false,
    destroy: async () => undefined,
  }),
}));

const { PdfViewer } = await import('./Pdf.tsx');
const { JsxComponentView } = await import('../extensions/JsxComponentView.tsx');
await import('pdfjs-dist');

withAppStylesheet();

const layoutButton = () => screen.findByRole('button', { name: 'Layout options' });

test('a layout is chosen from the keyboard, and focus comes back to the button', async () => {
  renderWithI18n(<PdfViewer url="/docs/report.pdf" title="report.pdf" fileName="report.pdf" />);
  const button = await layoutButton();
  button.focus();

  await userEvent.keyboard('{Enter}');
  await expect.element(screen.getByRole('menuitemradio', { name: 'Fit width' })).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}');

  await expect.element(button).toHaveFocus();
  await expect
    .poll(
      () =>
        screen.getByLabelText('Page 2').getBoundingClientRect().left -
        screen.getByLabelText('Page 1').getBoundingClientRect().right,
    )
    .toBeGreaterThan(0);

  await userEvent.keyboard('{Enter}');
  await expect
    .element(screen.getByRole('menuitemradio', { name: 'Two-page (odd)' }))
    .toHaveAttribute('aria-checked', 'true');
  await userEvent.keyboard('{Escape}');
  await expect.element(button).toHaveFocus();
});

test('choosing the layout already in use takes a zoomed page back to it', async () => {
  renderWithI18n(<PdfViewer url="/docs/report.pdf" title="report.pdf" fileName="report.pdf" />);
  const button = await layoutButton();
  await userEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  expect(screen.getByText('125%')).toBeTruthy();

  await userEvent.click(button);
  await userEvent.click(page.getByRole('menuitemradio', { name: 'Fit width' }));

  expect(screen.getByText('100%')).toBeTruthy();
});

test('a page number and Enter bring that page into view', async () => {
  renderWithI18n(<PdfViewer url="/docs/report.pdf" title="report.pdf" fileName="report.pdf" />);
  await layoutButton();
  const secondPage = page.getByLabelText('Page 2');
  await expect.element(page.getByLabelText('Page 1')).toBeInViewport();
  await expect.element(secondPage).not.toBeInViewport();

  await userEvent.fill(page.getByRole('textbox', { name: 'Page number' }), '2');
  await userEvent.keyboard('{Enter}');

  await expect.element(secondPage).toBeInViewport();
});

test('choosing a layout in a selected PDF block leaves its Properties closed', async () => {
  const src = 'https://files.example.com/report.pdf';
  const { nodes } = getSchema(sharedExtensions);
  const node = nodes.jsxComponent.create({
    componentName: 'Pdf',
    kind: 'element',
    attributes: [{ type: 'mdxJsxAttribute', name: 'src', value: src }],
    props: { src },
  });
  const editor = new Editor({
    extensions: [...sharedExtensions, SelectionStatePlugin],
    content: nodes.doc.create(null, [node]).toJSON(),
  });
  onTestFinished(() => editor.destroy());
  expect(editor.commands.setNodeSelection(0)).toBe(true);
  const props = {
    editor,
    node,
    getPos: () => 0,
    selected: true,
    extension: { options: {} },
  } as unknown as NodeViewProps;
  renderWithI18n(<JsxComponentView {...props} />);
  const button = await layoutButton();
  button.focus();

  await userEvent.keyboard('{Enter}');
  await expect.element(screen.getByRole('menuitemradio', { name: 'Fit width' })).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}{Enter}');

  await expect.element(button).toHaveFocus();
  expect(screen.queryByText('PDF Properties')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'PDF properties' }));
  expect(await screen.findByText('PDF Properties')).toBeVisible();
});
