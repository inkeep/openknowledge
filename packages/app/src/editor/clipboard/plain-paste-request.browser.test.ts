import type { Editor } from '@tiptap/core';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { dispatchClipboardEvent, mountClipboardEditor } from './clipboard-editor.test-helper';
import { installPasteWithoutFormattingMenuRoute } from './plain-paste-request';

const COPIED = {
  'text/plain': 'Review the **launch checklist**',
  'text/html': '<p>Review the <strong>launch checklist</strong></p>',
};

let editor: Editor;
let nativePaste: () => void;

function pasteCopied(): void {
  const clipboard = new DataTransfer();
  for (const [type, value] of Object.entries(COPIED)) clipboard.setData(type, value);
  dispatchClipboardEvent(editor, 'paste', clipboard);
}

function pastedAs(): 'as written' | 'formatted' {
  expect(editor.state.doc.textContent).toContain('launch checklist');
  let formatted = false;
  editor.state.doc.descendants((node) => {
    if (node.marks.some((mark) => mark.type.name === 'strong')) formatted = true;
  });
  expect(editor.state.doc.textContent.includes('**')).toBe(!formatted);
  return formatted ? 'formatted' : 'as written';
}

beforeEach(async () => {
  nativePaste = pasteCopied;
  const menu: NonNullable<OkDesktopBridge['menu']> = {
    dispatch: async (command) => {
      if (command.kind === 'role' && command.role === 'pasteAndMatchStyle') nativePaste();
      return undefined;
    },
  };
  onTestFinished(installPasteWithoutFormattingMenuRoute(menu));
  editor = await mountClipboardEditor('Copied from the planning doc:\n');
  editor.commands.focus('end');
});

test('Paste without formatting pastes the copied text as written, and the next ordinary paste keeps its formatting', () => {
  emitLocalMenuAction('paste-without-formatting');
  expect(pastedAs()).toBe('as written');

  editor.commands.setContent('<p></p>');
  pasteCopied();
  expect(pastedAs()).toBe('formatted');
});

test.each([
  ['a key', () => userEvent.keyboard('{ArrowLeft}')],
  ['a click', () => userEvent.click(editor.view.dom)],
])(
  'a request that no paste answered ends at %s, so a later ordinary paste keeps its formatting',
  async (_input, press) => {
    nativePaste = () => {};
    emitLocalMenuAction('paste-without-formatting');
    await press();
    pasteCopied();
    expect(pastedAs()).toBe('formatted');
  },
);
