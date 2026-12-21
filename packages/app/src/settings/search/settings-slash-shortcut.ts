import { useSyncExternalStore } from 'react';
import { localItem } from '@/lib/browser-storage/web-storage';

const slashShortcutItem = localItem('ok-settings-slash-shortcut-v1', {
  per: 'app',
  because: 'a single-key shortcut gets in the way on this computer, whichever account is signed in',
});

const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: the shortcut applies across brains in this window.
let unsavedChoice: boolean | undefined;

function isSettingsSlashShortcutOn(): boolean {
  return unsavedChoice ?? slashShortcutItem.read() !== 'off';
}

function setUnsavedChoice(choice: boolean | undefined) {
  unsavedChoice = choice;
  for (const listener of listeners) listener();
}

export function saveSettingsSlashShortcut(on: boolean): boolean {
  const saved = on ? slashShortcutItem.remove() : slashShortcutItem.write('off');
  setUnsavedChoice(saved ? undefined : on);
  return saved;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

if (typeof globalThis.addEventListener === 'function') {
  slashShortcutItem.watch(() => setUnsavedChoice(undefined));
}

export function useSettingsSlashShortcut(): boolean {
  return useSyncExternalStore(subscribe, isSettingsSlashShortcutOn, () => true);
}
