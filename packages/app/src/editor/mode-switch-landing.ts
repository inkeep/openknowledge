import type { EditorView } from '@codemirror/view';
import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorView as ProseMirrorView } from '@tiptap/pm/view';
import type * as Y from 'yjs';
import { getEditorForDoc } from './active-editor';
import { visibleEditorScrollContainer } from './editor-cache';
import { headerHeightOverBodyRow, pinnedHeaderBands } from './frozen-header-geometry';
import { getMarkdownSourceViewForDoc } from './full-page-cm-views';
import { type LandingHandle, startLanding, type TargetMetrics } from './landing-controller';
import {
  createApproxResolver,
  type ModeSwitchPositionResolver,
  type ResolvedPosition,
} from './mode-switch-position-resolver';
import {
  clearPendingWysiwygNavigation,
  createNavigationPin,
  peekPendingSourceNavigation,
  rememberPendingSourceNavigation,
  rememberPendingWysiwygNavigation,
  resolveNavigationPin,
  type SelectionOffsetNavigation,
} from './source-editor-navigation';
import type { EditorModeValue } from './use-editor-mode';
import { getEditorView } from './utils/get-editor-view';
import { getSharedMarkdownManager } from './utils/md-singleton';
import { emitViewInSource } from './view-in-source-event';

let sharedResolver: ModeSwitchPositionResolver | null = null;
export function getSharedResolver(): ModeSwitchPositionResolver {
  sharedResolver ??= createApproxResolver(getSharedMarkdownManager());
  return sharedResolver;
}

export function buildSourceLandingNav(
  doc: PmNode,
  pos: number,
  ytext: Y.Text,
  resolver: ModeSwitchPositionResolver,
  intent: 'toggle' | 'jump' = 'toggle',
): SelectionOffsetNavigation | null {
  const anchor = resolver.captureFromWysiwyg(doc, pos);
  if (!anchor) return null;
  const resolved = resolver.resolveInSource(anchor, { source: ytext.toString(), doc });
  const pinsPlace =
    intent === 'jump' &&
    resolved !== null &&
    (resolved.confidence === 'exact' || resolved.confidence === 'same-type-ordinal') &&
    resolved.point < resolved.blockEnd;
  const pin = resolved
    ? createNavigationPin(
        ytext,
        pinsPlace ? resolved.point : resolved.blockStart,
        resolved.blockEnd,
      )
    : undefined;
  return { kind: 'selection-offset', intent, anchor, pin, pinsPlace };
}

export function requestViewInSource(params: {
  editor: Editor;
  documentPath: string;
  ytext: Y.Text;
}): void {
  const { editor, documentPath, ytext } = params;
  const view = getEditorView(editor);
  if (!view) return;
  const { doc, selection } = view.state;
  const nav = buildSourceLandingNav(doc, selection.from, ytext, getSharedResolver(), 'jump');
  if (nav) {
    if (selection.to > selection.from) {
      nav.anchor.selectedText = doc.textBetween(selection.from, selection.to);
      nav.anchor.atTextblockEnd = false;
    }
    rememberPendingSourceNavigation(documentPath, nav);
  }
  emitViewInSource({ documentPath });
}

export function buildWysiwygLandingNav(
  source: string,
  fullOffset: number,
  ytext: Y.Text,
  resolver: ModeSwitchPositionResolver,
  pmDoc: PmNode | undefined,
): SelectionOffsetNavigation | null {
  const anchor = resolver.captureFromSource(source, fullOffset);
  if (!anchor) return null;
  const sourceRange = pmDoc
    ? resolver.resolveInSource(anchor, { source: ytext.toString(), doc: pmDoc })
    : null;
  const pin = sourceRange
    ? createNavigationPin(ytext, sourceRange.blockStart, sourceRange.blockEnd)
    : undefined;
  return { kind: 'selection-offset', anchor, pin };
}

interface LandingContext {
  source: string;
  pmDoc: PmNode;
  ydoc: Y.Doc;
  resolver: ModeSwitchPositionResolver;
}

function resolveLandingTarget(
  { anchor, pin, pinsPlace }: SelectionOffsetNavigation,
  { source, pmDoc: doc, ydoc, resolver }: LandingContext,
  resolve: ModeSwitchPositionResolver['resolveInSource'],
): ResolvedPosition | null {
  if (!pin) return resolve(anchor, { source, doc });
  const live = resolveNavigationPin(pin, ydoc);
  if (live === null) {
    const target = resolve(anchor, { source, doc });
    return target ? { ...target, point: target.blockStart, confidence: 'clamped' } : null;
  }
  const block = resolver.captureFromSource(source, live);
  const current = block ? { ...anchor, space: block.space, blockIndex: block.blockIndex } : anchor;
  const target = resolve(current, { source, doc });
  return pinsPlace && target?.confidence === 'same-type-ordinal'
    ? { ...target, point: live }
    : target;
}

export function resolveWysiwygLandingTarget(
  navigation: SelectionOffsetNavigation,
  ctx: LandingContext,
) {
  return resolveLandingTarget(navigation, ctx, ctx.resolver.resolveInWysiwyg);
}

export function resolveSourceLandingTarget(
  navigation: SelectionOffsetNavigation,
  ctx: LandingContext,
) {
  return resolveLandingTarget(navigation, ctx, ctx.resolver.resolveInSource);
}

export function safeCoordsAtPos(
  view: EditorView,
  pos: number,
): ReturnType<EditorView['coordsAtPos']> {
  try {
    return view.coordsAtPos(pos);
  } catch {
    return null;
  }
}

