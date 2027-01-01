import { expect, onTestFinished, test } from 'vitest';

const STYLES = `
  @keyframes test-open { from { opacity: 0 } }
  @keyframes test-close { to { opacity: 0 } }
  .test-popup { animation: test-open 10s }
  .test-popup[data-closed] { animation: test-close 10s }
`;

function popup() {
  const element = document.createElement('div');
  element.className = 'test-popup';
  return element;
}

const speedsOf = (element: Element) =>
  element.getAnimations().map(({ playbackRate }) => playbackRate);

test('what closes in the very frame it started to open in keeps its own speed, and what opens beside it plays fast', async () => {
  const style = document.createElement('style');
  style.textContent = STYLES;
  const closing = popup();
  const opening = popup();
  closing.addEventListener('animationstart', () => closing.setAttribute('data-closed', ''), {
    once: true,
  });
  const scene = document.createElement('div');
  scene.append(style, closing, opening);
  onTestFinished(() => scene.remove());
  document.body.append(scene);

  await expect.poll(() => speedsOf(opening)).toEqual([10]);
  expect(speedsOf(closing)).toEqual([1]);
});
