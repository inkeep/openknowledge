import { t } from '@lingui/core/macro';
import { useState } from 'react';
import { localItem } from '@/lib/browser-storage/web-storage';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import { presentedPendingBrain, usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { toast, toastId } from '@/lib/toast';

const editorModeItem = localItem('ok-editor-mode-v1', {
  per: 'app',
  because:
    'the pre-paint script prepaint/app-prepaint.js reads this unscoped name before the window knows its brain or account',
});

export const EDITOR_MODE_VALUES = ['wysiwyg', 'source'] as const;

export type EditorModeValue = (typeof EDITOR_MODE_VALUES)[number];

const DEFAULT_MODE: EditorModeValue = 'wysiwyg';

declare global {
  interface Window {
    __OK_EDITOR_MODE__?: unknown;
  }
}

export function isEditorModeValue(raw: unknown): raw is EditorModeValue {
  return (EDITOR_MODE_VALUES as readonly unknown[]).includes(raw);
}

export function readPersistedMode(): EditorModeValue {
  const raw = editorModeItem.read();
  if (raw === null) return DEFAULT_MODE;
  if (isEditorModeValue(raw)) return raw;
  console.warn('[editor-mode] invalid persisted value, falling back to default', { raw });
  return DEFAULT_MODE;
}

export function readInitialMode(): EditorModeValue {
  const preloaded = window.__OK_EDITOR_MODE__;
  return isEditorModeValue(preloaded) ? preloaded : readPersistedMode();
}

export function persistMode(next: EditorModeValue): void {
  window.__OK_EDITOR_MODE__ = next;
  if (!editorModeItem.write(next)) console.warn('[editor-mode] persist failed');
}

export function useEditorMode(): readonly [EditorModeValue, (next: EditorModeValue) => void] {
  const [mode, setMode] = useState<EditorModeValue>(readInitialMode);

  function persistAndSet(next: EditorModeValue) {
    setMode(next);
    persistMode(next);
  }

  return [mode, persistAndSet] as const;
}

export function sourceModeHeld(): boolean {
  return presentedPendingBrain() !== null;
}

export function useSourceModeHeld(): boolean {
  return usePresentedPendingBrain() !== null;
}

export function announceSourceModeHeld(): void {
  toast.show({
    title: t`Markdown source`,
    tone: 'info',
    id: toastId('source-mode-held'),
    description: brainSetupUnavailableCopy(),
  });
}

export function useHeldEditorMode(
  initial: EditorModeValue,
): readonly [EditorModeValue, (next: EditorModeValue) => void] {
  const [chosen, setChosen] = useState<EditorModeValue>(initial);
  const held = useSourceModeHeld();
  if (held && chosen === 'source') setChosen('wysiwyg');
  const [choose] = useState(() => (next: EditorModeValue) => {
    if (next === 'source' && sourceModeHeld()) return;
    setChosen(next);
  });
  return [chosen, choose] as const;
}
