import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';

// precedent #project-scope-as-one-unit app-wide: a menu request for the paste the page has not received yet
let plainPasteRequested = false;
// precedent #project-scope-as-one-unit app-wide: one set of request listeners per page
let watchingPastes = false;
// precedent #project-scope-as-one-unit app-wide: the paste events that answer a menu request
const requestedPastes = new WeakSet<Event>();

function takeRequest(event: Event): void {
  if (plainPasteRequested) requestedPastes.add(event);
  plainPasteRequested = false;
}

function dropRequest(): void {
  plainPasteRequested = false;
}

function requestPlainPaste(): void {
  plainPasteRequested = true;
  if (watchingPastes) return;
  watchingPastes = true;
  window.addEventListener('paste', takeRequest, true);
  window.addEventListener('keydown', dropRequest, true);
  window.addEventListener('pointerdown', dropRequest, true);
}

export function isRequestedPlainPaste(event: Event): boolean {
  return requestedPastes.has(event);
}

export function installPasteWithoutFormattingMenuRoute(
  menu: NonNullable<OkDesktopBridge['menu']>,
): () => void {
  return subscribeLocalMenuAction(['paste-without-formatting'], () => {
    requestPlainPaste();
    void menu.dispatch({ kind: 'role', role: 'pasteAndMatchStyle' }).catch(() => {});
  });
}
