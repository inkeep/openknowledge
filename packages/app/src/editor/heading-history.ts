import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { anchorFromHash, hashNamesDocument, urlHasLeftScopedBrain } from '@/lib/doc-hash';
import { focusPageForReading } from './document-scrollports';
import { editorScrollContainerOf } from './editor-cache';
import { runScrollNavigation } from './scroll-restore-coordination';
import type { EditorModeValue } from './use-editor-mode';

export function returnToPassageOnBack(
  documentPath: string,
  mode: EditorModeValue,
  editor: () => HTMLElement | null | undefined,
): () => void {
  function paneOf(passage: string, heading: string) {
    if (anchorFromHash(passage) || !anchorFromHash(heading) || urlHasLeftScopedBrain()) return;
    if (!hashNamesDocument(passage, documentPath) || !hashNamesDocument(heading, documentPath))
      return;
    const dom = editor();
    return dom && editorScrollContainerOf(dom);
  }
  return subscribeRoute(
    (left, _traversed, scroll) => {
      const top = scroll?.[mode];
      if (typeof top !== 'number') return;
      const pane = paneOf(currentRoute(), left);
      if (!pane) return;
      runScrollNavigation(documentPath, 'deep-link', () => {
        pane.scrollTop = top;
        if (pane.contains(document.activeElement)) focusPageForReading(pane);
      });
    },
    (from, to) => {
      const pane = paneOf(from, to);
      return pane ? { [mode]: pane.scrollTop } : undefined;
    },
  );
}
