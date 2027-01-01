import type * as Y from 'yjs';
import { inNewForm, inNewSpelling, type NewForm, type Respelling } from './line-forms.ts';
import { getLogger } from './runtime-logger.ts';

const log = getLogger('waiting-spelling');

interface WaitingSteps {
  readonly lines: Respelling;
  readonly highlights: Respelling;
}

interface WaitingSpelling extends WaitingSteps {
  readonly documentPath: string;
  readonly ended: ReadonlySet<NewForm>;
}

const waitingSpelling = new WeakMap<Y.Doc, WaitingSpelling>();

export function letSpellingWait(
  doc: Y.Doc,
  documentPath: string,
  source: string,
  forms: readonly NewForm[],
  highlightTags: readonly NewForm[] = [],
): void {
  if (forms.length === 0 && highlightTags.length === 0) {
    waitingSpelling.delete(doc);
    return;
  }
  waitingSpelling.set(doc, {
    documentPath,
    lines: { source, forms },
    highlights: { source: inNewForm(source, forms), forms: highlightTags },
    ended: new Set(),
  });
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

export const waitingSteps = (doc: Y.Doc): WaitingSteps | undefined => waitingSpelling.get(doc);

export function awaitsSpelling(doc: Y.Doc): boolean {
  const waiting = waitingSpelling.get(doc);
  if (waiting === undefined) return false;
  const { lines, highlights, ended } = waiting;
  return ended.size < lines.forms.length + highlights.forms.length;
}

const respelled = (text: string, { lines, highlights, ended }: WaitingSpelling) =>
  inNewSpelling(text, [lines, highlights], ended);

export function withWaitingSpelling(doc: Y.Doc, text: string): string {
  const waiting = waitingSpelling.get(doc);
  return (waiting && respelled(text, waiting))?.text ?? text;
}

export function readSource(doc: Y.Doc): string {
  const text = doc.getText('source').toString();
  const waiting = waitingSpelling.get(doc);
  if (waiting === undefined) return text;
  const read = respelled(text, waiting);
  if (read === undefined) {
    reportTooManyLines(waiting.documentPath);
    waitingSpelling.delete(doc);
    return text;
  }
  waitingSpelling.set(doc, { ...waiting, ended: read.ended });
  return read.text;
}
