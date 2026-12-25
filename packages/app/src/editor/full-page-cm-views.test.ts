import type { EditorView } from '@codemirror/view';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { FullPageCmHost } from './document-scrollports';
import {
  getFullPageCmEntryForDoc,
  getMarkdownSourceViewForDoc,
  registerFullPageCmView,
  subscribeFullPageCmViewRegistry,
  unregisterFullPageCmView,
} from './full-page-cm-views';

function openEditor(page: string, host: FullPageCmHost): EditorView {
  const view = { page, host } as unknown as EditorView;
  registerFullPageCmView(page, view, host);
  onTestFinished(() => unregisterFullPageCmView(page, view));
  return view;
}

test('each page answers with its own editor, and only a Markdown editor answers as one', () => {
  const markdown = openEditor('page', 'sourceEditor');
  const code = openEditor('code', 'textDocEditor');
  const diagram = openEditor('diagram', 'mermaidDocEditor');

  expect(getFullPageCmEntryForDoc('page')).toMatchObject({ view: markdown, host: 'sourceEditor' });
  expect(getFullPageCmEntryForDoc('code')).toMatchObject({ view: code, host: 'textDocEditor' });
  expect(getFullPageCmEntryForDoc('diagram')).toMatchObject({
    view: diagram,
    host: 'mermaidDocEditor',
  });
  expect(['page', 'code', 'diagram', 'closed'].map(getMarkdownSourceViewForDoc)).toEqual([
    markdown,
    null,
    null,
    null,
  ]);
});

test('an editor that closes late does not take away the one that replaced it', () => {
  const heard = vi.fn();
  const before = openEditor('page', 'sourceEditor');
  const after = openEditor('page', 'textDocEditor');
  const other = openEditor('other', 'sourceEditor');
  onTestFinished(subscribeFullPageCmViewRegistry(heard));

  unregisterFullPageCmView('page', before);
  expect(getFullPageCmEntryForDoc('page')).toMatchObject({ view: after, host: 'textDocEditor' });
  expect(heard).not.toHaveBeenCalled();

  unregisterFullPageCmView('page', after);
  expect(getFullPageCmEntryForDoc('page')).toBeNull();
  expect(getMarkdownSourceViewForDoc('other')).toBe(other);
  expect(heard).toHaveBeenCalledTimes(1);
});

test('everyone listening hears an editor open, until they stop listening', () => {
  const [first, second] = [vi.fn(), vi.fn()];
  const stopFirst = subscribeFullPageCmViewRegistry(first);
  onTestFinished(subscribeFullPageCmViewRegistry(second));

  openEditor('page', 'sourceEditor');
  stopFirst();
  openEditor('other', 'sourceEditor');

  expect([first, second].map(({ mock }) => mock.calls.length)).toEqual([1, 2]);
});
