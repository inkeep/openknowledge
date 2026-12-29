import type { Editor } from '@tiptap/core';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { fence, renderDiagramPage } from './mermaid-page.test-helper';

const MINDMAP = 'mindmap\n  root((Product))\n    Design\n    Build';

function chartOf(editor: Editor): unknown {
  let chart: unknown;
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'jsxComponent') chart = node.attrs.props.chart;
  });
  return chart;
}

async function openMindmap({ canEdit = true } = {}) {
  const { editor } = await renderDiagramPage(
    `Route notes.\n\n${fence(MINDMAP)}\n\nEnd.`,
    'section { height: 590px !important }',
    undefined,
    canEdit,
  );
  await expect.element(page.getByText('Build', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Pan & zoom' })).toBeEnabled();
  return editor;
}

function controlOutsideTheCanvas() {
  const focused = document.activeElement;
  return focused?.matches('button') && !focused.closest('.ok-mermaid-svg');
}

test('a mindmap in a page grows from the toolbar and with Tab, and Tab leaves it once nothing is selected', async () => {
  const editor = await openMindmap();
  await page.getByText('Build', { exact: true }).click();
  await page.getByTitle('Add child (Tab)').click();
  await userEvent.keyboard('Tests{Enter}{Tab}Unit{Enter}');
  const grown = `${MINDMAP}\n      Tests\n        Unit`;
  await expect.poll(() => String(chartOf(editor)).trimEnd(), { timeout: 10_000 }).toBe(grown);

  await userEvent.keyboard('{Escape}{Tab}');
  expect(controlOutsideTheCanvas()).toBe(true);
  expect(String(chartOf(editor)).trimEnd()).toBe(grown);
  expect(editor.state.doc.child(0).textContent).toBe('Route notes.');
});

test('on a view-only page a mindmap has no add buttons, and Tab moves on to the next control', async () => {
  const editor = await openMindmap({ canEdit: false });
  await page.getByText('Build', { exact: true }).click();
  expect(editor.view.dom.querySelector('.mw-popover')).toBeNull();
  await userEvent.keyboard('{Tab}');
  expect(controlOutsideTheCanvas()).toBe(true);
  expect(chartOf(editor)).toBe(MINDMAP);
});
