import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { expect, onTestFinished, test } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { EditorContent } from '../EditorContent';
import { joinQuickChangesIntoOneUndoStep } from '../editor-rig.test-helper';
import { sharedExtensions } from './shared';

async function layoutCount() {
  const { metrics } = await cdp().send('Performance.getMetrics');
  const layouts = metrics.find((metric) => metric.name === 'LayoutCount');
  if (!layouts) throw new Error('Chromium did not report LayoutCount');
  return layouts.value;
}

function mountEditor(extensions = sharedExtensions) {
  const editor = new Editor({ extensions });
  onTestFinished(() => editor.destroy());
  const view = renderWithPersonalSettings(<EditorContent editor={editor} />);
  onTestFinished(() => view.unmount());
  return editor;
}

test.each([
  ['```', 'run', '```'],
  ['~~~~', 'run', '~~~~'],
  ['```', 'run', '   ``` \t '],
  ['```', '```js\nrun\n```', '```'],
  ['```', '````md\ntext\n```\nmore\n````', '```'],
])(
  'Enter closes a block opened with %s around %j at a final line %j as one undo step',
  async (fence, code, closing) => {
    const document = new Y.Doc();
    onTestFinished(() => document.destroy());
    const editor = mountEditor([...sharedExtensions, Collaboration.configure({ document })]);
    joinQuickChangesIntoOneUndoStep(editor);
    editor.view.focus();
    await userEvent.keyboard(`${fence}md{Enter}`);
    editor.commands.insertContent({ type: 'text', text: `${code}\n${closing}` });
    await userEvent.keyboard('{Enter}');
    expect(editor.state.doc.child(0).textContent).toBe(code);
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');

    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(editor.state.doc.child(0).textContent).toBe(`${code}\n${closing}`);
    expect(editor.state.doc.childCount).toBe(1);
  },
);

test.each([
  ['```more', 4, '```\nmore'],
  ['```\nmore', 4, '```\n\nmore'],
  ['more~~~', 8, 'more~~~\n'],
  ['    ```', 8, '    ```\n'],
  ['``` more', 9, '``` more\n'],
  ['```js\nrun\n```', 14, '```js\nrun\n```\n'],
  ['```\none\n```\n\n```\ntwo\n```', 25, '```\none\n```\n\n```\ntwo\n```\n'],
  ['````md\ntext\n```\nmore\n````', 26, '````md\ntext\n```\nmore\n````\n'],
  ['```\n``` aaa\n```', 16, '```\n``` aaa\n```\n'],
])('Enter keeps a literal fence in %j', async (text, position, expected) => {
  const editor = mountEditor();
  editor.commands.setCodeBlock();
  editor.commands.insertContent({ type: 'text', text });
  editor.commands.setTextSelection(position);
  editor.view.focus();
  await userEvent.keyboard('{Enter}');
  expect(editor.state.doc.child(0).textContent).toBe(expected);
});

test.each([
  [{ fenceLength: 4 }, '```'],
  [{ fenceDelimiter: '~' }, '```'],
  [{ sourceStyle: 'indented' }, '```'],
  [{ fenceDelimiter: '~' }, '~~~text title="`x`"\nrun\n~~~'],
])('Enter in a block with %j keeps %j', async (opening, text) => {
  const editor = mountEditor();
  editor.commands.setNode('codeBlock', opening);
  editor.commands.insertContent({ type: 'text', text });
  editor.commands.setTextSelection(text.length + 1);
  editor.view.focus();
  await userEvent.keyboard('{Enter}');
  expect(editor.state.doc.child(0).textContent).toBe(`${text}\n`);
});

test('a third Enter after code removes the two blank lines and continues below', async () => {
  const editor = mountEditor();
  editor.commands.setCodeBlock();
  editor.view.focus();
  await userEvent.keyboard('run{Enter}{Enter}{Enter}next');
  expect(editor.state.doc.child(0).textContent).toBe('run');
  expect(editor.state.doc.child(1).type.name).toBe('paragraph');
  expect(editor.state.doc.child(1).textContent).toBe('next');
});

test('Enter stays in an empty code block and before more code', async () => {
  const editor = mountEditor();
  editor.commands.setCodeBlock();
  editor.view.focus();
  await userEvent.keyboard('{Enter}end{Home}{Enter}{Enter}{Enter}more');
  expect(editor.state.doc.child(0).textContent).toBe('\n\n\n\nmoreend');
});

test('mounts code blocks without a layout per block when the selection is empty', async () => {
  const editor = mountEditor();
  document.getSelection()?.removeAllRanges();
  expect(document.getSelection()?.rangeCount).toBe(0);

  const lines = Array.from({ length: 32 }, (_, i) => `const n = ${i}`);
  await cdp().send('Performance.enable');
  onTestFinished(async () => {
    await cdp().send('Performance.disable');
  });
  const before = await layoutCount();
  await act(async () => {
    editor.commands.setContent({
      type: 'doc',
      content: lines.map((text) => ({
        type: 'codeBlock',
        content: [{ type: 'text', text }],
      })),
    });
  });
  expect(editor.view.dom.getBoundingClientRect().height).toBeGreaterThan(0);
  const layouts = (await layoutCount()) - before;

  expect(Array.from(editor.view.dom.querySelectorAll('pre code'), (el) => el.textContent)).toEqual(
    lines,
  );
  expect(layouts).toBeGreaterThan(0);
  expect(layouts).toBeLessThan(lines.length);
});

test('keeps a text selection inside a code block as its content mounts', async () => {
  const editor = mountEditor();
  editor.view.focus();
  await act(async () => {
    editor.commands.setContent({
      type: 'doc',
      content: [
        { type: 'paragraph' },
        { type: 'codeBlock', content: [{ type: 'text', text: 'beta' }] },
      ],
    });
    editor.commands.setTextSelection({ from: 3, to: 7 });
  });

  expect(editor.view.dom.querySelector('pre code')?.textContent).toBe('beta');
  expect(document.getSelection()?.toString()).toBe('beta');
});

const ORDINARY_CODE = Array.from({ length: 400 }, (_, i) => `const value${i} = ${i};`).join('\n');

test.each([
  ['a very long line', `const token = "${'a1'.repeat(8_000)}";`],
  ['deeply nested syntax', '`${\n'.repeat(4_000)],
])('shows and edits a code block with %s as plain text', async (_name, source) => {
  const editor = mountEditor();
  const block = (text: string) => ({
    type: 'codeBlock',
    attrs: { language: 'typescript' },
    content: [{ type: 'text', text }],
  });
  const codes = () => Array.from(editor.view.dom.querySelectorAll('pre code'));
  const keywords = (code: Element | undefined) => code?.querySelectorAll('.hljs-keyword').length;

  await act(async () => {
    editor.commands.setContent({ type: 'doc', content: [block(ORDINARY_CODE)] });
  });
  await expect.poll(() => keywords(codes()[0])).toBe(400);

  await act(async () => {
    editor.commands.setContent({ type: 'doc', content: [block(ORDINARY_CODE), block(source)] });
  });
  await act(async () => {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, 'edited');
  });

  const [ordinary, plain] = codes();
  expect(keywords(ordinary)).toBe(400);
  expect(plain?.textContent).toBe(`${source}edited`);
  expect(plain?.querySelectorAll('[class*="hljs-"]')).toHaveLength(0);
});
