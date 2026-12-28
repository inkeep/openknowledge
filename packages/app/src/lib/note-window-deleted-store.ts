import { useSyncExternalStore } from 'react';
import { pageListListedRefreshAttempt, pageListRefreshAttempt } from '@/editor/page-list-cache';
import { shownRoute, subscribeAddress } from './app-route';
import { hashNamesDocument } from './doc-hash';
import { isNoteWindow } from './note-window-mode';

const listeners = new Set<() => void>();
let deletedPath: string | null = null;
// precedent #project-scope-as-one-unit app-wide: read only by a window that shows one file and never switches brains
let refreshAttemptAtDeletion = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

export function markNoteWindowDocDeleted(documentPath: string): boolean {
  if (deletedPath === documentPath) return true;
  deletedPath = documentPath;
  refreshAttemptAtDeletion = pageListRefreshAttempt();
  emit();
  return true;
}

export function takeReturnedDoc(listedPaths: ReadonlySet<string>): string | null {
  const documentPath = deletedPath;
  if (
    documentPath === null ||
    !listedPaths.has(documentPath) ||
    pageListListedRefreshAttempt() <= refreshAttemptAtDeletion
  )
    return null;
  const shown = getNoteWindowDeletedDoc();
  deletedPath = null;
  emit();
  return shown;
}

export function getNoteWindowDeletedDoc(): string | null {
  if (deletedPath !== null && isNoteWindow() && !hashNamesDocument(shownRoute(), deletedPath))
    return null;
  return deletedPath;
}

export function subscribeNoteWindowDeleted(listener: () => void): () => void {
  const unsubscribe = subscribeAddress(listener);
  listeners.add(listener);
  return () => {
    unsubscribe();
    listeners.delete(listener);
  };
}

export function useNoteWindowDeletedDoc(): string | null {
  return useSyncExternalStore(subscribeNoteWindowDeleted, getNoteWindowDeletedDoc, () => null);
}

export function __resetNoteWindowDeletedForTests(): void {
  deletedPath = null;
  emit();
}
