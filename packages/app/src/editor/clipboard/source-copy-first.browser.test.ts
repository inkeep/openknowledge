import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import { expect, onTestFinished, test } from 'vitest';
import {
  dispatchClipboardEvent,
  mountClipboardEditor,
  markdown as pageMarkdown,
} from './clipboard-editor.test-helper';
import { createSourceClipboardExtension } from './source-clipboard';

test('code copied before any page is open stays code when a page copies the same words', async () => {
  const words = 'beans early';
  const view = new EditorView({
    doc: `\`\`\`\n${words}\n\`\`\`\n`,
    selection: { anchor: 4, head: 4 + words.length },
    extensions: [markdown({ base: markdownLanguage }), createSourceClipboardExtension()],
    parent: document.body.appendChild(document.createElement('div')),
  });
  onTestFinished(() => view.destroy());
  view.focus();
  const code = new DataTransfer();
  view.contentDOM.dispatchEvent(
    new ClipboardEvent('copy', { clipboardData: code, bubbles: true, cancelable: true }),
  );
  const page = await mountClipboardEditor(words);
  page.view.focus();
  page.commands.selectAll();
  const copied = new DataTransfer();
  dispatchClipboardEvent(page, 'copy', copied);
  expect(copied.getData('text/plain')).toBe(code.getData('text/plain'));

  const target = await mountClipboardEditor('');
  target.view.focus();
  dispatchClipboardEvent(target, 'paste', code);

  expect(pageMarkdown.serialize(target.getJSON())).toBe('```\nbeans early\n```\n');
});
