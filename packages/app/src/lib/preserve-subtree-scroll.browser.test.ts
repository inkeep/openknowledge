import { expect, onTestFinished, test } from 'vitest';
import { moveHostPreservingScroll, observeHostScrollRestore } from './preserve-subtree-scroll';

async function settleFrames() {
  for (let frame = 0; frame < 3; frame += 1) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
}

test.each([
  { name: 'puts the reader back after a move and a resize', written: null, kept: 1200 },
  { name: 'keeps a position set right after the move when it resizes', written: 40, kept: 40 },
])('a moved host $name', async ({ written, kept }) => {
  const host = document.createElement('div');
  host.style.height = '300px';
  const scroller = document.createElement('div');
  scroller.style.cssText = 'height: 100%; overflow-y: auto';
  const content = document.createElement('div');
  content.style.height = '3000px';
  scroller.append(content);
  host.append(scroller);
  const from = document.createElement('div');
  const to = document.createElement('div');
  from.append(host);
  document.body.append(from, to);
  const stop = observeHostScrollRestore(host, host);
  onTestFinished(() => {
    stop();
    from.remove();
    to.remove();
  });
  scroller.scrollTop = 1200;
  await settleFrames();

  moveHostPreservingScroll(host, to);
  expect(scroller.scrollTop).toBe(1200);
  if (written !== null) scroller.scrollTop = written;
  await settleFrames();
  host.style.height = '360px';
  await settleFrames();

  expect(scroller.clientHeight).toBe(360);
  expect(scroller.scrollTop).toBe(kept);
});
