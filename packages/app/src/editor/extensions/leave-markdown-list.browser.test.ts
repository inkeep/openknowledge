import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTreeAvailable } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markdownSourceCollab } from '@/components/text-source-collab';
import { sourceModeSetup } from '../source-mode-setup';
import { leaveMarkdownList } from './leave-markdown-list';
import { lightTheme } from './nested-cm-extensions';

test.each<[source: string, marker: string, exit: string, rest?: string]>([
  ['- one\n- two', '- ', '\n\n'],
  ['3. one\n4. two', '5. ', '\n\n'],
  ['> - one\n> - two', '> - ', '\n>\n> '],
  ['- [x] one\n- [ ] two', '- [ ] ', '\n\n'],
  ['- one\n\n- two', '\n- ', '\n\n'],
  ['- one\n  - a\n  - b', '  - ', '\n- '],
  ['- one', '- ', '\n\n'],
  ['1. one', '2. ', '\n\n'],
  ['- [x] one', '- [ ] ', '\n\n'],
  ['> - one', '> - ', '\n>\n> '],
  ['- one', '- ', '\n\n- ', '\n- three'],
  ['- one', '- ', '\n\n- ', '\n  - child'],
])('leaving a list with Enter after %s', async (source, marker, exit, rest = '') => {
  const ydoc = new Y.Doc();
  const text = ydoc.getText('source');
  text.insert(0, source + rest);
  const view = new EditorView({
    parent: document.body,
    doc: source + rest,
    selection: { anchor: source.length },
    extensions: [
      sourceModeSetup,
      markdownSourceCollab(
        text,
        new Y.UndoManager(text, { captureTimeout: Number.POSITIVE_INFINITY }),
      ),
      leaveMarkdownList,
      markdown({ base: markdownLanguage }),
      lightTheme,
    ],
  });
  onTestFinished(() => {
    view.destroy();
    ydoc.destroy();
  });
  view.focus();
  await expect.poll(() => syntaxTreeAvailable(view.state)).toBe(true);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => syntaxTreeAvailable(view.state)).toBe(true);
  await userEvent.keyboard('{Enter}');
  expect.soft(text.toString()).toBe(source + exit + rest);
  if (exit.endsWith('- ')) return;
  await userEvent.keyboard('Next.');
  expect.soft(text.toString()).toBe(`${source}${exit}Next.`);
  await userEvent.keyboard('{ControlOrMeta>}zz{/ControlOrMeta}');
  expect(text.toString()).toBe(`${source}\n${marker}`);
});
