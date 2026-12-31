/**
 * PM children stay live (Precedent #no-hidden-content) — they're just not painted. ── Strip rendering & index
 * space ──────────────────────────────────────────── The strip needs each Tab's `label` and a
 * stable `id` (for ARIA pairing).
 */

import { useLingui } from '@lingui/react/macro';
import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { anchorFromHash, hashNamesDocument } from '@/lib/doc-hash';
import { subscribeToRepeatAnchorNavigation } from '../anchor-navigation-event.ts';
import { shownTextCaretFrom } from '../block-ux/keyboard-nav.ts';
import { useEditorDocumentName } from '../document-activity-context.tsx';
import { isInUse } from '../extensions/tab-selection.ts';
import {
  gapCursorAt,
  isShownSelection,
  moveCaretIntoNode,
  selectAnew,
} from '../selection/place-caret.ts';
import { getEditorView } from '../utils/get-editor-view.ts';
import { isYSyncTransaction } from '../ysync-positions.ts';
import type { TabsProps } from './default-components.tsx';
import { InlineTextEdit } from './InlineTextEdit.tsx';
import { type JsxChildHandle, useJsxComponentHost } from './jsx-host-context.tsx';

interface TabSummary {
  index: number;
  label: string;
  panelId: string | null;
}

const SLOT_SELECTOR =
  ':scope > .component-children > [data-node-view-content-react] > .react-renderer';

function readTabSlots(root: HTMLElement): TabSummary[] {
  const renderers = Array.from(root.querySelectorAll<HTMLElement>(SLOT_SELECTOR));
  return renderers.map((r, i) => {
    const tabEl = r.querySelector<HTMLElement>('[data-tab-label]');
    const fromAttr = tabEl?.getAttribute('data-tab-label');
    const label = fromAttr?.trim() || `Tab ${i + 1}`;
    const panelId = tabEl?.getAttribute('data-tab-id') ?? null;
    return { index: i, label, panelId };
  });
}

function isTabRenderer(renderer: HTMLElement): boolean {
  return (
    renderer.querySelector(':scope > .jsx-component-wrapper[data-component-type="tab"]') !== null
  );
}

function tabOrdinalAt(root: HTMLElement, index: number): number | null {
  const renderers = Array.from(root.querySelectorAll<HTMLElement>(SLOT_SELECTOR));
  const target = renderers[index];
  if (!target || !isTabRenderer(target)) return null;
  return renderers.slice(0, index).filter(isTabRenderer).length;
}

function slotIndexOfTab(root: HTMLElement, tabOrdinal: number): number | null {
  const renderers = Array.from(root.querySelectorAll<HTMLElement>(SLOT_SELECTOR));
  let seen = 0;
  for (const [index, renderer] of renderers.entries()) {
    if (!isTabRenderer(renderer)) continue;
    if (seen === tabOrdinal) return index;
    seen++;
  }
  return null;
}

function slotsNow(root: HTMLElement, shown: TabSummary[]): TabSummary[] {
  const now = readTabSlots(root);
  const unchanged =
    now.length === shown.length &&
    now.every((slot, i) => slot.label === shown[i].label && slot.panelId === shown[i].panelId);
  return unchanged ? shown : now;
}

function findNthTabGearButton(root: HTMLElement, index: number): HTMLButtonElement | null {
  const renderers = Array.from(root.querySelectorAll<HTMLElement>(SLOT_SELECTOR));
  const target = renderers[index];
  if (!target) return null;
  return target.querySelector<HTMLButtonElement>('[data-jsx-gear]');
}

function moveCaretOutOfTabs(view: EditorView, start: number): void {
  const { doc, tr } = view.state;
  const $above = doc.resolve(start);
  const $below = doc.resolve(start + ($above.nodeAfter?.nodeSize ?? 0));
  const outside =
    shownTextCaretFrom(view, $below, 1) ??
    shownTextCaretFrom(view, $above, -1) ??
    new GapCursor($above);
  view.dispatch(tr.setSelection(outside));
}

function moveCaretIntoPanel(view: EditorView, slot: HTMLElement): boolean {
  const $panel = view.state.doc.resolve(view.posAtDOM(slot, 0));
  if (moveCaretIntoNode(view, $panel.before(), $panel.parent.nodeSize)) return true;
  const gap = isTabRenderer(slot) ? gapCursorAt($panel) : null;
  if (gap) view.dispatch(view.state.tr.setSelection(gap));
  else moveCaretOutOfTabs(view, $panel.before(-1));
  return gap !== null;
}

