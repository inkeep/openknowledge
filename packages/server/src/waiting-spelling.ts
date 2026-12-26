import type * as Y from 'yjs';
import { carriedOver, inNewForm, type NewForm } from './line-forms.ts';

interface WaitingSpelling {
  readonly source: string;
  readonly forms: readonly NewForm[];
}

const waitingSpelling = new WeakMap<Y.Doc, WaitingSpelling>();

export function letSpellingWait(doc: Y.Doc, source: string, forms: readonly NewForm[]): void {
  if (forms.length === 0) waitingSpelling.delete(doc);
  else waitingSpelling.set(doc, { source, forms });
}

export function shareWaitingSpelling(live: Y.Doc, copy: Y.Doc): void {
  const waiting = waitingSpelling.get(live);
  if (waiting !== undefined) waitingSpelling.set(copy, waiting);
}

export const waitingForms = (doc: Y.Doc): readonly NewForm[] =>
  waitingSpelling.get(doc)?.forms ?? [];

export function awaitsSpelling(doc: Y.Doc): boolean {
  return waitingSpelling.has(doc);
}

export function withWaitingSpelling(doc: Y.Doc, text: string): string {
  const waiting = waitingSpelling.get(doc);
  if (waiting === undefined) return text;
  return inNewForm(text, carriedOver(waiting.forms, waiting.source, text));
}

export const readSource = (doc: Y.Doc): string =>
  withWaitingSpelling(doc, doc.getText('source').toString());
