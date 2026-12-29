import { blockKey, enclosingBlock, endStepsAtRestore } from '@inkeep/openknowledge-core/bridge';
import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import * as Y from 'yjs';
import { undoManagerOf } from '../undo-isolation';

type Step = Y.UndoManager['undoStack'][number];

function endReplacedSteps(history: Y.UndoManager, changedBlocks: unknown): void {
  const page = history.scope.find((type) => type instanceof Y.XmlFragment);
  if (!page || !Array.isArray(changedBlocks)) {
    history.clear();
    return;
  }

  const changed = new Set<unknown>(changedBlocks);

  const survives = (step: Step): boolean => {
    for (const changes of [step.insertions, step.deletions]) {
      for (const [client, ranges] of changes.clients) {
        for (const { clock, len } of ranges) {
          for (let at = clock; at < clock + len; ) {
            const item = Y.getItem(history.doc.store, Y.createID(client, at));
            let block = item.parent === page ? item : enclosingBlock(item.parent, page);
            while (block?.redone) block = Y.getItem(history.doc.store, block.redone);
            if (!block || block.deleted || changed.has(blockKey(block))) return false;
            at = item.id.clock + item.length;
          }
        }
      }
    }
    return true;
  };

  history.stopCapturing();
  const { undoStack, redoStack } = history;
  const keep = new Set([...undoStack, ...redoStack].filter(survives));
  if (keep.size === undoStack.length + redoStack.length) return;
  history.undoStack = undoStack.filter((step) => !keep.has(step));
  history.redoStack = redoStack.filter((step) => !keep.has(step));
  try {
    history.clear();
  } finally {
    history.undoStack = undoStack.filter((step) => keep.has(step));
    history.redoStack = redoStack.filter((step) => keep.has(step));
  }
}

export const StepsEndAtRestore = Extension.create({
  name: 'stepsEndAtRestore',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        view({ state }) {
          const undoManager = undoManagerOf(state);
          if (!undoManager) return {};
          return {
            destroy: endStepsAtRestore(undoManager, (_, changed) =>
              endReplacedSteps(undoManager, changed),
            ),
          };
        },
      }),
    ];
  },
});
