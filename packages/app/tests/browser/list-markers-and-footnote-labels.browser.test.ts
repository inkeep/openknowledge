import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import {
  dispatchClipboardEvent,
  mountClipboardEditor,
} from '../../src/editor/clipboard/clipboard-editor.test-helper';
import { untilLaidOut } from '../../src/editor/editor-rig.test-helper';
import { sharedExtensions } from '../../src/editor/extensions/shared';
import { exposedAccessibilityNodes } from '../../src/test-utils/chromium-accessibility.test-helper';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

function openPage(source: string): Editor {
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({
    element: host,
    extensions: sharedExtensions,
    content: markdown.parse(source),
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  return editor;
}

test('a plain bullet among tasks keeps its marker at every depth, a bullet task has a checkbox instead, and a numbered task has its number too', () => {
  const editor = openPage(
    [
      '- plain',
      '- [ ] task',
      '  - plain',
      '  - [x] task',
      '    - plain',
      '    - [ ] task',
      '',
      '1. plain',
      '2. [ ] task',
      '',
    ].join('\n'),
  );

  const items = [...editor.view.dom.querySelectorAll('li')].map((item) => {
    const { display, listStyleType } = getComputedStyle(item);
    return {
      text: item.querySelector('p')?.textContent,
      marker: display === 'list-item' && listStyleType !== 'none',
      checkbox: item.querySelector(':scope > label > input') !== null,
    };
  });

  const plain = { text: 'plain', marker: true, checkbox: false };
  const task = { text: 'task', marker: false, checkbox: true };
  const numberedTask = { text: 'task', marker: true, checkbox: true };
  expect(items).toEqual([plain, task, plain, task, plain, task, plain, numberedTask]);
});

test('a copied task takes no bullet along beside its checkbox', async () => {
  const editor = await mountClipboardEditor('- plain\n- [ ] open\n- [x] done\n');
  editor.commands.selectAll();
  const copied = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', copied);

  const { body } = new DOMParser().parseFromString(copied.getData('text/html'), 'text/html');
  expect(
    [...body.querySelectorAll('li')].map((item) => ({
      text: item.textContent?.trim(),
      bullet: item.style.listStyleType !== 'none',
    })),
  ).toEqual([
    { text: 'plain', bullet: true },
    { text: 'open', bullet: false },
    { text: 'done', bullet: false },
  ]);
});

test('each footnote is read with the label its reference shows', async () => {
  const editor = openPage(
    'First.[^1] Third.[^3] Named.[^source]\n\n[^3]: Third note.\n\n[^1]: First note.\n\n[^source]: Named note.\n',
  );
  const references = [...editor.view.dom.querySelectorAll('sup')].map((sup) => sup.textContent);
  expect(references).toEqual(['[1]', '[3]', '[source]']);

  await untilLaidOut(editor);

  const read = async () =>
    (await exposedAccessibilityNodes())
      .filter(({ role }) => role?.value === 'StaticText')
      .map(({ name }) => String(name?.value))
      .join('');
  await expect.poll(read).toMatch(/3\.Third note\..*1\.First note\..*source\.Named note\./);
});
