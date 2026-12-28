import { type Extension, type Range, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin } from '@codemirror/view';
import type { ResolveConfidence } from '../mode-switch-position-resolver';
import { FLASH_DURATION_MS } from './flash-shared';

const addLandingFlash = StateEffect.define<Range<Decoration>>();
const removeLandingFlash = StateEffect.define<null>();

const landingMark = Decoration.mark({ class: 'ok-landing-flash' });

export const landingFlashField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(addLandingFlash)) {
        next = Decoration.set(effect.value);
      } else if (effect.is(removeLandingFlash)) {
        next = Decoration.none;
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const removalTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();

function cancelRemoval(view: EditorView): void {
  clearTimeout(removalTimers.get(view));
  removalTimers.delete(view);
}

const landingFlashCleanup = ViewPlugin.define((view) => ({
  destroy: () => cancelRemoval(view),
}));

export function markSearchHit(
  view: EditorView,
  from: number,
  to: number,
  signal: AbortSignal,
): void {
  cancelRemoval(view);
  const mark = Decoration.mark({ class: 'cm-searchMatch cm-searchMatch-selected' });
  view.dispatch({
    selection: { anchor: to },
    effects: [
      EditorView.scrollIntoView(from, { y: 'center' }),
      addLandingFlash.of(mark.range(from, to)),
    ],
  });
  signal.addEventListener('abort', () => view.dispatch({ effects: removeLandingFlash.of(null) }));
}

export function flashSourceLanding(
  view: EditorView,
  from: number,
  to: number,
  grade: ResolveConfidence,
): void {
  if (grade === 'clamped' || grade === 'ordinal') return;
  const end = Math.min(to, view.state.doc.length);
  if (end <= from) return;
  view.dispatch({ effects: addLandingFlash.of(landingMark.range(from, end)) });

  cancelRemoval(view);
  const timer = setTimeout(() => {
    removalTimers.delete(view);
    view.dispatch({ effects: removeLandingFlash.of(null) });
  }, FLASH_DURATION_MS);
  removalTimers.set(view, timer);
}

export function landingFlashSource(): Extension {
  return [landingFlashField, landingFlashCleanup];
}
