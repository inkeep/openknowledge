import type { Editor, JSONContent } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { mount, rederive } from './rederive.test-helper';

function insertLiteral(editor: Editor, text: string): void {
  editor.view.dispatch(editor.state.tr.insertText(text));
}

describe('typed comment syntax survives re-derivation visibly', () => {
  const CASES = [
    { name: 'html, whole paragraph', typed: '<!-- hidden note -->', visible: 'hidden note' },
    { name: 'percent, whole paragraph', typed: '%%hidden note%%', visible: 'hidden note' },
    { name: 'html, mid paragraph', typed: 'before <!-- mid --> after', visible: 'mid' },
    { name: 'percent, mid paragraph', typed: 'before %%mid%% after', visible: 'mid' },
  ] as const;

  for (const { name, typed, visible } of CASES) {
    test(`${name}: the typed run is visible before AND after re-derivation`, () => {
      const { editor, container } = mount();
      insertLiteral(editor, typed);
      expect(container.innerText).toContain(visible);

      const { next } = rederive(editor.getJSON());
      editor.commands.setContent(next);

      expect(container.innerText).toContain(visible);
    });

    test(`${name}: the bytes are unchanged by the re-derivation`, () => {
      const { editor } = mount();
      insertLiteral(editor, typed);

      let doc: JSONContent = editor.getJSON();
      for (let iteration = 0; iteration < 4; iteration += 1) {
        const step = rederive(doc);
        expect(step.bytes).toBe(`${typed}\n`);
        doc = step.next;
      }
    });
  }
});

describe('a comment stays marked as a comment while it is visible', () => {
  test('the promoted run renders inside the comment mark element', () => {
    const { editor, container } = mount();
    insertLiteral(editor, 'before %%mid%% after');
    editor.commands.setContent(rederive(editor.getJSON()).next);

    const marker = container.querySelector('[data-comment-mark]');
    expect(marker).not.toBeNull();
    expect(marker?.textContent).toBe('mid');
  });

  test('the promoted block renders inside the comment block element', () => {
    const { editor, container } = mount();
    insertLiteral(editor, '<!-- hidden note -->');
    editor.commands.setContent(rederive(editor.getJSON()).next);

    const marker = container.querySelector('[data-comment-block]');
    expect(marker).not.toBeNull();
    expect(marker?.textContent).toContain('hidden note');
  });

  test('a deliberately applied comment mark is visible too', () => {
    const { editor, container } = mount();
    editor.commands.setComment();
    insertLiteral(editor, 'deliberate note');

    expect(container.innerText).toContain('deliberate note');
    expect(container.querySelector('[data-comment-mark]')).not.toBeNull();
  });
});

describe('comment content stays out of the clipboard', () => {
  test('both bindings keep the clipboard opt-out stamp', () => {
    const { editor, container } = mount();
    insertLiteral(editor, 'before %%mid%% after');
    editor.commands.setContent(rederive(editor.getJSON()).next);
    expect(
      container.querySelector('[data-comment-mark]')?.getAttribute('data-clipboard-omit'),
    ).toBe('true');

    const block = mount();
    insertLiteral(block.editor, '<!-- hidden note -->');
    block.editor.commands.setContent(rederive(block.editor.getJSON()).next);
    expect(
      block.container.querySelector('[data-comment-block]')?.getAttribute('data-clipboard-omit'),
    ).toBe('true');
  });
});