export function sourceTargetMetrics(
  view: EditorView,
  container: HTMLElement,
  offset: number,
): TargetMetrics | null {
  const clamped = Math.max(0, Math.min(offset, view.state.doc.length));
  const containerTop = container.getBoundingClientRect().top;
  const coords = safeCoordsAtPos(view, clamped);
  if (coords) {
    return {
      top: coords.top - containerTop + container.scrollTop,
      height: coords.bottom - coords.top,
    };
  }
  try {
    const block = view.lineBlockAt(clamped);
    const cmDocTop = view.documentTop - containerTop + container.scrollTop;
    return { top: cmDocTop + block.top, height: block.height };
  } catch {
    return null;
  }
}

function blockElementForPos(view: ProseMirrorView, pos: number): HTMLElement | null {
  if (view.isDestroyed) return null;
  try {
    const node = view.nodeDOM(pos);
    if (node instanceof HTMLElement) return node;
    const { node: domNode } = view.domAtPos(pos);
    if (domNode instanceof HTMLElement) return domNode;
    return domNode.parentElement;
  } catch {
    return null;
  }
}

export function wysiwygTargetMetrics(
  view: ProseMirrorView,
  container: HTMLElement,
  pmPos: number,
): TargetMetrics | null {
  if (view.isDestroyed) return null;
  const clamped = Math.max(0, Math.min(pmPos, view.state.doc.content.size));
  const el = blockElementForPos(view, clamped);
  if (!el) return null;
  const rect = (el.closest('tr') ?? el).getBoundingClientRect();
  const containerTop = container.getBoundingClientRect().top;
  const top = rect.top - containerTop + container.scrollTop - headerHeightOverBodyRow(el);
  return { top, height: rect.height };
}

export function findScrollContainer(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return visibleEditorScrollContainer();
}

export function topmostVisiblePos(view: ProseMirrorView, container: HTMLElement): number | null {
  const rect = container.getBoundingClientRect();
  const [band] = pinnedHeaderBands(container, rect.top);
  if (band) {
    const row = band.headerRow.getBoundingClientRect();
    const x = (Math.max(row.left, rect.left) + Math.min(row.right, rect.right)) / 2;
    const hit = document.elementFromPoint(x, rect.top + band.overlapPx + 1);
    const cell = hit?.closest('tr')?.querySelector('td p');
    if (cell && view.dom.contains(cell)) return view.posAtDOM(cell, 0);
  }
  const x = rect.left + rect.width / 2;
  for (const dy of [1, 12, 40]) {
    const found = view.posAtCoords({ left: x, top: rect.top + dy });
    if (found) return found.pos;
  }
  return null;
}

function topmostVisibleSourceOffset(view: EditorView, container: HTMLElement): number | null {
  const rect = container.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  for (const dy of [1, 12, 40]) {
    const pos = view.posAtCoords({ x, y: rect.top + dy });
    if (pos !== null) return pos;
  }
  return null;
}

export function captureModeSwitchAnchor(params: {
  from: EditorModeValue;
  to: EditorModeValue;
  documentPath: string;
  ytext: Y.Text;
}): void {
  const { from, to, documentPath, ytext } = params;
  if (from === 'wysiwyg' && to === 'source') captureWysiwygToSource(documentPath, ytext);
  else if (from === 'source' && to === 'wysiwyg') captureSourceToWysiwyg(documentPath, ytext);
}

function captureWysiwygToSource(documentPath: string, ytext: Y.Text): void {
  const existing = peekPendingSourceNavigation(documentPath);
  if (existing && existing.kind !== 'selection-offset') return;
  const editor = getEditorForDoc(documentPath);
  if (!editor) return;
  const view = getEditorView(editor);
  if (!view) return;
  const container = findScrollContainer();
  if (!container) return;
  const pos = topmostVisiblePos(view, container);
  if (pos === null) return;
  const nav = buildSourceLandingNav(view.state.doc, pos, ytext, getSharedResolver());
  if (nav) rememberPendingSourceNavigation(documentPath, nav);
}

function captureSourceToWysiwyg(documentPath: string, ytext: Y.Text): void {
  const view = getMarkdownSourceViewForDoc(documentPath);
  if (!view) return;
  const container = findScrollContainer();
  if (!container) return;
  const offset = topmostVisibleSourceOffset(view, container);
  if (offset === null) return;
  const wysiwygEditor = getEditorForDoc(documentPath);
  const pmDoc = wysiwygEditor ? getEditorView(wysiwygEditor)?.state.doc : undefined;
  const nav = buildWysiwygLandingNav(
    view.state.doc.toString(),
    offset,
    ytext,
    getSharedResolver(),
    pmDoc,
  );
  if (nav) rememberPendingWysiwygNavigation(documentPath, nav);
}

export function startWysiwygLanding(params: {
  editor: Editor;
  documentPath: string;
  navigation: SelectionOffsetNavigation;
  ydoc: Y.Doc;
  transition?: { from: EditorModeValue; to: EditorModeValue };
}): LandingHandle | null {
  const { editor, documentPath, navigation, ydoc, transition } = params;
  const view = getEditorView(editor);
  if (!view) return null;
  const resolved = resolveWysiwygLandingTarget(navigation, {
    source: ydoc.getText('source').toString(),
    pmDoc: view.state.doc,
    ydoc,
    resolver: getSharedResolver(),
  });
  if (!resolved) return null;
  const container = findScrollContainer();
  if (!container) return null;
  const target = resolved;
  return startLanding({
    documentPath,
    container,
    contentColumn: view.dom,
    measureTarget: () => wysiwygTargetMetrics(view, container, target.point),
    placement: 'top',
    intent: 'toggle',
    grade: target.confidence,
    landedMode: 'wysiwyg',
    transition,
    onDiscardQueuedTarget: () => clearPendingWysiwygNavigation(documentPath),
  });
}
