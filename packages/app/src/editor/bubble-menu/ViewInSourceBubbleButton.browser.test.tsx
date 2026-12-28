import { Toolbar } from '@base-ui/react/toolbar';
import { MarkdownManager, sharedExtensions, stripFrontmatter } from '@inkeep/openknowledge-core';
import { Editor, getSchema } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import type { Node as PmNode } from '@tiptap/pm/model';
import { updateYFragment } from '@tiptap/y-tiptap';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { setEditorPath } from '../extensions/doc-context.ts';
import {
  clearPendingSourceNavigationsForTest,
  peekPendingSourceNavigation,
} from '../source-editor-navigation.ts';
import { VIEW_IN_SOURCE_EVENT, type ViewInSourceDetail } from '../view-in-source-event.ts';
import { ViewInSourceBubbleButton } from './ViewInSourceBubbleButton.tsx';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

const DOC = '# Title\n\nfirst\n\ntarget paragraph';

function pmPosOfBlock(doc: PmNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos + 1;
}

function makeEditor(markdown: string, caretBlock: number): Editor {
  const { body } = stripFrontmatter(markdown);
  const doc = schema.nodeFromJSON(md.parse(body));
  const ydoc = new Y.Doc();
  ydoc.getText('source').insert(0, markdown);
  updateYFragment(ydoc, ydoc.getXmlFragment('default'), doc, {
    mapping: new Map(),
    isOMark: new Map(),
  });
  const editor = new Editor({
    extensions: [...sharedExtensions, Collaboration.configure({ document: ydoc })],
  });
  onTestFinished(() => {
    editor.destroy();
    ydoc.destroy();
  });
  editor.commands.setTextSelection(pmPosOfBlock(doc, caretBlock));
  setEditorPath(editor, 'doc-view');
  return editor;
}

function renderButton(editor: Editor) {
  renderWithI18n(
    <TooltipProvider>
      <Toolbar.Root>
        <ViewInSourceBubbleButton editor={editor} />
      </Toolbar.Root>
    </TooltipProvider>,
  );
  return page.getByRole('button', { name: 'View in source markdown' });
}

let flipped: string[];

beforeEach(() => {
  clearPendingSourceNavigationsForTest();
  flipped = [];
  const onFlip = (event: Event) => {
    flipped.push((event as CustomEvent<ViewInSourceDetail>).detail.documentPath);
  };
  window.addEventListener(VIEW_IN_SOURCE_EVENT, onFlip);
  onTestFinished(() => {
    window.removeEventListener(VIEW_IN_SOURCE_EVENT, onFlip);
    clearPendingSourceNavigationsForTest();
  });
});

test('Enter on View in source asks for the Markdown editor at the block the selection is in', async () => {
  const editor = makeEditor(DOC, 2);
  const button = renderButton(editor);
  await userEvent.tab();
  await expect.element(button).toHaveFocus();

  await userEvent.keyboard('{Enter}');

  expect(flipped).toEqual(['doc-view']);
  const nav = peekPendingSourceNavigation('doc-view');
  if (nav?.kind !== 'selection-offset') throw new Error('expected a selection-offset nav');
  expect(nav.intent).toBe('jump');
  expect(nav.anchor.blockIndex).toBe(2);
});
