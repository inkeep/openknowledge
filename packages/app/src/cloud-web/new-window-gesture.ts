import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import {
  type BrainIdentity,
  parseCloudBrainId,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { type WindowTarget, WindowTargetSchema } from '@inkeep/openknowledge-core/shell-bridge';
import { clients } from '@/lib/data/clients/installed-clients';
import { type ClickModifiers, isPlainActivation } from './brain-switch';
import { landingBridge } from './desktop-window/window-bridge';
import { unavailableCause } from './this-mac-brain-availability';

const WINDOW_TARGET_ATTRIBUTE = 'data-window-target';
const OPENED_IN_NEW_WINDOW = 'opened-in-new-window';
const DOCUMENT_CONTENT = '.ProseMirror, .cm-editor';

export type NewWindowGestureTarget =
  | { readonly target: WindowTarget }
  | { readonly activate: () => void };

export function isNewWindowGesture(event: ClickModifiers & Pick<MouseEvent, 'type'>): boolean {
  if (event.type === 'auxclick') return event.button === 1;
  return event.button === 0 && !isPlainActivation(event);
}

export function cloudBrainOf(rawBrainId: string): BrainIdentity | null {
  const brainId = parseCloudBrainId(rawBrainId);
  const server = clients().cloudServer;
  return brainId === undefined || server === null ? null : { host: 'cloud', server, brainId };
}

export function mayOpenInNewWindow(brain: LocalListedBrain): boolean {
  return unavailableCause(brain.availability) === undefined;
}

export function newWindowBrainOf(brain: LocalListedBrain): BrainIdentity | null {
  if (!mayOpenInNewWindow(brain)) return null;
  const brainId = parseDeviceBrainId(brain.id);
  return brainId === undefined ? null : { host: 'device', brainId };
}

export const THIS_COMPUTER_HOME: WindowTarget = { kind: 'home', place: { host: 'device' } };

export function workspaceHomeOf(accountId: string, workspaceId: string): WindowTarget | null {
  const server = clients().cloudServer;
  return server === null
    ? null
    : { kind: 'home', place: { host: 'cloud', account: { server, accountId }, workspaceId } };
}

export function openBrainInNewWindow(brain: BrainIdentity): void {
  void landingBridge().openWindow({ kind: 'brain', brain });
}

export function openLocalBrainInNewWindow(brainId: string): void {
  const parsed = parseDeviceBrainId(brainId);
  if (parsed !== undefined) openBrainInNewWindow({ host: 'device', brainId: parsed });
}

export interface WindowTargetMarker {
  readonly 'data-window-target'?: string;
}

export function windowTargetMarker(target: WindowTarget | null): WindowTargetMarker {
  return target === null ? {} : { [WINDOW_TARGET_ATTRIBUTE]: JSON.stringify(target) };
}

export function brainLinkMarker(brain: BrainIdentity): WindowTargetMarker {
  return windowTargetMarker({ kind: 'brain', brain });
}

export function newWindowMarkerOf(brain: LocalListedBrain): WindowTargetMarker {
  const identity = newWindowBrainOf(brain);
  return identity === null ? {} : brainLinkMarker(identity);
}

export function answerNewWindowGesture(event: MouseEvent, target: NewWindowGestureTarget): void {
  event.preventDefault();
  event.stopPropagation();
  if ('target' in target) void landingBridge().openWindow(target.target);
  else target.activate();
}

function appLinkOf(event: MouseEvent): HTMLAnchorElement | null {
  for (const target of event.composedPath()) {
    if (!(target instanceof HTMLAnchorElement) || target.href === '') continue;
    if (target.closest(DOCUMENT_CONTENT) !== null) return null;
    return new URL(target.href).origin === window.location.origin ? target : null;
  }
  return null;
}

export function whenOpenedInNewWindow(listener: () => void) {
  return (container: HTMLElement | null) => {
    container?.addEventListener(OPENED_IN_NEW_WINDOW, listener);
    return () => container?.removeEventListener(OPENED_IN_NEW_WINDOW, listener);
  };
}

export function watchNewWindowGestures(root: Document): () => void {
  const listener = (event: MouseEvent) => {
    if (!isNewWindowGesture(event)) return;
    const link = appLinkOf(event);
    if (link === null) return;
    const marker = link.getAttribute(WINDOW_TARGET_ATTRIBUTE);
    if (marker === null) {
      answerNewWindowGesture(event, { activate: () => link.click() });
      return;
    }
    answerNewWindowGesture(event, { target: WindowTargetSchema.parse(JSON.parse(marker)) });
    link.dispatchEvent(new Event(OPENED_IN_NEW_WINDOW, { bubbles: true }));
  };
  root.addEventListener('click', listener, true);
  root.addEventListener('auxclick', listener, true);
  return () => {
    root.removeEventListener('click', listener, true);
    root.removeEventListener('auxclick', listener, true);
  };
}