export function Tabs({ id, children }: TabsProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [labels, setLabels] = useState<TabSummary[]>([]);
  const [renaming, setRenaming] = useState<{ index: number; tab: JsxChildHandle } | null>(null);
  const [pillGeneration, setPillGeneration] = useState(0);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const prevLabelCountRef = useRef(0);
  const addedHereRef = useRef<{ count: number; index: number } | null>(null);
  const isRemovedHereRef = useRef(false);
  const [pendingAnchor, setPendingAnchor] = useState<string | null>(null);
  const documentName = useEditorDocumentName();
  const host = useJsxComponentHost();
  const canAddTab = host?.addChild != null;
  const trackChild = host?.trackChild;
  const { t } = useLingui();

  const syncTabSlots = useEffectEvent(() => {
    const root = contentRef.current;
    if (!root) return;
    setLabels((shown) => slotsNow(root, shown));
    if (!renaming) return;
    const tabOrdinal = trackChild ? renaming.tab.ordinal() : null;
    if (tabOrdinal === null) {
      if (host && stripRef.current?.contains(root.ownerDocument.activeElement)) {
        getEditorView(host.editor)?.focus();
      }
      setRenaming(null);
      return;
    }
    const index = slotIndexOfTab(root, tabOrdinal);
    if (index !== null && index !== renaming.index) {
      setRenaming({ index, tab: renaming.tab });
      setActiveIndex(index);
      setPillGeneration((generation) => generation + 1);
    }
  });

  useLayoutEffect(() => {
    syncTabSlots();
  });

  useLayoutEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    const revealPanel = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const index = Array.from(root.querySelectorAll(SLOT_SELECTOR)).findIndex((slot) =>
        slot.contains(target),
      );
      if (index < 0) return;
      root.dataset.activeIndex = String(index);
      setActiveIndex(index);
    };
    root.addEventListener('openknowledge:reveal-match', revealPanel);
    return () => root.removeEventListener('openknowledge:reveal-match', revealPanel);
  }, []);

  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    const observer = new MutationObserver(() => syncTabSlots());
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-tab-label', 'data-tab-id'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!host) return;
    const { editor, getPos } = host;
    const noteTabsChangedHere = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      isRemovedHereRef.current = false;
      if (isYSyncTransaction(transaction)) return;
      const pos = getPos();
      if (pos === undefined) return;
      const after = transaction.doc.nodeAt(pos);
      const before = transaction.before.nodeAt(transaction.mapping.invert().map(pos));
      if (!after || !before) return;
      isRemovedHereRef.current = after.childCount < before.childCount;
      if (after.childCount <= before.childCount) return;
      let index = 0;
      while (index < before.childCount && before.child(index) === after.child(index)) index++;
      addedHereRef.current = { count: after.childCount, index };
    };
    editor.on('transaction', noteTabsChangedHere);
    return () => {
      editor.off('transaction', noteTabsChangedHere);
    };
  }, [host]);

  const openSelectedTab = useEffectEvent(() => {
    const root = contentRef.current;
    const view = host && getEditorView(host.editor);
    if (!root || !view || !isInUse(host.editor)) return;
    const slots = Array.from(root.querySelectorAll(SLOT_SELECTOR));
    const { head, anchor } = view.state.selection;
    const [index] = [head, anchor]
      .map((end) => slots.findIndex((slot) => slot.contains(view.domAtPos(end).node)))
      .filter((slot) => slot >= 0);
    if (index === undefined) return;
    root.dataset.activeIndex = String(index);
    setActiveIndex(index);
    selectAnew(view);
  });

  const holdsSelection = useEffectEvent(() => {
    const view = host && getEditorView(host.editor);
    const start = host?.getPos();
    if (!view?.hasFocus() || start === undefined) return false;
    const { doc, selection } = view.state;
    const end = start + (doc.nodeAt(start)?.nodeSize ?? 0);
    return [selection.anchor, selection.head].some((pos) => pos > start && pos < end);
  });

  const safeActive =
    labels.length === 0 ? 0 : Math.min(Math.max(activeIndex, 0), labels.length - 1);

  const keepCaretShown = useEffectEvent(() => {
    const view = host && getEditorView(host.editor);
    const start = host?.getPos();
    if (!view || start === undefined || isShownSelection(view, view.state.selection)) return;
    const slot = contentRef.current?.querySelectorAll<HTMLElement>(SLOT_SELECTOR)[safeActive];
    if (slot) moveCaretIntoPanel(view, slot);
    else moveCaretOutOfTabs(view, start);
  });

  useLayoutEffect(() => {
    const previousCount = prevLabelCountRef.current;
    prevLabelCountRef.current = labels.length;
    if (labels.length < previousCount && isRemovedHereRef.current) {
      isRemovedHereRef.current = false;
      keepCaretShown();
    }
    if (labels.length <= previousCount) return;
    const addedHere = addedHereRef.current;
    addedHereRef.current = null;
    if (renaming) return;
    if (addedHere?.count === labels.length) setActiveIndex(addedHere.index);
    else if (previousCount === 0) openSelectedTab();
  }, [labels.length, renaming]);

  useLayoutEffect(() => {
    const follow = () => {
      const route = currentRoute();
      const namesThisDocument = documentName === null || hashNamesDocument(route, documentName);
      setPendingAnchor(namesThisDocument ? anchorFromHash(route) : null);
    };
    if (!holdsSelection()) follow();
    const unsubscribeRoute = subscribeRoute(follow);
    const stopRepeatNav = subscribeToRepeatAnchorNavigation(follow);
    return () => {
      unsubscribeRoute();
      stopRepeatNav();
    };
  }, [documentName]);

  const keepEditorFocus = (e: React.MouseEvent) => {
    e.preventDefault();
    stripRef.current?.querySelector<HTMLElement>('[data-inline-text-edit]')?.blur();
  };

  const switchTab = (index: number) => {
    if (index === safeActive) return;
    setActiveIndex(index);
    const root = contentRef.current;
    const view = host && getEditorView(host.editor);
    if (!root || !view) return;
    const slot = root.querySelectorAll<HTMLElement>(SLOT_SELECTOR)[index];
    if (!slot) return;
    const { doc, selection } = view.state;
    const $panel = doc.resolve(view.posAtDOM(slot, 0));
    if (selection.to <= $panel.before(-1) || selection.from >= $panel.after(-1)) return;

    root.dataset.activeIndex = String(index);
    if (moveCaretIntoPanel(view, slot)) return;
    view.dom.blur();
    document.getSelection()?.removeAllRanges();
  };

  const openNamedTab = useEffectEvent((root: HTMLElement, index: number) => {
    if (holdsSelection()) switchTab(index);
    root.dataset.activeIndex = String(index);
    setActiveIndex(index);
  });

  useLayoutEffect(() => {
    const root = contentRef.current;
    if (pendingAnchor === null || !root) return;
    const namesGroup = pendingAnchor === id;
    const idx = namesGroup ? 0 : labels.findIndex((s) => s.panelId === pendingAnchor);
    if (idx < 0) return;
    setPendingAnchor(null);
    openNamedTab(root, idx);
    if (namesGroup) return;
    queueMicrotask(() => {
      const el = root.ownerDocument.getElementById(pendingAnchor);
      el?.scrollIntoView({ block: 'start', behavior: 'auto' });
    });
  }, [pendingAnchor, labels, id]);

  const handleStripKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (labels.length === 0) return;
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') nextIndex = (safeActive + 1) % labels.length;
    else if (e.key === 'ArrowLeft') nextIndex = (safeActive - 1 + labels.length) % labels.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = labels.length - 1;
    if (nextIndex === null) return;
    e.preventDefault();
    switchTab(nextIndex);
    const buttons = stripRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  };

  return (
    <div className="tabs" id={id}>
      <div className="tabs-strip" contentEditable={false}>
        <div
          ref={stripRef}
          role="tablist"
          aria-label={id ? t`Tabs: ${id}` : t`Tabs`}
          className="tabs-tablist"
          onKeyDown={handleStripKeyDown}
        >
          {labels.map((s) => {
            const tabButtonId = s.panelId ? `${s.panelId}-tab` : undefined;
            if (renaming?.index === s.index && host) {
              const { tab } = renaming;
              return (
                <InlineTextEdit
                  key="rename"
                  editor={host.editor}
                  value={s.label}
                  ariaLabel={t`Tab label`}
                  className="tabs-strip-pill"
                  initialSelection="all"
                  onDone={() => setRenaming(null)}
                  onCommit={(next) => tab.setTextProp('label', next)}
                />
              );
            }
            return (
              // oxlint-disable-next-line ok/no-raw-html-interactive-element -- part of the page's own tab strip, drawn from its content.
              <button
                key={`${pillGeneration}:${s.index}`}
                id={tabButtonId}
                type="button"
                role="tab"
                className="tabs-strip-pill"
                data-active={s.index === safeActive}
                aria-selected={s.index === safeActive}
                aria-controls={s.panelId ?? undefined}
                tabIndex={s.index === safeActive ? 0 : -1}
                onMouseDown={keepEditorFocus}
                onClick={() => {
                  if (s.index !== safeActive) {
                    switchTab(s.index);
                    return;
                  }
                  const root = contentRef.current;
                  if (!root) return;
                  if (trackChild && tabOrdinalAt(root, s.index) !== null) return;
                  findNthTabGearButton(root, s.index)?.click();
                }}
                onDoubleClick={() => {
                  const root = contentRef.current;
                  const tabOrdinal = root ? tabOrdinalAt(root, s.index) : null;
                  const tab = tabOrdinal === null ? null : trackChild?.('Tab', tabOrdinal);
                  if (tab) setRenaming({ index: s.index, tab });
                }}
              >
                {s.label}
              </button>
            );
          })}
        </div>
        {canAddTab && (
          // oxlint-disable-next-line ok/no-raw-html-interactive-element -- part of the page's own tab strip, drawn from its content.
          <button
            type="button"
            className="tabs-strip-add"
            aria-label={t`Add tab`}
            title={t`Add tab`}
            onMouseDown={keepEditorFocus}
            onClick={() => host?.addChild?.()}
            data-tabs-strip-add=""
          >
            +
          </button>
        )}
      </div>
      <div ref={contentRef} className="tabs-content" data-active-index={safeActive}>
        {children}
      </div>
    </div>
  );
}
