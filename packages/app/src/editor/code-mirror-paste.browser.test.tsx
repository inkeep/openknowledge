import { EditorView } from '@codemirror/view';
import { screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { expect, test } from 'vitest';
import { TextViewer } from '@/components/TextViewer';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OK_INTERNAL_TEXT_MIME } from './clipboard/comment-scrub';
import { CodeMirrorPropInput } from './components/CodeMirrorPropInput';
import { CodePreviewEditModal } from './components/CodePreviewEditModal';
import { sourceModeSetup } from './source-mode-setup';

const text = 'Keep these words';

const codeEditors: [name: string, editor: () => ReactElement][] = [
  ['text file', () => <TextFile />],
  [
    'code property',
    () => <CodeMirrorPropInput language="markdown" value={text} onChange={() => {}} />,
  ],
  [
    'skill file',
    () => (
      <TextViewer
        fileName="SKILL.md"
        extension="md"
        loadText={async () => ({ ok: true, text })}
        onChange={() => {}}
      />
    ),
  ],
  [
    'HTML source',
    () => (
      <CodePreviewEditModal
        open
        onOpenChange={() => {}}
        title="HTML"
        language="html"
        value={text}
        onSave={() => {}}
      />
    ),
  ],
];

function TextFile() {
  const showIn = (parent: HTMLDivElement) => {
    const view = new EditorView({ doc: text, extensions: sourceModeSetup, parent });
    return () => view.destroy();
  };
  return <div ref={showIn} />;
}

async function pasteOverText(
  editor: () => ReactElement,
  clipboardData: DataTransfer,
): Promise<EditorView> {
  renderWithI18n(editor());
  const box = await screen.findByRole('textbox');
  const view = EditorView.findFromDOM(box);
  if (!view) throw new Error('Expected a code editor');
  view.dispatch({ selection: { anchor: 0, head: text.length } });
  box.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
  return view;
}

test.each(codeEditors)(
  'a picture without text keeps the selection in %s',
  async (_name, editor) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(['png'], 'map.png', { type: 'image/png' }));

    const { state } = await pasteOverText(editor, clipboardData);

    expect(state.sliceDoc()).toBe(text);
    expect(state.selection.main).toMatchObject({ from: 0, to: text.length });
  },
);

test.each(codeEditors)('words cut out of a hidden block go into %s', async (_name, editor) => {
  const clipboardData = new DataTransfer();
  clipboardData.setData(OK_INTERNAL_TEXT_MIME, '# Plan');

  const { state } = await pasteOverText(editor, clipboardData);

  expect(state.sliceDoc()).toBe('# Plan');
});
