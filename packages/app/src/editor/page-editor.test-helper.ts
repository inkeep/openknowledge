import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor, getSchema } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { onTestFinished } from 'vitest';
import type * as Y from 'yjs';
import { sharedExtensions } from './extensions/shared';
import { buildSeededPatternDProvider, fakeClipboard } from './pattern-d-provider.test-helper';
import { buildPatternDConstructorOptions } from './TiptapEditor';

const manager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

export interface PageEditor {
  readonly editor: Editor;
  readonly shared: Y.Doc;
}

export function buildPageEditor(markdown: string): PageEditor {
  const { ydoc, provider, cleanup } = buildSeededPatternDProvider('page', (doc) => {
    prosemirrorJSONToYXmlFragment(schema, manager.parse(markdown), doc.getXmlFragment('default'));
  });
  const editor = new Editor(
    buildPatternDConstructorOptions({ provider, clipboard: fakeClipboard, ctorStart: 0 }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  editor.mount(host);
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    cleanup();
  });
  return { editor, shared: ydoc };
}

export const nextFrame = () => new Promise(requestAnimationFrame);

export async function showOnPage({ view }: Editor): Promise<HTMLElement> {
  const pane = document.createElement('div');
  pane.className = 'editor-doc-scroll';
  pane.style.cssText = 'position:fixed;inset:0;overflow-y:auto';
  const page = document.createElement('div');
  page.className = 'tiptap-editor h-full';
  if (view.dom.parentElement) page.append(view.dom.parentElement);
  pane.append(page);
  document.body.append(pane);
  onTestFinished(() => pane.remove());
  view.focus();
  await nextFrame();
  await nextFrame();
  return pane;
}

export function boxOfLastBlock({ view }: Editor): DOMRect {
  const { doc } = view.state;
  const last = view.nodeDOM(doc.content.size - (doc.lastChild?.nodeSize ?? 0));
  if (!(last instanceof HTMLElement)) throw new Error('the page has no last block');
  return last.getBoundingClientRect();
}

export function savedMarkdown(editor: Editor): string {
  return manager.serialize(editor.getJSON());
}
