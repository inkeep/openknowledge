import { onTestFinished } from 'vitest';

const CLOSING = '[data-closed], [data-ending-style]';

function followsStyles(animation: Animation) {
  const fromStyles = animation instanceof CSSAnimation || animation instanceof CSSTransition;
  return fromStyles && animation.timeline === document.timeline;
}

async function quicken({ target, pseudoElement }: AnimationEvent | TransitionEvent) {
  if (!(target instanceof Element) || target.closest(CLOSING) !== null) return;
  const started = target.getAnimations({ subtree: pseudoElement !== '' }).filter(followsStyles);
  await Promise.allSettled(started.map((animation) => animation.ready));
  for (const animation of started) animation.playbackRate = 10;
}

function quickenAnimations() {
  addEventListener('animationstart', quicken, true);
  addEventListener('transitionrun', quicken, true);
}

export function playAnimationsAtTheirOwnSpeed() {
  removeEventListener('animationstart', quicken, true);
  removeEventListener('transitionrun', quicken, true);
  onTestFinished(quickenAnimations);
}

quickenAnimations();
