import { type Content, Editor, EditorContent, type Extensions } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { dragPointer } from '../../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { DOCUMENT_SCROLL_HOST_CLASS } from '../document-scrollports';
import { sharedExtensions } from '../extensions/shared';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import { BubbleMenuBar } from './BubbleMenuBar';
import { placedByTiptap } from './placed-by-tiptap.test-helper';

const SCREEN_HEIGHT = 860;

const word = page.getByText('Apricots');
const bar = page.getByRole('toolbar', { name: 'Selection' });

async function openPage(
  content: Content = '<p>Apricots</p>',
  extensions: Extensions = [StarterKit],
): Promise<Editor> {
  await page.viewport(412, SCREEN_HEIGHT);
  const editor = new Editor({ extensions, content });
  onTestFinished(() => editor.destroy());
  renderWithI18n(
    <PageListProvider enabled={false}>
      <div className={DOCUMENT_SCROLL_HOST_CLASS} style={{ height: '100vh', overflow: 'auto' }}>
        <div style={{ paddingTop: 320, textAlign: 'center' }}>
          <EditorContent editor={editor} />
        </div>
      </div>
      <BubbleMenuBar editor={editor} />
    </PageListProvider>,
  );
  return editor;
}

async function selectByTouch(editor: Editor): Promise<void> {
  await tapElementCenter(word.element());
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
  editor.commands.setTextSelection({ from: 1, to: 9 });
  await expect.element(bar).toBeVisible();
}

async function selectByMouse(): Promise<void> {
  const { left, right, top, height } = word.element().getBoundingClientRect();
  const clientY = top + height / 2;
  await dragPointer({ clientX: left + 1, clientY }, { clientX: right - 1, clientY });
  await expect.element(bar).toBeVisible();
}

const gapBelowWord = (at: DOMRect) => at.top - word.element().getBoundingClientRect().bottom;

test('the toolbar clears touch selection handles below the word and stays above a mouse selection', async () => {
  const editor = await openPage();
  await selectByTouch(editor);
  const line = editor.view.coordsAtPos(1);
  await expect
    .poll(() => bar.element().getBoundingClientRect().top - line.bottom)
    .toBeGreaterThanOrEqual(24);

  await word.click();
  await expect.element(bar).not.toBeInTheDocument();
  await selectByMouse();
  await expect.poll(() => bar.element().getBoundingClientRect().bottom).toBeLessThan(line.top);
});

test('the toolbar keeps its side for as long as the same words stay selected', async () => {
  const editor = await openPage();
  await selectByTouch(editor);
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  expect(editor.isActive('bold')).toBe(true);
  expect(gapBelowWord(await placedByTiptap(editor, bar))).toBeGreaterThanOrEqual(24);

  await word.click();
  await expect.element(bar).not.toBeInTheDocument();
  await selectByMouse();
  await tapElementCenter(bar.getByRole('button', { name: 'Bold' }).element());
  await expect.poll(() => editor.isActive('bold')).toBe(false);
  expect(gapBelowWord(await placedByTiptap(editor, bar))).toBeLessThan(0);
});

test('near the lower edge the toolbar does not move when the editor places it again', async () => {
  const editor = await openPage();
  await selectByTouch(editor);
  const { height } = bar.element().getBoundingClientRect();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(bar).not.toBeInTheDocument();

  const { bottom } = word.element().getBoundingClientRect();
  const column = editor.view.dom.parentElement?.parentElement;
  if (!column) throw new Error('The editor has no column');
  column.style.paddingTop = `${320 + SCREEN_HEIGHT - height - 16 - bottom}px`;
  await selectByTouch(editor);
  const placed = bar.element().getBoundingClientRect();

  expect(Math.abs((await placedByTiptap(editor, bar)).top - placed.top)).toBeLessThanOrEqual(1);
});

test('the toolbar stands above words of a link selected by touch, whose own panel is below', async () => {
  const editor = await openPage(
    getSharedMarkdownManager().parse('Apricots\n\n[Roadmap plans](https://example.com)'),
    sharedExtensions,
  );
  await tapElementCenter(word.element());
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
  const start = editor.state.doc.child(0).nodeSize + 1;
  editor.commands.setTextSelection({ from: start, to: start + 'Roadmap'.length });
  await expect.element(bar).toBeVisible();

  const { bottom } = await placedByTiptap(editor, bar);
  expect(bottom).toBeLessThanOrEqual(editor.view.coordsAtPos(start).top);
});

test('the toolbar stands below a passage selected by touch that has a link further on', async () => {
  const editor = await openPage(
    getSharedMarkdownManager().parse('Apricots\n\nSee [Roadmap plans](https://example.com) today'),
    sharedExtensions,
  );
  await tapElementCenter(word.element());
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
  const start = editor.state.doc.child(0).nodeSize + 1;
  const end = start + 'See Roadmap plans today'.length;
  editor.commands.setTextSelection({ from: start, to: end });
  await expect.element(bar).toBeVisible();

  const { top } = await placedByTiptap(editor, bar);
  expect(top - editor.view.coordsAtPos(end).bottom).toBeGreaterThanOrEqual(24);
});

test('the toolbar stands above a page link selected by touch, whose own panel is below', async () => {
  const editor = await openPage(
    getSharedMarkdownManager().parse('Apricots\n\n[[Roadmap 2024]]'),
    sharedExtensions,
  );
  await selectByTouch(editor);
  let link = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'wikiLink') link = pos;
  });

  editor.commands.setNodeSelection(link);

  const chip = page.getByRole('button', { name: 'Wiki link: Roadmap 2024' });
  await expect
    .poll(async () => {
      const { bottom } = await placedByTiptap(editor, bar);
      return chip.element().getBoundingClientRect().top - bottom;
    })
    .toBeGreaterThanOrEqual(0);
});

test('a shorter screen keeps the link field focused and the selected word in sight', async () => {
  const editor = await openPage();
  await selectByTouch(editor);
  await expect.element(bar.getByRole('button', { name: 'Bold' })).toBeVisible();
  await placedByTiptap(editor, bar);
  await tapElementCenter(bar.getByRole('button', { name: 'Insert link' }).element());
  const field = page.getByRole('combobox', { name: 'Link URL' });
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('https://');

  await page.viewport(412, 280);
  await expect.poll(() => editor.view.coordsAtPos(1).bottom).toBeLessThanOrEqual(280);
  await expect.element(field).toHaveFocus();
  expect(field.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(280);
  await userEvent.keyboard('example.org{Enter}');
  await expect
    .element(page.getByRole('link', { name: 'Apricots' }))
    .toHaveAttribute('href', 'https://example.org');
});
