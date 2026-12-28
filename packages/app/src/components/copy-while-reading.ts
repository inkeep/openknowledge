import { AllSelection } from '@tiptap/pm/state';
import { type RefObject, useLayoutEffect } from 'react';
import { getVisibleEditorForDoc } from '@/editor/active-editor';
import { getMarkdownSourceViewForDoc } from '@/editor/full-page-cm-views';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { matchesPrimaryModifier, shortcutKey } from '@/lib/keyboard-shortcuts';

interface PageBeingRead {
  readonly content: HTMLElement;
  readonly whileAllIsSelected: (run: () => void) => void;
}

function pageInSource(documentPath: string): PageBeingRead | undefined {
  const view = getMarkdownSourceViewForDoc(documentPath);
  if (!view) return undefined;
  return {
    content: view.contentDOM,
    whileAllIsSelected: (run) => {
      const { selection, doc } = view.state;
      view.dispatch({ selection: { anchor: 0, head: doc.length } });
      run();
      view.dispatch({ selection });
    },
  };
}

function pageAsShown(documentPath: string): PageBeingRead | undefined {
  const editor = getVisibleEditorForDoc(documentPath);
  const view = editor ? getEditorView(editor) : undefined;
  if (!view) return undefined;
  return {
    content: view.dom,
    whileAllIsSelected: (run) => {
      const { state } = view;
      view.updateState(state.apply(state.tr.setSelection(new AllSelection(state.doc))));
      run();
      view.updateState(state);
    },
  };
}

function copyThroughEditor(content: HTMLElement, clipboard: DataTransfer): void {
  const copy = new ClipboardEvent('copy', { clipboardData: clipboard, cancelable: true });
  content.dispatchEvent(copy);
  const firefoxOwnData = copy.clipboardData;
  if (firefoxOwnData === null || firefoxOwnData === clipboard) return;
  for (const type of firefoxOwnData.types) clipboard.setData(type, firefoxOwnData.getData(type));
}

export function useCopyWhileReading(
  pane: RefObject<HTMLElement | null>,
  documentPath: string | null,
  mode: EditorModeValue,
): void {
  useLayoutEffect(() => {
    const reader = pane.current;
    if (documentPath === null || !reader) return;
    const pageBeingRead = () => {
      if (document.activeElement !== reader) return undefined;
      const page = mode === 'source' ? pageInSource(documentPath) : pageAsShown(documentPath);
      return page && reader.contains(page.content) ? page : undefined;
    };
    const selectPage = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (!matchesPrimaryModifier(event) || shortcutKey(event) !== 'a') return;
      const page = pageBeingRead();
      const selection = document.getSelection();
      if (!page || !selection) return;
      event.preventDefault();
      const range = new Range();
      range.selectNode(page.content);
      selection.removeAllRanges();
      selection.addRange(range);
    };
    const copyPage = (event: ClipboardEvent) => {
      const { clipboardData } = event;
      if (event.defaultPrevented || !event.bubbles || !clipboardData) return;
      const page = pageBeingRead();
      if (!page || !document.getSelection()?.containsNode(page.content)) return;
      event.preventDefault();
      page.whileAllIsSelected(() => copyThroughEditor(page.content, clipboardData));
    };
    const listening = new AbortController();
    const { signal } = listening;
    reader.addEventListener('keydown', selectPage, { signal });
    document.addEventListener('copy', copyPage, { capture: true, signal });
    return () => listening.abort();
  }, [pane, documentPath, mode]);
}
