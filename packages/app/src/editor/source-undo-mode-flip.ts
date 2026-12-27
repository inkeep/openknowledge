import type { Extension } from '@codemirror/state';
import { type EditorView, ViewPlugin } from '@codemirror/view';
import { endStepsAtRestore } from '@inkeep/openknowledge-core/bridge';
import type * as Y from 'yjs';
import { mark } from '@/lib/perf';

export interface SourceUndoFlipDeps {
  documentPath: string;
  ytext: Y.Text;
  undoManager: Y.UndoManager;
}

export interface SourceUndoFlipTracker {
  setSourceModeActive(active: boolean): void;
  destroy(): void;
}

export function createSourceUndoFlipTracker(deps: SourceUndoFlipDeps): SourceUndoFlipTracker {
  const { documentPath, ytext, undoManager } = deps;
  let active = false;
  let sawUntrackedRewrite = false;
  let destroyed = false;

  const handler = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (active) return;
    if (undoManager.trackedOrigins.has(transaction.origin)) return;
    sawUntrackedRewrite = true;
  };
  ytext.observe(handler);
  const stopEndingSteps = endStepsAtRestore(undoManager);

  return {
    setSourceModeActive(next: boolean) {
      if (destroyed) return;
      if (next === active) return;
      if (!next) {
        active = false;
        undoManager.stopCapturing();
        return;
      }
      if (sawUntrackedRewrite) {
        undoManager.clear();
        mark('ok/source-undo/flip-clear', { documentPath });
      }
      sawUntrackedRewrite = false;
      active = true;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      ytext.unobserve(handler);
      stopEndingSteps();
    },
  };
}

const trackerByView = new WeakMap<EditorView, SourceUndoFlipTracker>();

export function createSourceUndoFlipExtension(deps: SourceUndoFlipDeps): Extension {
  return ViewPlugin.define((view) => {
    const tracker = createSourceUndoFlipTracker(deps);
    trackerByView.set(view, tracker);
    return {
      destroy() {
        tracker.destroy();
      },
    };
  });
}

export function setSourceViewUndoFlipActive(view: EditorView, active: boolean): void {
  const tracker = trackerByView.get(view);
  if (!tracker) {
    throw new Error('createSourceUndoFlipExtension is not installed on this EditorView');
  }
  tracker.setSourceModeActive(active);
}
