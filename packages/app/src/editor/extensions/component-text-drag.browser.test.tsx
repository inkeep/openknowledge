import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { cleanup, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, assert, expect, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { EditorContent } from '../EditorContent';
import { sharedExtensions } from './shared';

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => null,
}));

const manager = new MarkdownManager({ extensions: coreExtensions });
let editor: Editor;

afterEach(() => {
  cleanup();
  editor.destroy();
});

async function open(markdown: string) {
  editor = new Editor({ extensions: sharedExtensions, content: manager.parse(markdown) });
  renderWithI18n(
    <EditorDocumentActivityProvider active documentPath="notes">
      <EditorContent editor={editor} />
    </EditorDocumentActivityProvider>,
  );
  await waitFor(() => expect(editor.view.dom.checkVisibility()).toBe(true));
}

function rangeOf(text: string): Range {
  const walker = document.createTreeWalker(editor.view.dom, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const start = node.textContent?.indexOf(text) ?? -1;
    if (start < 0) continue;
    const range = new Range();
    range.setStart(node, start);
    range.setEnd(node, start + text.length);
    return range;
  }
  throw new Error(`"${text}" is not in the editor`);
}

function middle(box: DOMRect) {
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function rightEdge(box: DOMRect) {
  return { x: box.right - 1, y: box.top + box.height / 2 };
}

function recordDrags() {
  const drags: string[] = [];
  for (const type of ['dragstart', 'drop'] as const)
    editor.view.dom.addEventListener(
      type,
      (event) => drags.push(`${type} ${event.isTrusted ? 'by the browser' : 'by script'}`),
      true,
    );
  return drags;
}

const NOTE = `> [!question] Test question
> **Who decides:** Orchid.

after

End of note
`;

test('callout text dragged with the mouse moves to the drop point', async () => {
  await open(NOTE);
  await waitFor(() => assert(document.querySelector('.callout-icon')));
  const drags = recordDrags();
  const word = rangeOf('Orchid');
  editor.view.focus();
  const from = editor.view.posAtDOM(word.startContainer, word.startOffset);
  editor.commands.setTextSelection({ from, to: from + 'Orchid'.length });
  await waitFor(() => expect(String(getSelection())).toBe('Orchid'));
  const start = middle(rangeOf('Orchid').getBoundingClientRect());
  await commands.mouse([
    { to: start },
    'down',
    { to: { x: start.x + 6, y: start.y }, steps: 3 },
    { to: rightEdge(rangeOf('after').getBoundingClientRect()), steps: 10 },
    'up',
  ]);
  expect(drags).toEqual(['dragstart by the browser', 'drop by the browser']);
  await waitFor(() => expect(manager.serialize(editor.getJSON())).toContain('afterOrchid'));
});

test('a drag that starts beside callout text selects it', async () => {
  await open(NOTE);
  await waitFor(() => assert(document.querySelector('.callout-icon')));
  const drags = recordDrags();
  const line = rangeOf('Orchid.').getBoundingClientRect();
  const first = rangeOf('Who decides').getBoundingClientRect();
  await commands.mouse([
    { to: { x: line.right + 60, y: line.top + line.height / 2 } },
    'down',
    { to: { x: line.right + 20, y: line.top + line.height / 2 }, steps: 4 },
    { to: { x: first.left + 2, y: first.top + first.height / 2 }, steps: 8 },
    'up',
  ]);
  expect(drags).toEqual([]);
  expect(String(getSelection())).toContain('Orchid.');
});

test('the callout dragged by its icon lands after the paragraph', async () => {
  await open(NOTE);
  const icon = await waitFor(() => {
    const found = document.querySelector('.callout-icon');
    assert(found);
    return found;
  });
  const drags = recordDrags();
  const from = middle(icon.getBoundingClientRect());
  await commands.mouse([
    { to: from },
    'down',
    { to: { x: from.x - 6, y: from.y + 6 }, steps: 4 },
    { to: rightEdge(rangeOf('after').getBoundingClientRect()), steps: 8 },
    'up',
  ]);
  expect(drags).toEqual(['dragstart by the browser', 'drop by the browser']);
  expect(editor.state.doc.child(0).textContent).toBe('after');
});
