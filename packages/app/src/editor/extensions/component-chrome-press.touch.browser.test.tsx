import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { browserPoint, tapAt } from '@/test-utils/chromium-touch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import realShotUrl from '../../../tests/stress/_fixtures/real-shot.png?url';
import { JsxComponent } from './jsx-component';

function open(markdown: string): Editor {
  const editor = new Editor({
    extensions: sharedExtensions.map((extension) =>
      extension.name === 'jsxComponent' ? JsxComponent : extension,
    ),
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(markdown),
  });
  onTestFinished(() => editor.destroy());
  renderWithI18n(<EditorContent editor={editor} />);
  return editor;
}

test('a tap just above a picture selects it', async () => {
  const editor = open(`Before\n\n<img src="${realShotUrl}" alt="Shot" height="100" />\n\nAfter\n`);
  const picture = await vi.waitFor(() => {
    const box = editor.view.dom.querySelector('.jsx-component-wrapper')?.getBoundingClientRect();
    if (!box || box.height < 100) throw new Error('the picture has not rendered');
    return box;
  });
  editor.commands.setTextSelection(3);
  editor.view.focus();

  await tapAt(browserPoint(picture.left + 40, picture.top - 4));

  await vi.waitFor(() => expect(editor.state.selection).toBeInstanceOf(NodeSelection));
});

test.each([
  ['between two lines', (line: DOMRect) => line.top - 4],
  ['under the last line', (line: DOMRect) => line.bottom + 5],
] as const)('a tap %s of a callout puts the caret into its text', async (_place, tapY) => {
  const editor = open('Before\n\n> [!note] Fair\n> First line\n>\n> Second line\n\nAfter\n');
  const line = await vi.waitFor(() => {
    const paragraph = [...editor.view.dom.querySelectorAll('.callout p')].at(-1);
    if (paragraph?.textContent !== 'Second line') throw new Error('the callout has not rendered');
    return paragraph.getBoundingClientRect();
  });

  editor.commands.setTextSelection(3);
  editor.view.focus();
  await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  const point = browserPoint(line.left + 40, tapY(line));
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await vi.waitFor(() => expect(editor.state.selection.head).toBeGreaterThan(8));
  await userEvent.keyboard('!');

  await vi.waitFor(() =>
    expect(editor.view.dom.querySelector('.callout')?.textContent).toContain('!'),
  );
});
