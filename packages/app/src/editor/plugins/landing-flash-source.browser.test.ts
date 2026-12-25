import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { FLASH_DURATION_MS } from './flash-shared';
import { OK_LANDING_FLASH_CLASS } from './landing-flash-shared';
import { flashSourceLanding, landingFlashSource } from './landing-flash-source';

function openLines() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const view = new EditorView({
    state: EditorState.create({
      doc: 'alpha\nbeta\ngamma',
      selection: { anchor: 3 },
      extensions: [landingFlashSource()],
    }),
    parent: document.body,
  });
  onTestFinished(() => {
    view.destroy();
    vi.useRealTimers();
  });
  const highlights = () => [...view.dom.querySelectorAll(`.${OK_LANDING_FLASH_CLASS}`)];
  return { view, highlights, highlighted: () => highlights().map((mark) => mark.textContent) };
}

test('highlights the lines landed on, follows them through an edit, then clears', () => {
  const { view, highlighted } = openLines();
  flashSourceLanding(view, 0, 5, 'exact');
  expect(highlighted()).toEqual(['alpha']);
  vi.advanceTimersByTime(FLASH_DURATION_MS / 2);

  flashSourceLanding(view, 6, 99_999, 'exact');
  expect(highlighted()).toEqual(['beta', 'gamma']);
  view.dispatch({ changes: { from: 0, insert: 'XX' } });
  expect(highlighted()).toEqual(['beta', 'gamma']);
  expect(view.state.selection.main).toMatchObject({ anchor: 5, head: 5 });

  vi.advanceTimersByTime(FLASH_DURATION_MS - 1);
  expect(highlighted()).toEqual(['beta', 'gamma']);
  vi.advanceTimersByTime(1);
  expect(highlighted()).toEqual([]);
});

test.for(['clamped', 'ordinal'] as const)(
  'highlights nothing when the landing is only a guess (%s)',
  (grade) => {
    const { view, highlighted } = openLines();
    flashSourceLanding(view, 0, 5, grade);
    expect(highlighted()).toEqual([]);
  },
);

test('the highlight moves, and stands still for a reader who asked for less motion', async () => {
  const { view, highlights } = openLines();
  flashSourceLanding(view, 0, 5, 'exact');
  const [highlight] = highlights();
  const motion = () => getComputedStyle(highlight).animationName;
  expect(motion()).not.toBe('none');

  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await expect.poll(motion).toBe('none');
  expect(getComputedStyle(highlight).boxShadow).not.toBe('none');
});
