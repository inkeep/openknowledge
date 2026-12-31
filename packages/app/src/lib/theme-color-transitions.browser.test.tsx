import { act, render } from '@testing-library/react';
import { assert, expect, onTestFinished, test } from 'vitest';
import { cdp } from 'vitest/browser';
import { playAnimationsAtTheirOwnSpeed } from '../../tests/foundation/animation-speed';
import { useThemeColorTransitions } from './theme-color-transitions';

const root = document.documentElement;

function Transitions({ ready }: { ready: boolean }) {
  useThemeColorTransitions(ready);
  return null;
}

function transitionsOf(element: Element): CSSTransition[] {
  return element.getAnimations().filter((animation) => animation instanceof CSSTransition);
}

const transitioning = (element: Element) =>
  transitionsOf(element).map(({ transitionProperty }) => transitionProperty);

const backgroundOf = (element: Element) => getComputedStyle(element).backgroundColor;

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

const fadeEnded = () => Promise.all(transitionsOf(root).map(({ finished }) => finished));

function addElement(style: string): HTMLElement {
  const element = document.createElement('div');
  element.style.cssText = style;
  document.body.append(element);
  onTestFinished(() => element.remove());
  void getComputedStyle(element).color;
  return element;
}

async function elementChangingColor(): Promise<CSSTransition> {
  const element = addElement('color: rgb(0, 0, 0); transition: color 60s linear');
  const started = new Promise((resolve) => {
    element.addEventListener('transitionrun', resolve, { once: true });
  });
  element.style.color = 'rgb(255, 0, 0)';
  const [transition] = transitionsOf(element);
  assert(transition, 'the element started its own color transition');
  await started;
  await nextFrame();
  return transition;
}

const setMotion = (value: 'no-preference' | 'reduce') =>
  cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });

test('a theme fades the page once it is ready, no element lags behind it, and nothing else is cut short', async () => {
  playAnimationsAtTheirOwnSpeed();
  await setMotion('no-preference');
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });

  const view = render(<Transitions ready={false} />);
  await act(nextFrame);
  root.classList.add('dark');
  expect(transitioning(root)).toEqual([]);
  root.classList.remove('dark');
  view.rerender(<Transitions ready />);
  await act(nextFrame);

  const plain = addElement('background-color: var(--background)');
  const light = backgroundOf(plain);
  const slow = addElement(
    'background-color: var(--background); border-color: var(--border); transition: background-color 60s linear, border-color 60s linear, transform 60s linear',
  );
  slow.style.transform = 'translateX(1px)';
  expect(transitioning(slow)).toEqual(['transform']);

  root.classList.add('dark');
  expect(transitioning(root)).toContain('--background');
  await fadeEnded();
  expect(backgroundOf(plain)).not.toBe(light);
  await expect.poll(() => backgroundOf(slow)).toBe(backgroundOf(plain));
  expect(transitioning(slow)).toEqual(['transform']);

  root.classList.remove('dark');
  await fadeEnded();
  await expect.poll(async () => (await elementChangingColor()).playState).toBe('running');

  const duringSwitch = await elementChangingColor();
  root.setAttribute('data-color-theme', 'catppuccin-latte');
  expect(transitioning(root)).toContain('--background');
  await fadeEnded();
  expect(duringSwitch.playState).toBe('idle');

  await setMotion('reduce');
  root.removeAttribute('data-color-theme');
  expect(transitioning(root)).toEqual([]);
  await nextFrame();
  const afterInstant = await elementChangingColor();
  expect(afterInstant.playState).toBe('running');

  root.setAttribute('class', root.getAttribute('class') ?? '');
  await nextFrame();
  expect(afterInstant.playState).toBe('running');
});
