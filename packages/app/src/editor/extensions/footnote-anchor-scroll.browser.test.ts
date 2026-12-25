import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { Editor } from '@tiptap/core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import {
  __resetScrollRestoreCoordination,
  registerLandingScrollOwner,
  scrollSuppressionHolder,
} from '@/editor/scroll-restore-coordination';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { setEditorDocument, setEditorPath } from './doc-context';
import { FootnoteAnchorScroll } from './footnote-anchor-scroll';

afterEach(() => __resetScrollRestoreCoordination());

test('a footnote number clicked in the open page takes its scrolling over from a scroll that is still settling', () => {
  const host = document.createElement('div');
  host.className = DOCUMENT_SCROLL_HOST_CLASS;
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [...coreExtensions, FootnoteAnchorScroll],
    content: getSharedMarkdownManager().parse('Claim[^1].\n\n[^1]: The note.'),
  });
  const page = new Y.Doc();
  setEditorPath(editor, 'notes');
  setEditorDocument(editor, page);
  onTestFinished(() => {
    editor.destroy();
    page.destroy();
    host.remove();
  });
  const superseded = vi.fn();
  registerLandingScrollOwner('notes', { yieldsToNavigation: true, supersede: superseded });
  const reference = editor.view.dom.querySelector<HTMLElement>('a[href="#fn-1"]');

  (reference ?? expect.unreachable('the page shows its footnote number')).click();

  expect(scrollSuppressionHolder('notes')).toBe('navigation');
  expect(superseded).toHaveBeenCalledOnce();
});
