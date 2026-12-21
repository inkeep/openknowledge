import { expect, onTestFinished, vi } from 'vitest';
import { cdp } from 'vitest/browser';

export const FADE = { duration: expect.closeTo(300, -2) };

const RUNNER_MEDIA_FEATURES = {
  'prefers-color-scheme': ['light', 'dark'],
  'prefers-reduced-motion': ['no-preference', 'reduce'],
  'forced-colors': ['none', 'active'],
  'prefers-contrast': ['no-preference', 'more', 'less', 'custom'],
} as const;

interface MediaFeature {
  readonly name: string;
  readonly value: string;
}

function shownMediaFeatures(): MediaFeature[] {
  return Object.entries(RUNNER_MEDIA_FEATURES).flatMap(([name, values]) =>
    values
      .filter((value) => matchMedia(`(${name}: ${value})`).matches)
      .map((value) => ({ name, value })),
  );
}

async function setMediaFeatures(features: readonly MediaFeature[]): Promise<void> {
  await cdp().send('Emulation.setEmulatedMedia', { features: [...features] });
}

async function emulateMotion(value: 'no-preference' | 'reduce'): Promise<void> {
  const onEntry = shownMediaFeatures();
  onTestFinished(() => setMediaFeatures(onEntry));
  await setMediaFeatures(
    onEntry.map((feature) =>
      feature.name === 'prefers-reduced-motion' ? { ...feature, value } : feature,
    ),
  );
}

export async function allowMotion(): Promise<void> {
  if (!matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    await emulateMotion('no-preference');
  }
  expect(matchMedia('(prefers-reduced-motion: no-preference)').matches).toBe(true);
}

export async function reduceMotion(): Promise<void> {
  await emulateMotion('reduce');
  expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
}

function wordElement(container: Element, word: string): Element {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof Text && node.data.split(/\s+/).includes(word) && node.parentElement) {
      return node.parentElement;
    }
  }
  throw new Error(`"${word}" is not shown`);
}

function wordAndAncestors(container: Element, word: string): Element[] {
  const chain: Element[] = [];
  for (
    let element: Element | null = wordElement(container, word);
    element !== null && container.contains(element);
    element = element.parentElement
  ) {
    chain.push(element);
  }
  return chain;
}

export function shownOpacity(container: Element, word: string): number {
  return wordAndAncestors(container, word).reduce(
    (opacity, element) => opacity * Number(getComputedStyle(element).opacity),
    1,
  );
}

export function fadesOn(container: Element, word: string) {
  return wordAndAncestors(container, word).flatMap((element) =>
    element
      .getAnimations()
      .filter((animation) => animation.playState !== 'finished')
      .map((animation) => ({ duration: animation.effect?.getTiming().duration })),
  );
}

async function setFadeClockRate(playbackRate: number): Promise<void> {
  await cdp().send('Animation.setPlaybackRate', { playbackRate });
}

export async function holdFades(): Promise<void> {
  onTestFinished(() => setFadeClockRate(1));
  await setFadeClockRate(0);
}

export async function untilSolid(container: Element, words: readonly string[]): Promise<void> {
  await setFadeClockRate(1);
  await vi.waitFor(
    () => {
      for (const word of words) expect(shownOpacity(container, word), word).toBe(1);
    },
    { timeout: 3000 },
  );
}
