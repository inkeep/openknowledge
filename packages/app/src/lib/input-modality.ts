import { subscribeToReturn } from './return-refresh';

type InputModality = 'keyboard' | 'pointer' | 'touch';

// precedent #project-scope-as-one-unit app-wide: the last input device belongs to the page, not to a brain
let inputModality: InputModality = 'pointer';
// precedent #project-scope-as-one-unit app-wide: one set of document listeners per page
let inputModalityTracked = false;
// precedent #project-scope-as-one-unit app-wide: the pointer position belongs to the page
const pointerPosition = { x: 0, y: 0, version: 0 };
const activityListeners = new Set<(idleMs: number) => void>();
// precedent #project-scope-as-one-unit app-wide: interaction time belongs to this page across brain switches.
let lastActivityAt = Date.now();

export function pageIdleMs(): number {
  return Date.now() - lastActivityAt;
}

function recordActivity(): void {
  if (activityListeners.size === 0) return;
  const now = Date.now();
  const idleMs = now - lastActivityAt;
  lastActivityAt = now;
  for (const listener of activityListeners) listener(idleMs);
}

export function subscribeToPageActivity(listener: (idleMs: number) => void): () => void {
  trackInputModality();
  if (activityListeners.size === 0) lastActivityAt = Date.now();
  activityListeners.add(listener);
  return () => {
    activityListeners.delete(listener);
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
  document.addEventListener('wheel', recordActivity, { capture: true, passive: true });
  document.addEventListener(
    'pointerdown',
    (event) => {
      inputModality = event.pointerType === 'touch' ? 'touch' : 'pointer';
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

export function getPointerPositionVersion(): number {
  return pointerPosition.version;
}
