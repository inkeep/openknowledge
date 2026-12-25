import { FORM_WRITE_ORIGIN } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { createSourceUndoFlipTracker } from './source-undo-mode-flip';

const OWN_WRITE = { kind: 'own-write' };

function markdownEditorHistory() {
  const doc = new Y.Doc();
  const ytext = doc.getText('source');
  const undoManager = new Y.UndoManager(ytext, { captureTimeout: 0 });
  undoManager.addTrackedOrigin(OWN_WRITE);
  const tracker = createSourceUndoFlipTracker({ documentPath: 'notes', ytext, undoManager });
  tracker.setSourceModeActive(true);
  const append = (origin: unknown) => (text: string) =>
    doc.transact(() => ytext.insert(ytext.length, text), origin);
  return {
    undoManager,
    text: () => ytext.toString(),
    type: append(OWN_WRITE),
    someoneElseWrites: append(FORM_WRITE_ORIGIN),
    showVisualEditor: (visual: boolean) => tracker.setSourceModeActive(!visual),
  };
}

test('a rewrite while the visual editor shows leaves nothing older to undo or redo', () => {
  const page = markdownEditorHistory();
  page.type('one');
  page.type(' two');
  page.undoManager.undo();
  expect(page.undoManager.canUndo()).toBe(true);
  expect(page.undoManager.canRedo()).toBe(true);

  page.showVisualEditor(true);
  page.someoneElseWrites(' rewritten');
  page.showVisualEditor(false);

  expect(page.undoManager.canUndo()).toBe(false);
  expect(page.undoManager.canRedo()).toBe(false);
  expect(page.text()).toBe('one rewritten');
});

test('typing after such a return can be undone, also after another look at the visual editor', () => {
  const page = markdownEditorHistory();
  page.showVisualEditor(true);
  page.someoneElseWrites('rewritten');
  page.showVisualEditor(false);

  page.type(' mine');
  page.showVisualEditor(true);
  page.showVisualEditor(false);
  page.undoManager.undo();

  expect(page.text()).toBe('rewritten');
});

test('a write by someone else while Markdown shows costs no undo after a look at the visual editor', () => {
  const page = markdownEditorHistory();
  page.type('mine');
  page.someoneElseWrites(' theirs');

  page.showVisualEditor(true);
  page.showVisualEditor(false);
  page.undoManager.undo();

  expect(page.text()).toBe(' theirs');
});

test('a paste that is still being written while the visual editor shows can be undone', () => {
  const page = markdownEditorHistory();
  page.type('first part');
  page.showVisualEditor(true);
  page.type(', second part');
  page.showVisualEditor(false);

  page.undoManager.undo();
  expect(page.text()).toBe('first part');
  page.undoManager.undo();
  expect(page.text()).toBe('');
});
