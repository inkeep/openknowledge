import { pollingState } from '@inkeep/openknowledge-core/cloud-constants';
import { subscribeToReturn } from './return-refresh';

type InputModality = 'keyboard' | 'pointer' | 'touch';

// precedent #project-scope-as-one-unit app-wide: the last input device belongs to the page, not to a brain
let inputModality: InputModality = 'pointer';
// precedent #project-scope-as-one-unit app-wide: the last press belongs to the window, not to a brain
let lastPressWasOnPage = false;
// precedent #project-scope-as-one-unit app-wide: one set of document listeners per page
let inputModalityTracked = false;
// precedent #project-scope-as-one-unit app-wide: the pointer position belongs to the page
const pointerPosition = { x: 0, y: 0, version: 0 };
const resumeListeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: activity and visibility belong to the window across brain switches.
const activity = { at: Date.now(), tick: performance.now(), suspended: false };

export function resetPageActivity(): void {
  activity.at = Date.now();
  activity.tick = performance.now();
  activity.suspended = document.visibilityState === 'hidden';
}

export function pageIdleMs(): number {
  return Math.max(Date.now() - activity.at, performance.now() - activity.tick);
}

function recordActivity(): void {
  if (resumeListeners.size === 0 || document.visibilityState === 'hidden') return;
  const returning = activity.suspended || pollingState(pageIdleMs()) !== 'active';
  resetPageActivity();
  if (!returning) return;
  const pending = [...resumeListeners];
  for (const resume of pending) resume();
}

export function resumeAfterUnlock(): void {
  activity.suspended = true;
  recordActivity();
}

export function subscribeToPollingResume(listener: () => void): () => void {
  trackInputModality();
  if (resumeListeners.size === 0) resetPageActivity();
  resumeListeners.add(listener);
  return () => {
    resumeListeners.delete(listener);
  };
}

function trackPointerPosition(event: PointerEvent): void {
  if (event.pointerType === 'touch') return;
  if (event.clientX === pointerPosition.x && event.clientY === pointerPosition.y) return;
  pointerPosition.x = event.clientX;
  pointerPosition.y = event.clientY;
  pointerPosition.version += 1;
}

export function trackInputModality(): void {
  if (inputModalityTracked) return;
  inputModalityTracked = true;
  subscribeToReturn(recordActivity);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') activity.suspended = true;
  });
  document.addEventListener('wheel', recordActivity, { capture: true, passive: true });
  document.addEventListener(
    'pointerdown',
    (event) => {
      inputModality = event.pointerType === 'touch' ? 'touch' : 'pointer';
      lastPressWasOnPage =
        event.target instanceof Element && event.target.closest('[data-ok-activity-host]') !== null;
      recordActivity();
    },
    true,
  );
  document.addEventListener('pointerover', trackPointerPosition, true);
  document.addEventListener(
    'pointermove',
    (event) => {
      trackPointerPosition(event);
      recordActivity();
      if (event.pointerType === 'touch') return;
      if (event.movementX !== 0 || event.movementY !== 0) inputModality = 'pointer';
    },
    true,
  );
  document.addEventListener(
    'keydown',
    () => {
      inputModality = 'keyboard';
      recordActivity();
    },
    true,
  );
}

export function lastInputWasKeyboard(): boolean {
  return inputModality === 'keyboard';
}

export function lastInputWasTouch(): boolean {
  return inputModality === 'touch';
}

export function lastInputWasPressOnPage(): boolean {
  return lastPressWasOnPage && !lastInputWasKeyboard();
}

export function getPointerPositionVersion(): number {
  return pointerPosition.version;
}
