import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/core';
import { useSyncExternalStore } from 'react';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { registerBrainScopeReset } from '@/lib/brain-scope';

const editors = new Map<string, Editor>();
const listeners = new Set<() => void>();
const pagePrint = new WeakMap<HocuspocusProvider, () => void>();
const diagramFind = new Map<string, () => void>();

registerBrainScopeReset(() => {
  if (diagramFind.size === 0) return;
  diagramFind.clear();
  notifyListeners();
});

export function registerDiagramFind(documentPath: string, open: () => void): () => void {
  diagramFind.set(documentPath, open);
  notifyListeners();
  return () => {
    if (diagramFind.get(documentPath) !== open) return;
    diagramFind.delete(documentPath);
    notifyListeners();
  };
}

export function getDiagramFind(documentPath: string) {
  return diagramFind.get(documentPath);
}

export function registerPagePrint(provider: HocuspocusProvider, print: () => void) {
  pagePrint.set(provider, print);
  notifyListeners();
  return () => {
    if (pagePrint.get(provider) !== print) return;
    pagePrint.delete(provider);
    notifyListeners();
  };
}

export function usePagePrint(provider: HocuspocusProvider | null) {
  return useSyncExternalStore(subscribeEditorRegistry, () =>
    provider === null ? undefined : pagePrint.get(provider),
  );
}

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function registerEditor(documentPath: string, editor: Editor): void {
  editors.set(documentPath, editor);
  notifyListeners();
}

export function unregisterEditor(documentPath: string, editor: Editor): void {
  if (editors.get(documentPath) === editor) {
    editors.delete(documentPath);
    notifyListeners();
  }
}

export function getEditorForDoc(documentPath: string): Editor | null {
  return editors.get(documentPath) ?? null;
}

export function getVisibleEditorForDoc(documentPath: string): Editor | null {
  const editor = editors.get(documentPath);
  if (!editor || editor.isDestroyed) return null;
  const dom = getEditorView(editor)?.dom;
  if (!dom?.isConnected) return null;
  return dom.getClientRects().length > 0 ? editor : null;
}

export function subscribeEditorRegistry(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useVisibleEditorForDoc(documentPath: string): Editor | null {
  return useSyncExternalStore(
    subscribeEditorRegistry,
    () => getVisibleEditorForDoc(documentPath),
    () => null,
  );
}
