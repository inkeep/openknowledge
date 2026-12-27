import { endStepsAtRestore } from '@inkeep/openknowledge-core/bridge';
import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { undoManagerOf } from '../undo-isolation';

export const StepsEndAtRestore = Extension.create({
  name: 'stepsEndAtRestore',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        view({ state }) {
          const undoManager = undoManagerOf(state);
          return undoManager === undefined ? {} : { destroy: endStepsAtRestore(undoManager) };
        },
      }),
    ];
  },
});
