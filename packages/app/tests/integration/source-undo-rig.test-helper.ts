import { EditorState } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import * as Y from 'yjs';
import { markdownSourceCollab } from '../../src/components/text-source-collab';
import { sourceModeSetup } from '../../src/editor/source-mode-setup';
import {
  createSourceUndoFlipExtension,
  setSourceViewUndoFlipActive,
} from '../../src/editor/source-undo-mode-flip';

const REMOTE_PROVIDER_ORIGIN = Object.freeze({ kind: 'source-undo-remote-provider' });

const CODEMIRROR_MOD_KEY = /Mac/.test(globalThis.navigator?.platform ?? '') ? 'metaKey' : 'ctrlKey';

export interface MountedSourceUndoEditor {
  view: EditorView;
  destroy: () => void;
}

export function mountSourceUndoEditor(opts: {
  ytext: Y.Text;
  parent: HTMLElement;
}): MountedSourceUndoEditor {
  const undoManager = new Y.UndoManager(opts.ytext);
  const view = new EditorView({
    state: EditorState.create({
      doc: opts.ytext.toString(),
      extensions: [
        sourceModeSetup,
        markdownSourceCollab(opts.ytext, undoManager),
        createSourceUndoFlipExtension({
          documentPath: 'source-undo-rig',
          ytext: opts.ytext,
          undoManager,
        }),
      ],
    }),
    parent: opts.parent,
  });
  setSourceViewUndoFlipActive(view, true);
  return { view, destroy: () => view.destroy() };
}

export function typeInSource(view: EditorView, text: string, at?: number): void {
  const pos = at ?? view.state.doc.length;
  view.dispatch({
    changes: { from: pos, insert: text },
    selection: { anchor: pos + text.length },
    userEvent: 'input.type',
  });
}

export function applyRemoteSourceEdit(local: Y.Doc, mutate: (ytext: Y.Text) => void): void {
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
  remote.transact(() => mutate(remote.getText('source')));
  const diff = Y.encodeStateAsUpdate(remote, Y.encodeStateVector(local));
  Y.applyUpdate(local, diff, REMOTE_PROVIDER_ORIGIN);
  remote.destroy();
}

export function runSourceUndo(view: EditorView): void {
  const modZ = new KeyboardEvent('keydown', { key: 'z', [CODEMIRROR_MOD_KEY]: true });
  if (!runScopeHandlers(view, modZ, 'editor')) {
    throw new Error('Mod-z reached no CodeMirror keymap binding on the production source wiring');
  }
}

export function runSourceRedo(view: EditorView): void {
  const modShiftZ = new KeyboardEvent('keydown', {
    key: 'Z',
    // oxlint-disable-next-line typescript/no-deprecated -- CodeMirror's keymap resolves a modified Shift+letter binding through the event's keyCode
    keyCode: 90,
    shiftKey: true,
    [CODEMIRROR_MOD_KEY]: true,
  });
  if (!runScopeHandlers(view, modShiftZ, 'editor')) {
    throw new Error(
      'Mod-Shift-z reached no CodeMirror keymap binding on the production source wiring',
    );
  }
}
