// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { ConflictSnapshot } from './conflict-history';
import { ConflictHistory } from './conflict-history';

function snap(contents: string): ConflictSnapshot {
  return { file: { name: 'f.md', contents } };
}

function historyOf(first: string, ...pushed: readonly string[]): ConflictHistory {
  const history = new ConflictHistory(snap(first));
  for (const contents of pushed) history.push(snap(contents));
  return history;
}

describe('ConflictHistory', () => {
  test('undo steps back most recent first to the conflict as it opened, and no further', () => {
    const h = historyOf('initial', 'partial', 'all-done');

    expect(h.undo()?.file.contents).toBe('partial');
    expect([h.canUndo, h.canRedo]).toEqual([true, true]);
    expect(h.undo()?.file.contents).toBe('initial');
    expect(h.canUndo).toBe(false);
    expect(h.undo()).toBeNull();
    expect(h.current.file.contents).toBe('initial');
  });

  test('redo brings back the undone resolution byte for byte', () => {
    const bytes = 'content\x00\x01\nbyte-exact\r\n\tleading-tab   \n';
    const h = historyOf('initial', bytes);
    h.undo();
    expect(h.canRedo).toBe(true);

    expect(h.redo()?.file.contents).toBe(bytes);
    expect(h.current.file.contents).toBe(bytes);
    expect(h.canRedo).toBe(false);
    expect(h.redo()).toBeNull();
  });

  test('a resolution made after an undo replaces what could be redone', () => {
    const h = historyOf('initial', 'first');
    h.undo();
    h.push(snap('alternate'));

    expect(h.canRedo).toBe(false);
    expect(h.current.file.contents).toBe('alternate');
    expect(h.undo()?.file.contents).toBe('initial');
  });

  test('past its depth it drops the oldest resolutions, never the newest or the conflict as it opened', () => {
    const steps = Array.from({ length: 55 }, (_, index) => `step-${index}`);
    const h = historyOf('initial', ...steps);
    expect(h.current.file.contents).toBe('step-54');

    const undone: string[] = [];
    for (let back = h.undo(); back !== null; back = h.undo()) undone.push(back.file.contents);

    expect(undone.at(0)).toBe('step-53');
    expect(undone.at(-1)).toBe('initial');
    expect(undone.slice(0, -1)).toEqual(steps.slice(-undone.length, -1).reverse());
    expect(undone.length).toBeLessThan(steps.length);
  });

  test('reset gives the conflict as it opened its diff, so undoing to it can show one', () => {
    const h = historyOf('initial', 'resolved');
    const [actions, markerRows] = [[], []];
    h.reset({ ...snap('initial'), actions, markerRows });

    expect(h.undo()).toEqual({ ...snap('initial'), actions, markerRows });
    expect(h.undo()).toBeNull();
  });
});
