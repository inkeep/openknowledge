import { EditorState } from '@codemirror/state';
import { type DecorationSet, EditorView } from '@codemirror/view';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { FLASH_DURATION_MS } from './flash-shared';
import { OK_LANDING_FLASH_CLASS } from './landing-flash-shared';
import { flashSourceLanding, landingFlashField, landingFlashSource } from './landing-flash-source';

function mountedView(selection?: { anchor: number }) {
  const view = new EditorView({
    state: EditorState.create({
      doc: 'alpha\nbeta\ngamma',
      selection,
      extensions: [landingFlashSource()],
    }),
    parent: document.body,
  });
  onTestFinished(() => view.destroy());
  return view;
}

function ranges(set: DecorationSet): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  const cursor = set.iter();
  while (cursor.value) {
    out.push({ from: cursor.from, to: cursor.to });
    cursor.next();
  }
  return out;
}

describe('landing flash — source', () => {
  test('flashes the landed range at a precise grade', () => {
    const view = mountedView();
    flashSourceLanding(view, 0, 5, 'exact');
    expect(ranges(view.state.field(landingFlashField))).toEqual([{ from: 0, to: 5 }]);
  });

  test('suppresses the flash at a clamped grade', () => {
    const view = mountedView();
    flashSourceLanding(view, 0, 5, 'clamped');
    expect(view.state.field(landingFlashField).size).toBe(0);
  });

  test('suppresses the flash at an unverified ordinal grade', () => {
    const view = mountedView();
    flashSourceLanding(view, 0, 5, 'ordinal');
    expect(view.state.field(landingFlashField).size).toBe(0);
  });

  test('clears the flash after the shared duration', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const view = mountedView();
    flashSourceLanding(view, 0, 5, 'exact');
    expect(view.state.field(landingFlashField).size).toBe(1);
    vi.advanceTimersByTime(FLASH_DURATION_MS);
    expect(view.state.field(landingFlashField).size).toBe(0);
  });

  test('maps the flash through a later document change', () => {
    const view = mountedView();
    flashSourceLanding(view, 6, 10, 'exact');
    view.dispatch({ changes: { from: 0, insert: 'XX' } });
    expect(ranges(view.state.field(landingFlashField))).toEqual([{ from: 8, to: 12 }]);
  });

  test('never changes the selection', () => {
    const view = mountedView({ anchor: 3 });
    const before = view.state.selection.main;
    flashSourceLanding(view, 6, 10, 'exact');
    const after = view.state.selection.main;
    expect(after.anchor).toBe(before.anchor);
    expect(after.head).toBe(before.head);
  });

  test('clamps an out-of-range target to the document', () => {
    const view = mountedView();
    flashSourceLanding(view, 0, 99999, 'exact');
    const [range] = ranges(view.state.field(landingFlashField));
    expect(range?.to).toBe(view.state.doc.length);
  });

  test('a superseding landing replaces the prior flash', () => {
    const view = mountedView();
    flashSourceLanding(view, 0, 5, 'exact');
    flashSourceLanding(view, 6, 10, 'exact');
    expect(ranges(view.state.field(landingFlashField))).toEqual([{ from: 6, to: 10 }]);
  });

  test('landingFlashSource wires the field into a state', () => {
    const state = EditorState.create({ doc: 'x', extensions: [landingFlashSource()] });
    expect(state.field(landingFlashField).size).toBe(0);
  });

  test('paints the shared landing-flash class onto the landed range in the DOM', () => {
    const view = mountedView();
    flashSourceLanding(view, 0, 5, 'exact');
    expect(view.dom.querySelector(`.${OK_LANDING_FLASH_CLASS}`)?.textContent).toBe('alpha');
  });

  test('removes the flashed class from the DOM after the shared duration', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const view = mountedView();
    flashSourceLanding(view, 0, 5, 'exact');
    expect(view.dom.querySelector(`.${OK_LANDING_FLASH_CLASS}`)).not.toBeNull();
    vi.advanceTimersByTime(FLASH_DURATION_MS);
    expect(view.dom.querySelector(`.${OK_LANDING_FLASH_CLASS}`)).toBeNull();
  });
});
