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
  const isJump = navigation.intent === 'jump';
  const landingOffset =
    !isJump && navigation.anchor.selectionInBlock === 0 ? target.blockStart : target.point;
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
