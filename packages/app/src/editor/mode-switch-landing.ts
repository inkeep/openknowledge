import type { EditorView } from '@codemirror/view';
import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorView as ProseMirrorView } from '@tiptap/pm/view';
import type * as Y from 'yjs';
import { getEditorForDoc } from './active-editor';
import { visibleEditorScrollContainer } from './editor-cache';
import { headerHeightOverBodyRow, pinnedHeaderBands } from './frozen-header-geometry';
import { getFullPageCmEntryForDoc, getMarkdownSourceViewForDoc } from './full-page-cm-views';
import { type LandingHandle, startLanding, type TargetMetrics } from './landing-controller';
import {
  createApproxResolver,
  type ModeSwitchPositionResolver,
  type ResolvedPosition,
} from './mode-switch-position-resolver';
import { readingPlaceStorage } from './reading-place';
import { scrollFraction } from './scroll-restore-coordination';
import {
  clearPendingWysiwygNavigation,
  createNavigationPin,
  type NavigationPin,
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

function caretInField(field: HTMLElement, page: HTMLElement): number | null {
  const text = field.textContent;
  const block = [...page.children].find((child) => child.contains(field));
  const isShownOnce = block?.textContent.indexOf(text) === block?.textContent.lastIndexOf(text);
  const caret = field.ownerDocument.getSelection();
  if (!isShownOnce || !caret) return null;
  if (caret.focusNode === field) return caret.focusOffset === 0 ? 0 : text.length;
  return caret.focusNode === field.firstChild ? caret.focusOffset : null;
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
  const field = document.activeElement;
  const inField =
    field instanceof HTMLElement &&
    field.hasAttribute('data-inline-text-edit') &&
    view.dom.contains(field);
  const pos = inField ? view.posAtDOM(field, 0) : selection.from;
  const nav = buildSourceLandingNav(doc, pos, ytext, getSharedResolver(), 'jump');
  if (nav) {
    if (inField) {
      nav.inlineField = { text: field.textContent, offset: caretInField(field, view.dom) };
    } else if (selection.to > selection.from) {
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

export function readingPlace(path: string, ydoc: Y.Doc, el: HTMLElement) {
  const storage = readingPlaceStorage(ydoc);
  let initial = storage.read();
  const text = ydoc.getText('source');
  const markdown = () => {
    const entry = getFullPageCmEntryForDoc(path);
    const source = entry?.commands?.sourceTextOf(entry.view);
    return entry && source ? { view: entry.view, source } : null;
  };
  let resolved: { doc: PmNode; index: number; pos: number } | undefined;
  function blockAt(index: number, doc: PmNode) {
    if (resolved?.doc !== doc || resolved.index !== index) {
      const resolver = getSharedResolver();
      const source = text.toString();
      const anchor = resolver.captureFromSource(source, index);
      const block = anchor && resolver.resolveInWysiwyg(anchor, { source, doc });
      if (!block) return;
      resolved = { doc, index, pos: block.blockStart };
    }
    return resolved.pos;
  }
  function top(mode: EditorModeValue, pin: NavigationPin) {
    const index = resolveNavigationPin(pin, ydoc);
    if (index === null) return;
    if (mode === 'source') {
      const cm = markdown();
      if (cm) return sourceTargetMetrics(cm.view, el, cm.source.editorPosition(index))?.top;
      return;
    }
    const editor = getEditorForDoc(path);
    const view = editor && getEditorView(editor);
    if (!view || view.isDestroyed) return;
    const block = blockAt(index, view.state.doc);
    return block === undefined ? undefined : wysiwygTargetMetrics(view, el, block)?.top;
  }
  return {
    ydoc,
    restore(mode: EditorModeValue) {
      const saved = initial;
      if (!saved?.fraction) return;
      return () => {
        const start = saved.pin && top(mode, saved.pin);
        return start === undefined
          ? saved.fraction * (el.scrollHeight - el.clientHeight)
          : start - saved.offset;
      };
    },
    capture(mode: EditorModeValue, anchor: { doc: PmNode; pos: number } | null, at: number) {
      initial = undefined;
      const { scrollTop } = el;
      const fraction = scrollFraction(scrollTop, el.scrollHeight, el.clientHeight);
      const saveFrom =
        (start: number, makePin?: () => NavigationPin | undefined) => (textChanged: boolean) =>
          storage.save(at, fraction, start - scrollTop, textChanged ? undefined : makePin?.());
      const cm = mode === 'source' && markdown();
      if (fraction && cm) {
        const { view, source } = cm;
        const { from, to } = view.lineBlockAtHeight(
          el.getBoundingClientRect().top - view.documentTop,
        );
        const start = sourceTargetMetrics(view, el, from)?.top ?? scrollTop;
        return saveFrom(start, () =>
          createNavigationPin(text, source.sourceIndex(from), source.sourceIndex(to + 1)),
        );
      }
      const editor = getEditorForDoc(path);
      const view = editor && getEditorView(editor);
      if (fraction && mode === 'wysiwyg' && anchor && view?.state.doc === anchor.doc) {
        const place = anchor.doc.resolve(anchor.pos);
        const block = place.depth > 0 ? place.before(1) : anchor.pos;
        const start = wysiwygTargetMetrics(view, el, block)?.top ?? scrollTop;
        return saveFrom(start, () => {
          const nav = buildSourceLandingNav(anchor.doc, anchor.pos, text, getSharedResolver());
          if (!nav?.pin) return;
          const index = resolveNavigationPin(nav.pin, ydoc);
          const leadsBack = index !== null && blockAt(index, anchor.doc) === block;
          return leadsBack ? nav.pin : undefined;
        });
      }
      return saveFrom(scrollTop);
    },
  };
}
