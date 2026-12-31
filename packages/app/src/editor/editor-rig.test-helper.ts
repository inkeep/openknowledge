import { LinkFidelity } from '@inkeep/openknowledge-core';
import {
  Editor,
  type Extensions,
  isiOS,
  isMacOS,
  type JSONContent,
  type TiptapEditorHTMLElement,
} from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { expect } from 'vitest';
import type * as Y from 'yjs';
import { sharedExtensions } from './extensions/shared';

export function mountLightEditor(options: { content?: string; extensions: Extensions }): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  return new Editor({
    element: host,
    content: options.content ?? '<p></p>',
    extensions: [
      StarterKit.configure({ link: false }),
      LinkFidelity.configure({ autolink: false }),
      ...options.extensions,
    ],
  });
}

export function mountAppEditor(content?: JSONContent): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    content,
    extensions: sharedExtensions,
    editable: true,
  });
  editor.view.focus();
  return editor;
}

export function mountCollabEditor(ydoc: Y.Doc, extensions: Extensions): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  return new Editor({
    element: host,
    extensions: [
      StarterKit.configure({ link: false, undoRedo: false }),
      LinkFidelity.configure({ autolink: false }),
      Collaboration.configure({ document: ydoc }),
      ...extensions,
    ],
  });
}

export function insertLocal(editor: Editor, text: string, at: number): void {
  editor.view.dispatch(editor.state.tr.insertText(text, at, at));
}

export function pageEditorAround(element: Element): Editor {
  const editor = element.closest<TiptapEditorHTMLElement>('.ProseMirror')?.editor;
  if (editor === undefined) throw new Error('No page editor holds this element');
  return editor;
}

export function readUndoManager(editor: Editor): Y.UndoManager | null {
  const pluginState: { undoManager?: Y.UndoManager } | undefined = yUndoPluginKey.getState(
    editor.state,
  );
  return pluginState?.undoManager ?? null;
}

export function joinQuickChangesIntoOneUndoStep(editor: Editor): void {
  const undoManager = readUndoManager(editor);
  if (undoManager === null) throw new Error('The editor has no Undo');
  undoManager.captureTimeout = Number.POSITIVE_INFINITY;
}

function shortcutToKeydownEvent(shortcut: string): KeyboardEvent {
  const parts = shortcut.split(/-(?!$)/);
  let result = parts[parts.length - 1];
  if (result === 'Space') result = ' ';

  let alt = false;
  let ctrl = false;
  let shift = false;
  let meta = false;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = parts[i];
    if (/^(cmd|meta|m)$/i.test(mod)) meta = true;
    else if (/^a(lt)?$/i.test(mod)) alt = true;
    else if (/^(c|ctrl|control)$/i.test(mod)) ctrl = true;
    else if (/^s(hift)?$/i.test(mod)) shift = true;
    else if (/^mod$/i.test(mod)) {
      if (isiOS() || isMacOS()) meta = true;
      else ctrl = true;
    } else throw new Error(`Unrecognized modifier name: ${mod}`);
  }

  return new KeyboardEvent('keydown', {
    key: result,
    altKey: alt,
    ctrlKey: ctrl,
    metaKey: meta,
    shiftKey: shift,
    bubbles: true,
    cancelable: true,
  });
}

export function pressEditorKey(
  editor: Editor,
  shortcut: string,
): { handled: boolean; docMoved: boolean } {
  const before = editor.state.doc;
  const event = shortcutToKeydownEvent(shortcut);
  editor.view.dom.dispatchEvent(event);
  return { handled: event.defaultPrevented, docMoved: editor.state.doc !== before };
}

export function textPosition(editor: Editor, text: string): number {
  let position: number | undefined;
  editor.state.doc.descendants((node, pos) => {
    if (position !== undefined || !node.isText) return;
    const offset = node.textContent.indexOf(text);
    if (offset !== -1) position = pos + offset;
  });
  if (position === undefined) throw new Error(`Missing text: ${JSON.stringify(text)}`);
  return position;
}

function paragraphsNotLaidOut(editor: Editor): (string | null)[] {
  return [...editor.view.dom.querySelectorAll('p')]
    .filter((paragraph) => !paragraph.checkVisibility({ contentVisibilityAuto: true }))
    .map((paragraph) => paragraph.textContent);
}

export async function untilLaidOut(editor: Editor): Promise<void> {
  await expect.poll(() => paragraphsNotLaidOut(editor)).toEqual([]);
}
