import { expect, onTestFinished, test, vi } from 'vitest';
import { installEditorLifecycleFlush, RESUME_THROTTLE_MS } from './install-editor-lifecycle-flush';

function openTab() {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible' as DocumentVisibilityState,
  });
  const clock = { now: 10_000 };
  const onHide = vi.fn();
  const onVisible = vi.fn();
  const onResume = vi.fn();
  const uninstall = installEditorLifecycleFlush({
    onHide,
    onVisible,
    onResume,
    now: () => clock.now,
    win: win as Window,
    doc: doc as Document & typeof doc,
  });
  onTestFinished(uninstall);
  return {
    clock,
    onHide,
    onVisible,
    onResume,
    uninstall,
    focus: () => win.dispatchEvent(new Event('focus')),
    leave: () => win.dispatchEvent(new Event('pagehide')),
    turn: (visibility: DocumentVisibilityState) => {
      doc.visibilityState = visibility;
      doc.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

test('a page that is left is flushed, even if it was never hidden first', () => {
  const tab = openTab();

  tab.leave();

  expect(tab.onHide).toHaveBeenCalledTimes(1);
  expect(tab.onVisible).not.toHaveBeenCalled();
});

test('a tab that is hidden is flushed once, closing it included, and again the next time it is hidden', () => {
  const tab = openTab();

  tab.turn('hidden');
  expect(tab.onHide).toHaveBeenCalledTimes(1);
  tab.leave();
  expect(tab.onHide).toHaveBeenCalledTimes(1);
  expect(tab.onVisible).not.toHaveBeenCalled();

  tab.turn('visible');
  expect(tab.onVisible).toHaveBeenCalledTimes(1);
  tab.turn('hidden');
  expect(tab.onHide).toHaveBeenCalledTimes(2);
});

test('coming back to the window asks once for a read from disk, and again only after a pause', () => {
  const tab = openTab();

  tab.turn('visible');
  tab.focus();
  expect(tab.onVisible).toHaveBeenCalledTimes(1);
  expect(tab.onResume).toHaveBeenCalledTimes(1);

  tab.clock.now += RESUME_THROTTLE_MS;
  tab.focus();
  expect(tab.onResume).toHaveBeenCalledTimes(2);
});

test('a window that takes focus while its page is hidden does not ask', () => {
  const tab = openTab();
  tab.turn('hidden');

  tab.focus();

  expect(tab.onResume).not.toHaveBeenCalled();
});

test('nothing is heard once uninstalled', () => {
  const tab = openTab();
  tab.uninstall();

  tab.focus();
  tab.turn('visible');
  tab.turn('hidden');
  tab.leave();

  for (const heard of [tab.onHide, tab.onVisible, tab.onResume])
    expect(heard).not.toHaveBeenCalled();
});
