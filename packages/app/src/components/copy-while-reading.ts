import type { EditorView } from '@codemirror/view';
import { AllSelection } from '@tiptap/pm/state';
import { type RefObject, useEffectEvent, useLayoutEffect } from 'react';
import { getVisibleEditorForDoc } from '@/editor/active-editor';
import { type FullPageCmEntry, getFullPageCmEntryForDoc } from '@/editor/full-page-cm-views';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { matchesPrimaryModifier, shortcutKey } from '@/lib/keyboard-shortcuts';
import { canTakeFocus } from './editor-destination-focus';

interface PageBeingRead {
  readonly content: HTMLElement;
  readonly copy: (clipboard: DataTransfer) => void;
}

function textFile(view: EditorView): PageBeingRead {
  return {
    content: view.contentDOM,
    copy: (clipboard) => clipboard.setData('text/plain', view.state.sliceDoc()),
  };
}

function pageInSource({ view, host }: FullPageCmEntry): PageBeingRead {
  if (host !== 'sourceEditor') return textFile(view);
  return {
    content: view.contentDOM,
    copy: (clipboard) => {
      const { selection, doc } = view.state;
      view.dispatch({ selection: { anchor: 0, head: doc.length } });
      copyThroughEditor(view.contentDOM, clipboard);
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
    copy: (clipboard) => {
      const { state } = view;
      view.updateState(state.apply(state.tr.setSelection(new AllSelection(state.doc))));
      copyThroughEditor(view.dom, clipboard);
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
  useReadingSelection(documentPath !== null, () => {
    const reader = pane.current;
    if (documentPath === null || !reader) return;
    const source = getFullPageCmEntryForDoc(documentPath);
    const page =
      source && (mode === 'source' || source.host !== 'sourceEditor')
        ? pageInSource(source)
        : pageAsShown(documentPath);
    if (page && reader.contains(page.content) && isBeingRead(page.content)) return page;
  });
}

export function useCopyFromTextViewer(view: RefObject<EditorView | null>): void {
  useReadingSelection(true, () => {
    const current = view.current;
    if (current && isBeingRead(current.contentDOM)) return textFile(current);
  });
}

function isBeingRead(content: HTMLElement): boolean {
  const focused = document.activeElement;
  return (
    focused !== null &&
    focused !== content &&
    focused.contains(content) &&
    content.closest('[data-editor-pane-focused]') !== null &&
    content.closest('[data-page-covered]') === null &&
    canTakeFocus(content)
  );
}

function isAllMarked(content: HTMLElement): boolean {
  const selection = document.getSelection();
  if (selection?.rangeCount !== 1) return false;
  const marked = selection.getRangeAt(0);
  const all = document.createRange();
  all.selectNode(content);
  return (
    marked.compareBoundaryPoints(Range.START_TO_START, all) <= 0 &&
    marked.compareBoundaryPoints(Range.END_TO_END, all) >= 0
  );
}

const KEYS_THAT_STRETCH_A_SELECTION = [
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
];

function useReadingSelection(enabled: boolean, resolve: () => PageBeingRead | undefined): void {
  const pageBeingRead = useEffectEvent(resolve);
  useLayoutEffect(() => {
    if (!enabled) return;
    const keepAllMarked = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !event.shiftKey) return;
      if (!KEYS_THAT_STRETCH_A_SELECTION.includes(event.key)) return;
      const page = pageBeingRead();
      if (page && isAllMarked(page.content)) event.preventDefault();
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
      if (!page || !isAllMarked(page.content)) return;
      event.preventDefault();
      page.copy(clipboardData);
    };
    const listening = new AbortController();
    const { signal } = listening;
    document.addEventListener('keydown', selectPage, { signal });
    document.addEventListener('keydown', keepAllMarked, { capture: true, signal });
    document.addEventListener('copy', copyPage, { capture: true, signal });
    return () => listening.abort();
  }, [enabled]);
}
