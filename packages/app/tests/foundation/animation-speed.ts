import { onTestFinished } from 'vitest';

const CLOSING = '[data-closed], [data-ending-style]';
const realAnimationFrame = requestAnimationFrame;
const started = new Set<Element>();

function followsStyles(animation: Animation) {
  const fromStyles = animation instanceof CSSAnimation || animation instanceof CSSTransition;
  return fromStyles && animation.timeline === document.timeline;
}

function startedButNotClosing({ effect }: Animation) {
  const target = effect instanceof KeyframeEffect ? effect.target : null;
  return target !== null && started.has(target) && target.closest(CLOSING) === null;
}

async function quickenStarted() {
  const animations = document.getAnimations().filter(startedButNotClosing).filter(followsStyles);
  started.clear();
  await Promise.allSettled(animations.map(({ ready }) => ready));
  for (const animation of animations) animation.playbackRate = 10;
}

function noteStart({ target }: AnimationEvent | TransitionEvent) {
  if (!(target instanceof Element)) return;
  if (started.size === 0) realAnimationFrame(quickenStarted);
  started.add(target);
}

function quickenAnimations() {
  addEventListener('animationstart', noteStart, true);
  addEventListener('transitionrun', noteStart, true);
}

export function playAnimationsAtTheirOwnSpeed() {
  removeEventListener('animationstart', noteStart, true);
  removeEventListener('transitionrun', noteStart, true);
  onTestFinished(quickenAnimations);
}

quickenAnimations();
