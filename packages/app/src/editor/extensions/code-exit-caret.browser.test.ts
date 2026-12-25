import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { sharedExtensions } from './shared';

async function typeInlineCode() {
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({ element: host, extensions: sharedExtensions });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.view.focus();
  await userEvent.keyboard('`da`');
  const code = editor.view.dom.querySelector('code');
  if (!code) throw new Error('No inline code was made');
  expect(code.textContent).toBe('da');

  const text = () => ({
    code: editor.view.dom.querySelector('code')?.textContent,
    line: editor.state.doc.textContent,
  });
  return { text, caretPastCode: () => caretLeft() - code.getBoundingClientRect().right };
}

function caretLeft(): number {
  const selection = document.getSelection();
  if (!selection?.isCollapsed || !selection.anchorNode) throw new Error('No caret in the page');
  const { anchorNode, anchorOffset } = selection;
  if (anchorNode instanceof Element) {
    const before = anchorNode.childNodes[anchorOffset - 1];
    if (!(before instanceof Element)) throw new Error('Nothing drawn before the caret');
    return before.getBoundingClientRect().right;
  }
  return selection.getRangeAt(0).getBoundingClientRect().left;
}

test('after the closing backtick the caret stands outside the code, where the next letter goes', async () => {
  const { text, caretPastCode } = await typeInlineCode();

  await expect.poll(caretPastCode).toBeGreaterThanOrEqual(0);
  await userEvent.keyboard('d');

  expect(text()).toEqual({ code: 'da', line: 'dad' });
});

test('one Left from there goes into the code', async () => {
  const { text } = await typeInlineCode();

  await userEvent.keyboard('{ArrowLeft}X');

  expect(text()).toEqual({ code: 'dXa', line: 'dXa' });
});

test('a caret that comes back to the end of the code stays inside it', async () => {
  const { text, caretPastCode } = await typeInlineCode();

  await userEvent.keyboard('{ArrowLeft}{ArrowRight}');
  await expect.poll(caretPastCode).toBeLessThan(0);
  await userEvent.keyboard('X');

  expect(text()).toEqual({ code: 'daX', line: 'daX' });
});
