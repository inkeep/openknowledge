import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { EditorContent, useEditor } from '@tiptap/react';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from '../extensions/shared';
import { TableCellHandles } from './TableCellHandles';

const MARKDOWN = '# Table layer\n\n| A | B |\n| - | - |\n| 1 | 2 |\n';

function Page() {
  const editor = useEditor({
    extensions: sharedExtensions,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(MARKDOWN) as object,
    immediatelyRender: true,
  });
  return (
    <div style={{ height: 600 }}>
      <div className="tiptap-editor h-full">
        <TableCellHandles editor={editor} />
        <EditorContent editor={editor} className="tiptap-editor-portal-content h-full" />
      </div>
    </div>
  );
}

test('the row and column options that appear in a clicked cell move nothing on the page', async () => {
  await page.viewport(1000, 700);
  renderWithI18n(<Page />);
  const heading = page.getByRole('heading', { name: 'Table layer' });
  await expect.element(heading).toBeVisible();
  const { x, y } = heading.element().getBoundingClientRect();

  await userEvent.click(page.getByRole('cell', { name: '1' }));

  await expect.element(page.getByRole('button', { name: 'Row options' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Column options' })).toBeVisible();
  expect(heading.element().getBoundingClientRect()).toMatchObject({ x, y });
});
