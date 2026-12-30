import type { EditorView } from '@codemirror/view';
import type { ComposeSelection } from '@inkeep/openknowledge-core/handoff';
import type { Editor } from '@tiptap/core';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { serializeWysiwygSelection } from './edit-with-ai-selection';
import type { EditorSurface } from './selection-stats';

export interface SelectionSnapshot {
  readonly surface: EditorSurface;
  readonly documentPath: string;
  readonly markdown: string;
  readonly charLen: number;
  readonly lineCount: number;
  readonly sourceLineStart?: number;
  readonly sourceLineEnd?: number;
}

export const INLINE_SELECTION_MAX_CHARS = 100;
const WHOLE_PASSAGE_MAX_CHARS = 25_000;

export function selectionSnapshotToCompose(s: SelectionSnapshot): ComposeSelection {
  if (s.lineCount === 1 && s.charLen < INLINE_SELECTION_MAX_CHARS) {
    return { kind: 'inline', markdown: s.markdown };
  }
  if (s.surface === 'source' && s.sourceLineStart !== undefined && s.sourceLineEnd !== undefined) {
    return { kind: 'lines', startLine: s.sourceLineStart, endLine: s.sourceLineEnd };
  }
  const kind = s.markdown.length > WHOLE_PASSAGE_MAX_CHARS ? 'anchor' : 'inline';
  return { kind, markdown: s.markdown };
}

export function selectionChipLabel(s: SelectionSnapshot, name: string): string {
  if (s.sourceLineStart !== undefined && s.sourceLineEnd !== undefined) {
    const range =
      s.sourceLineStart === s.sourceLineEnd
        ? `${s.sourceLineStart}`
        : `${s.sourceLineStart}-${s.sourceLineEnd}`;
    return `${name} (${range})`;
  }
  if (s.lineCount > 1) return `${name} (${s.lineCount} lines)`;
  return `${name} (selection)`;
}

export function lightRenderMarkdownPreview(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    const marks = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
    if (fence !== null) {
      if (line === marks && marks.startsWith(fence)) fence = null;
      else out.push(line);
      continue;
    }
    if (marks !== undefined) {
      fence = marks;
      continue;
    }
    if (line === '') continue;
    if (line.startsWith('|')) {
      if (!/^\|[\s:|-]+$/.test(line)) out.push(line.replaceAll('|', ' '));
      continue;
    }
    if (/^<\/?[A-Za-z]/.test(line)) {
      if (out[out.length - 1] !== 'component') out.push('component');
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      out.push(heading[1] ?? '');
      continue;
    }
    const listItem = line.match(/^[-*+]\s+(.*)$/);
    if (listItem) {
      out.push(`• ${listItem[1] ?? ''}`);
      continue;
    }
    const ordered = line.match(/^\d+\.\s+(.*)$/);
    if (ordered) {
      out.push(`• ${ordered[1] ?? ''}`);
      continue;
    }
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      out.push(quote[1] ?? '');
      continue;
    }
    out.push(line);
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

const byDocSurface = new Map<string, SelectionSnapshot>();
const pendingReads = new Map<string, () => SelectionSnapshot | null>();
type SelectionListener = (replaced?: SelectionSnapshot) => void;
const listeners = new Set<SelectionListener>();

registerBrainScopeReset(() => {
  pendingReads.clear();
  if (byDocSurface.size === 0) return;
  byDocSurface.clear();
  notify();
});

const keyFor = (documentPath: string, surface: EditorSurface): string =>
  `${surface}:${documentPath}`;

function notify(replaced?: SelectionSnapshot): void {
  for (const listener of listeners) listener(replaced);
}

function sameSnapshot(a: SelectionSnapshot, b: SelectionSnapshot): boolean {
  return (
    a.markdown === b.markdown &&
    a.sourceLineStart === b.sourceLineStart &&
    a.sourceLineEnd === b.sourceLineEnd
  );
}

export function markSelectionContextPending(
  documentPath: string,
  surface: EditorSurface,
  read: () => SelectionSnapshot | null,
): void {
  pendingReads.set(keyFor(documentPath, surface), read);
}

export function publishSelectionContext(
  documentPath: string,
  surface: EditorSurface,
  snapshot: SelectionSnapshot | null | 'replaced',
): void {
  const key = keyFor(documentPath, surface);
  pendingReads.delete(key);
  const prev = byDocSurface.get(key);
  if (snapshot === null || snapshot === 'replaced') {
    if (byDocSurface.delete(key)) notify(snapshot === 'replaced' ? prev : undefined);
    return;
  }
  if (prev && sameSnapshot(prev, snapshot)) return;
  byDocSurface.set(key, snapshot);
  notify();
}

export function getSelectionContext(
  documentPath: string | null,
  surface: EditorSurface,
): SelectionSnapshot | null {
  if (documentPath === null) return null;
  return byDocSurface.get(keyFor(documentPath, surface)) ?? null;
}

export function readCurrentSelectionContext(
  documentPath: string,
  surface: EditorSurface,
): SelectionSnapshot | null {
  const key = keyFor(documentPath, surface);
  const read = pendingReads.get(key);
  return read === undefined ? (byDocSurface.get(key) ?? null) : read();
}

export function subscribeSelectionContext(listener: SelectionListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function selectionSnapshotFromWysiwyg(
  editor: Editor,
  documentPath: string,
): SelectionSnapshot | null {
  if (editor.state.selection.empty) return null;
  const markdown = serializeWysiwygSelection(editor);
  if (!markdown.trim()) return null;
  return {
    surface: 'wysiwyg',
    documentPath,
    markdown,
    charLen: markdown.trim().length,
    lineCount: (markdown.match(/\n/g)?.length ?? 0) + 1,
  };
}

export function selectionSnapshotFromFrontmatter(
  text: string,
  documentPath: string,
): SelectionSnapshot | null {
  if (!text.trim()) return null;
  return {
    surface: 'frontmatter',
    documentPath,
    markdown: text,
    charLen: text.trim().length,
    lineCount: (text.match(/\n/g)?.length ?? 0) + 1,
  };
}

export function selectionSnapshotFromSource(
  view: EditorView,
  documentPath: string,
): SelectionSnapshot | null {
  const parts: string[] = [];
  let minFrom = Number.POSITIVE_INFINITY;
  let maxTo = -1;
  for (const range of view.state.selection.ranges) {
    if (range.empty) continue;
    parts.push(view.state.sliceDoc(range.from, range.to));
    minFrom = Math.min(minFrom, range.from);
    maxTo = Math.max(maxTo, range.to);
  }
  if (parts.length === 0) return null;
  const markdown = parts.join('\n');
  if (!markdown.trim()) return null;
  const sourceLineStart = view.state.doc.lineAt(minFrom).number;
  const sourceLineEnd = view.state.doc.lineAt(maxTo).number;
  return {
    surface: 'source',
    documentPath,
    markdown,
    charLen: markdown.trim().length,
    lineCount: sourceLineEnd - sourceLineStart + 1,
    sourceLineStart,
    sourceLineEnd,
  };
}
