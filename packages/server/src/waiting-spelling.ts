import type * as Y from 'yjs';
import { carriedOver, inNewForm, type NewForm } from './line-forms.ts';
import { getLogger } from './runtime-logger.ts';

const log = getLogger('waiting-spelling');

interface WaitingSpelling {
  readonly documentPath: string;
  readonly source: string;
  readonly forms: readonly NewForm[];
  readonly ended: ReadonlySet<NewForm>;
}

const waitingSpelling = new WeakMap<Y.Doc, WaitingSpelling>();

export function letSpellingWait(
  doc: Y.Doc,
  documentPath: string,
  source: string,
  forms: readonly NewForm[],
): void {
  if (forms.length === 0) waitingSpelling.delete(doc);
  else waitingSpelling.set(doc, { documentPath, source, forms, ended: new Set() });
}

export function stopSpellingWait(doc: Y.Doc): void {
  waitingSpelling.delete(doc);
}

export function reportTooManyLines(documentPath: string): void {
  log.warn(
    { documentPath },
    `More lines of '${documentPath}' changed than can be compared; the page follows its text where only the page has more`,
  );
}

export function shareWaitingSpelling(live: Y.Doc, copy: Y.Doc): void {
  const waiting = waitingSpelling.get(live);
  if (waiting !== undefined) waitingSpelling.set(copy, waiting);
}

export const mayAwaitSpelling = (doc: Y.Doc): boolean => waitingSpelling.has(doc);

export const waitingForms = (doc: Y.Doc): readonly NewForm[] =>
  waitingSpelling.get(doc)?.forms ?? [];

export function awaitsSpelling(doc: Y.Doc): boolean {
  const waiting = waitingSpelling.get(doc);
  return waiting !== undefined && waiting.ended.size < waiting.forms.length;
}

const carriedInto = (text: string, { source, forms, ended }: WaitingSpelling) =>
  carriedOver(forms, source, text, ended);

export function withWaitingSpelling(doc: Y.Doc, text: string): string {
  const waiting = waitingSpelling.get(doc);
  const carried = waiting && carriedInto(text, waiting);
  return carried === undefined ? text : inNewForm(text, carried.standing);
}

export function readSource(doc: Y.Doc): string {
  const text = doc.getText('source').toString();
  const waiting = waitingSpelling.get(doc);
  if (waiting === undefined) return text;
  const carried = carriedInto(text, waiting);
  if (carried === undefined) {
    reportTooManyLines(waiting.documentPath);
    waitingSpelling.delete(doc);
    return text;
  }
  waitingSpelling.set(doc, { ...waiting, ended: carried.ended });
  return inNewForm(text, carried.standing);
}
