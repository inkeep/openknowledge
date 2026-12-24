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
      const paneId = 'pane-1';
      writeEditorTabSession(session, {
        updatedAt: null,
        focusedPaneId: paneId,
        panes: [
          {
            id: paneId,
            openTabs: openDocuments.map(docTabId),
            pinnedTabIds: [],
            textTabIds: textDocuments.map(docTabId),
            activeTabId: docTabId(activeDocument),
            size: 100,
          },
        ],
      });
    },
  });
  const tab = page.getByRole('button', { name: activeDocument, exact: true });
  const element = await tab.findElement();
  expect(element.closest('[data-editor-tab-sortable]')?.getAttribute('aria-current')).toBe('page');
  return tab;
}
