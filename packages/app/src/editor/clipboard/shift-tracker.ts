// precedent #project-scope-as-one-unit app-wide: the state of a key on the keyboard, which belongs to no project.
let shiftHeld = false;
// precedent #project-scope-as-one-unit app-wide: the window's one set of key listeners.
let watching = false;

function onKeyDown(event: KeyboardEvent): void {
  shiftHeld = event.shiftKey;
}

function onKeyUp(event: KeyboardEvent): void {
  if (event.key === 'Shift' || !event.shiftKey) shiftHeld = false;
}

function onBlur(): void {
  shiftHeld = false;
}

export function installShiftTracker(): void {
  if (watching || typeof window === 'undefined') return;
  watching = true;
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', onBlur, true);
}

export function isShiftHeld(): boolean {
  return shiftHeld;
}
