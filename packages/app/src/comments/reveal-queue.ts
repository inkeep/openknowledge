import { requestDocPanelTab } from '@/components/doc-panel-events';
import type { PanelScope } from '@/components/PanelScopeHeader';
import { routeNoteWindowActionToMain } from '@/lib/note-window-main-actions';
import { pageEvent } from '@/lib/page-event';

const commentScope = pageEvent<PanelScope>('openknowledge:comments-scope');

let pendingScope: PanelScope | null = null;

export function consumePendingCommentScope(): PanelScope | null {
  const pending = pendingScope;
  pendingScope = null;
  return pending;
}

export function subscribeCommentScopeRequests(onRequest: (scope: PanelScope) => void): () => void {
  return commentScope.subscribe((scope) => {
    pendingScope = null;
    onRequest(scope);
  });
}

export function revealComments(scope: PanelScope, documentPath?: string): void {
  if (
    documentPath !== undefined &&
    typeof window !== 'undefined' &&
    routeNoteWindowActionToMain(
      { kind: 'reveal-comments', documentPath, scope: scope === 'project' ? 'queue' : 'doc' },
      window,
    )
  )
    return;
  pendingScope = scope;
  requestDocPanelTab('comments');
  commentScope.emit(scope);
}

export function revealQueue(documentPath?: string): void {
  revealComments('project', documentPath);
}
