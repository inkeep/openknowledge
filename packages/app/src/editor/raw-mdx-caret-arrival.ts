import type { Editor } from '@tiptap/core';

const arrivals = new WeakMap<Editor, number>();

export function noteRawMdxCaretArrival(editor: Editor, pos: number): void {
  arrivals.set(editor, pos);
}

export function rawMdxCaretArrivedAt(editor: Editor, pos: number): boolean {
  return arrivals.get(editor) === pos;
}

export function forgetRawMdxCaretArrival(editor: Editor, pos: number): void {
  if (arrivals.get(editor) === pos) arrivals.delete(editor);
}
