import { pageListListedRefreshAttempt, pageListRefreshAttempt } from '@/editor/page-list-cache';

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
  deletedPath = null;
  emit();
  return documentPath;
}

export function getNoteWindowDeletedDoc(): string | null {
  return deletedPath;
}

export function subscribeNoteWindowDeleted(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function __resetNoteWindowDeletedForTests(): void {
  deletedPath = null;
  emit();
}
