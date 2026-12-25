import { expect, onTestFinished } from 'vitest';
import { page } from 'vitest/browser';
import { docTabId, editorTabSessionItem, writeEditorTabSession } from '@/editor/editor-tabs';
import { localBrainScope } from '@/editor/stored-names.test-helper';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';

export async function openBrainWindowWithTabs(
  options: Pick<BrainWindowOptions, 'viewport' | 'documents' | 'answerRequest'>,
  openDocuments: readonly string[],
  activeDocument: string,
  textDocuments: readonly string[] = [],
  besideDocuments: readonly string[] = [],
) {
  const brainId = crypto.randomUUID();
  const session = editorTabSessionItem(localBrainScope(brainId));
  onTestFinished(() => {
    session?.remove();
  });
  await openBrainWindow({
    ...options,
    brainId,
    beforeStart() {
      const panes = [
        { documents: openDocuments, active: activeDocument },
        ...besideDocuments.map((path) => ({ documents: [path], active: path })),
      ];
      writeEditorTabSession(session, {
        updatedAt: null,
        focusedPaneId: 'pane-1',
        panes: panes.map(({ documents, active }, index) => ({
          id: `pane-${index + 1}`,
          openTabs: documents.map(docTabId),
          pinnedTabIds: [],
          textTabIds: textDocuments.filter((path) => documents.includes(path)).map(docTabId),
          activeTabId: docTabId(active),
          size: 100 / panes.length,
        })),
      });
    },
  });
  const tab = page.getByRole('button', { name: activeDocument, exact: true });
  const element = await tab.findElement();
  expect(element.closest('[data-editor-tab-sortable]')?.getAttribute('aria-current')).toBe('page');
  return tab;
}
