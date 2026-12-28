import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { holdDesktopClose } from '@/lib/desktop-close';
import { subscribeToDocPersisted } from '@/lib/documents-events';
import { desktopWindowKind } from '@/lib/note-window-mode';

export type LocalSingleFileHost = 'desktop' | 'browser';

let browserSession = false;
let servedSingleFile = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function readLocalSingleFileHost(): LocalSingleFileHost | null {
  if (desktopWindowKind() === 'lone-file') return 'desktop';
  return browserSession ? 'browser' : null;
}

export function setBrowserSingleFileSession(next: boolean): void {
  if (browserSession === next) return;
  browserSession = next;
  notify();
}

export function setServedSingleFile(next: boolean): void {
  if (servedSingleFile === next) return;
  servedSingleFile = next;
  notify();
}

function readServedSingleFile(): boolean {
  return servedSingleFile;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLocalSingleFileHost(): LocalSingleFileHost | null {
  return useSyncExternalStore(subscribe, readLocalSingleFileHost, readLocalSingleFileHost);
}

export function useServedSingleFile(): boolean {
  return useSyncExternalStore(subscribe, readServedSingleFile, readServedSingleFile);
}

let stopWatching: (() => void) | undefined;

function preventClose(event: BeforeUnloadEvent) {
  event.preventDefault();
}

function clearWriteFailure() {
  stopWatching?.();
  stopWatching = undefined;
  window.removeEventListener('beforeunload', preventClose);
  holdDesktopClose('file', false);
}

export function holdUnwrittenFile(path: string) {
  if (stopWatching) return;
  window.addEventListener('beforeunload', preventClose);
  holdDesktopClose('file', true);
  stopWatching = subscribeToDocPersisted((saved) => {
    if (saved === path) clearWriteFailure();
  });
}

export function holdsUnwrittenFile(): boolean {
  return stopWatching !== undefined;
}

registerBrainScopeReset(() => {
  if (stopWatching) clearWriteFailure();
  setServedSingleFile(false);
  setBrowserSingleFileSession(false);
});
