import { EditorView } from '@codemirror/view';
import type * as Y from 'yjs';
import { getEditorForDoc } from './active-editor';
import { type LandingHandle, startLanding } from './landing-controller';
import {
  findScrollContainer,
  getSharedResolver,
  resolveSourceLandingTarget,
  safeCoordsAtPos,
  sourceTargetMetrics,
} from './mode-switch-landing';
import { flashSourceLanding } from './plugins/landing-flash-source';
import { registerLandingScrollOwner } from './scroll-restore-coordination';
import {
  clearPendingSourceNavigation,
  type SelectionOffsetNavigation,
} from './source-editor-navigation';
import type { EditorModeValue } from './use-editor-mode';
import { getEditorView } from './utils/get-editor-view';

function inlineFieldPosition(
  block: string,
  { text, offset }: NonNullable<SelectionOffsetNavigation['inlineField']>,
): number | null {
  if (!text || offset === null) return null;
  const start = block.indexOf(text);
  if (start < 0 || start !== block.lastIndexOf(text)) return null;
  const before = block.slice(0, start);
  const after = block.slice(start + text.length);
  const attribute = /\b(?:title|description|label)\s*=\s*(["'])$/i.exec(before);
  if (attribute) {
    if (after[0] !== attribute[1]) return null;
  } else if (!/\[!\w+\][+-]?\s*$/.test(before) || !/^(?:\r?\n|$)/.test(after)) {
    return null;
  }
  return start + offset;
}

export function startSourceLanding(params: {
  view: EditorView;
  documentPath: string;
  navigation: SelectionOffsetNavigation;
  ydoc: Y.Doc;
  transition?: { from: EditorModeValue; to: EditorModeValue };
}): LandingHandle | null {
  const { view, documentPath, navigation, ydoc, transition } = params;
  const wysiwygEditor = getEditorForDoc(documentPath);
  const pmDoc = wysiwygEditor ? getEditorView(wysiwygEditor)?.state.doc : undefined;
  if (!pmDoc) return null;
  const source = ydoc.getText('source').toString();
  const resolved = resolveSourceLandingTarget(navigation, {
    source,
    pmDoc,
    ydoc,
    resolver: getSharedResolver(),
  });
  if (!resolved) return null;
  const container = findScrollContainer();
  if (!container) return null;
  const inEditor = (offset: number) => view.state.toText(source.slice(0, offset)).length;
  const target = {
    confidence: resolved.confidence,
    blockStart: inEditor(resolved.blockStart),
    blockEnd: inEditor(resolved.blockEnd),
    point: inEditor(resolved.point),
  };
  const field = navigation.inlineField;
  const fieldOffset =
    field && (target.confidence === 'exact' || target.confidence === 'same-type-ordinal')
      ? inlineFieldPosition(source.slice(resolved.blockStart, resolved.blockEnd), field)
      : null;
  const isJump = navigation.intent === 'jump' && (!field || fieldOffset !== null);
  const landingOffset = field
    ? inEditor(resolved.blockStart + (fieldOffset ?? 0))
    : !isJump && navigation.anchor.selectionInBlock === 0
      ? target.blockStart
      : target.point;
  view.dispatch({ effects: EditorView.scrollIntoView(landingOffset, { y: 'start' }) });

  let cancelled = false;
  let handle: LandingHandle | null = null;
  const pendingOwner = registerLandingScrollOwner(documentPath, {
    yieldsToNavigation: !isJump,
    supersede: () => {
      cancelled = true;
      pendingOwner.release();
    },
  });
  const MAX_RENDER_FRAMES = 8;
  const beginWhenRendered = (attempt: number): void => {
    if (cancelled) return;
    if (safeCoordsAtPos(view, landingOffset) === null && attempt < MAX_RENDER_FRAMES) {
      requestAnimationFrame(() => beginWhenRendered(attempt + 1));
      return;
    }
    try {
      if (isJump) {
        view.dispatch({ selection: { anchor: landingOffset } });
        view.focus();
      }
    } finally {
      pendingOwner.release();
    }
    handle = startLanding({
      documentPath,
      container,
      contentColumn: view.contentDOM,
      measureTarget: () => sourceTargetMetrics(view, container, landingOffset),
      placement: isJump ? 'center' : 'top',
      intent: isJump ? 'jump' : 'toggle',
      grade: target.confidence,
      landedMode: 'source',
      transition,
      onOutcome: isJump
        ? (outcome) => {
            if (outcome.status === 'landed') {
              const text = navigation.anchor.selectedText;
              if (
                text &&
                target.confidence === 'exact' &&
                view.state.doc.sliceString(target.point, target.point + text.length) === text
              ) {
                flashSourceLanding(
                  view,
                  target.point,
                  target.point + text.length,
                  target.confidence,
                );
              } else {
                flashSourceLanding(view, target.blockStart, target.blockEnd, target.confidence);
              }
            }
          }
        : undefined,
      onDiscardQueuedTarget: () => clearPendingSourceNavigation(documentPath),
    });
  };
  beginWhenRendered(0);
  return {
    cancel: (reason) => {
      cancelled = true;
      pendingOwner.release();
      handle?.cancel(reason);
    },
  };
}
