import { EditorView } from '@codemirror/view';
import { screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { TextViewer } from '@/components/TextViewer';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CodeMirrorPropInput } from './components/CodeMirrorPropInput';
import { CodePreviewEditModal } from './components/CodePreviewEditModal';

const text = 'Keep these words';

test.each([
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
])('a picture without text keeps the selection in %s', async (_name, editor) => {
  renderWithI18n(editor());
  const box = await screen.findByRole('textbox');
  const view = EditorView.findFromDOM(box);
  if (!view) throw new Error('Expected a code editor');
  view.dispatch({ selection: { anchor: 0, head: text.length } });
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File(['png'], 'map.png', { type: 'image/png' }));
  box.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
  expect(view.state.sliceDoc()).toBe(text);
  expect(view.state.selection.main).toMatchObject({ from: 0, to: text.length });
});
