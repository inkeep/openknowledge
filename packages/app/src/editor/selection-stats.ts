import type { EditorView } from '@codemirror/view';
import { getWikiLinkText } from '@inkeep/openknowledge-core/extensions/wiki-link';
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { documentEditorKind, type ListedDocExt } from '@/components/document-editor-kind';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { computeSelectionStats, type DocumentStats } from '@/lib/document-stats';

export const SELECTION_STATS_DEBOUNCE_MS = 120;

export type EditorSurface = 'wysiwyg' | 'source' | 'frontmatter';

export function fixedEditingSurfaceFor(
  documentPath: string | null,
  docExt?: ListedDocExt,
): EditorSurface | null {
  return documentPath !== null && documentEditorKind(documentPath, docExt) === 'text'
    ? 'source'
    : null;
}

const statsByDocSurface = new Map<string, DocumentStats>();
const listeners = new Set<() => void>();

registerBrainScopeReset(() => statsByDocSurface.clear());

const keyFor = (documentPath: string, surface: EditorSurface): string =>
  `${surface}:${documentPath}`;

function notify(): void {
  for (const listener of listeners) listener();
}

export function publishSelectionStats(
  documentPath: string,
  surface: EditorSurface,
  stats: DocumentStats | null,
): void {
  const key = keyFor(documentPath, surface);
  if (stats === null) {
    if (statsByDocSurface.delete(key)) notify();
    return;
  }
  const prev = statsByDocSurface.get(key);
  if (
    prev &&
    prev.words === stats.words &&
    prev.chars === stats.chars &&
    prev.tokens === stats.tokens
  ) {
    return;
  }
  statsByDocSurface.set(key, stats);
  notify();
}

export function getSelectionStats(
  documentPath: string | null,
  surface: EditorSurface,
): DocumentStats | null {
  if (documentPath === null) return null;
  return statsByDocSurface.get(keyFor(documentPath, surface)) ?? null;
}

export function subscribeSelectionStats(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function shownText({ type, attrs }: ProseMirrorNode): string {
  switch (type.name) {
    case 'wikiLink':
    case 'wikiLinkEmbed':
      return getWikiLinkText({ target: attrs.target, alias: attrs.alias, anchor: attrs.anchor });
    case 'tag':
      return attrs.value;
    default:
      return ' ';
  }
}

export function selectionStatsFromWysiwyg(editor: Editor): DocumentStats | null {
  const { doc, selection } = editor.state;
  if (selection.empty) return null;
  const text = selection.ranges
    .map(({ $from, $to }) => doc.textBetween($from.pos, $to.pos, '\n', shownText))
    .join('\n');
  if (!text.trim()) return null;
  return computeSelectionStats(text, { isMarkdown: false });
}

export function selectionStatsFromSource(view: EditorView): DocumentStats | null {
  const parts: string[] = [];
  for (const range of view.state.selection.ranges) {
    if (!range.empty) parts.push(view.state.sliceDoc(range.from, range.to));
  }
  if (parts.length === 0) return null;
  const text = parts.join('\n');
  if (!text.trim()) return null;
  return computeSelectionStats(text, { isMarkdown: true });
}
