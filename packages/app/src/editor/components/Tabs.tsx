/**
 * PM children stay live (Precedent #no-hidden-content) — they're just not painted. ── Strip rendering & index
 * space ──────────────────────────────────────────── The strip needs each Tab's `label` and a
 * stable `id` (for ARIA pairing).
 */

import { useLingui } from '@lingui/react/macro';
import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Node as PmNode } from '@tiptap/pm/model';
import { type Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { Mapping, StepMap } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { anchorFromHash, hashNamesDocument } from '@/lib/doc-hash';
import { subscribeToRepeatAnchorNavigation } from '../anchor-navigation-event.ts';
import { shownTextCaretFrom } from '../block-ux/keyboard-nav.ts';
import { useEditorDocumentName } from '../document-activity-context.tsx';
import { isOwnUndoRedo } from '../extensions/autonomous-fragment-edit.ts';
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

interface SeenTabs {
  readonly tabs: PmNode;
  readonly selection: Selection;
}

function nameOf({ attrs }: PmNode): string | undefined {
  return attrs.props?.label;
}

function changeBetween(before: PmNode, after: PmNode) {
  const at = before.content.findDiffStart(after.content);
  const end = before.content.findDiffEnd(after.content);
  if (at === null || end === null) return { at: 0, removed: 0, added: 0 };
  const shared = Math.max(0, at - Math.min(end.a, end.b));
  return { at, removed: end.a + shared - at, added: end.b + shared - at };
}

function sharedEnds(old: string, now: string): { start: number; end: number } {
  const most = Math.min(old.length, now.length);
  let [start, end] = [0, 0];
  while (start < most && old[start] === now[start]) start++;
  while (end < most && old[old.length - 1 - end] === now[now.length - 1 - end]) end++;
  if (/[\uD800-\uDBFF]$/.test(old.slice(0, start))) start--;
  if (end > 0 && /^[\uDC00-\uDFFF]/.test(old.slice(-end))) end--;
  return { start, end };
}

interface TabText {
  readonly letters: string;
  readonly words: readonly string[];
  readonly counts: ReadonlyMap<string, number>;
}

function textOf(tab: PmNode): TabText {
  const letters = tab.textBetween(0, tab.content.size, ' ');
  const words = letters.match(/\S+/g) ?? [];
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return { letters, words, counts };
}

function shareKept(kept: number, before: number, after: number): number {
  return (3 * (kept / Math.max(1, before)) + kept / Math.max(1, after)) / 4;
}

function howAlike(before: TabText, after: TabText): { share: number; withoutName: number } {
  if (before.letters === after.letters) return { share: 1, withoutName: 1 };
  let words = 0;
  for (const [word, count] of before.counts) words += Math.min(count, after.counts.get(word) ?? 0);
  const [old, now] = [before.letters.length, after.letters.length];
  const { start, end } = sharedEnds(before.letters, after.letters);
  const share = Math.max(
    shareKept(words, before.words.length, after.words.length),
    shareKept(Math.min(start + end, old, now), old, now),
  );
  return { share, withoutName: words > 1 && share > 0.6 ? share : 0 };
}

function isUnchanged(was: PmNode, is: PmNode): boolean {
  return was.textContent === '' ? was.eq(is) : was.content.eq(is.content);
}

function withoutNumbers(name = ''): string {
  return name.replace(/(?<!\d)\d{1,2}(?!\d)/g, '');
}

function placeByName(name: string | undefined, before: PmNode, after: PmNode): number | null {
  const [old, now] = [before, after].map(({ children }) => children.map(nameOf));
  const kept = now.filter((other) => old.includes(other));
  const left = old.filter((other) => kept.includes(other));
  const isInOrder = kept.length === left.length && kept.every((other, i) => other === left[i]);
  return isInOrder && kept.includes(name) ? now.indexOf(name) : null;
}

function placeItKept(shown: number, before: PmNode, after: PmNode): number | null {
  const [open, there] = [before.child(shown), after.maybeChild(shown)];
  const name = nameOf(open);
  const isNamed = (tab: PmNode) => nameOf(tab) === name;
  if (there && isNamed(there) && isUnchanged(open, there)) return shown;
  const isSameCount = before.childCount === after.childCount;
  const changed = before.children.filter((tab, i) => {
    const now = after.maybeChild(i);
    return !now || !isUnchanged(tab, now);
  });
  if (isSameCount && changed.length < 2) return shown;
  const others = before.children.filter((tab) => tab !== open);
  if (others.some((tab) => withoutNumbers(nameOf(tab)) === withoutNumbers(name))) {
    const isTaken = (now: PmNode) => others.some((tab) => isNamed(tab) || isUnchanged(tab, now));
    return isSameCount &&
      before.children.every((tab, i) => nameOf(tab) === nameOf(after.child(i))) &&
      !isTaken(after.child(shown))
      ? shown
      : null;
  }
  const place = placeByName(name, before, after) ?? shown;
  const now = after.maybeChild(place);
  if (!now || !isNamed(now)) return null;
  const hasWords = /\S\s+\S/.test(open.textContent) && !isUnchanged(open, now);
  const holdsItNow = (tab: PmNode) =>
    isUnchanged(open, tab) && !before.children.some((old) => nameOf(old) === nameOf(tab));
  const isElsewhere = after.children.some(
    (tab) => tab !== now && (isNamed(tab) || (hasWords && holdsItNow(tab))),
  );
  return isElsewhere ? null : place;
}

function placeOf(shown: number, before: PmNode, after: PmNode): number | null {
  const kept = placeItKept(shown, before, after);
  if (kept !== null) return kept;
  const [old, now] = [before, after].map(({ children }) =>
    children.map((tab, place) => ({ tab, place, text: textOf(tab) })),
  );
  let pairs = old
    .flatMap((was) =>
      now.map((is) => {
        const { share, withoutName } = howAlike(was.text, is.text);
        const isNamed = nameOf(was.tab) === nameOf(is.tab);
        const isItsText = was.place !== shown && isUnchanged(was.tab, is.tab);
        const likeness = isNamed ? share + 0.6 : withoutName;
        return {
          from: was.place,
          to: is.place,
          likeness: likeness + (isItsText ? 1 : 0),
          distance: Math.abs(was.place - is.place),
        };
      }),
    )
    .filter((pair) => pair.likeness > 0)
    .sort((a, b) => b.likeness - a.likeness || a.distance - b.distance);
  while (pairs.length > 0 && pairs[0].from !== shown) {
    const [{ from, to }] = pairs;
    pairs = pairs.filter((pair) => pair.from !== from && pair.to !== to);
  }
  return pairs[0]?.to ?? null;
}

function textIn(tab: PmNode, end = tab.content.size): string {
  return tab.textBetween(0, end, '\n', '\uFFFC');
}

function placeInText(tab: PmNode, offset: number): number {
  let [low, high] = [0, tab.content.size];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (textIn(tab, middle).length < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

interface Panel {
  readonly tab: PmNode;
  readonly start: number;
}

interface CarriedSelection {
  readonly selection: Selection;
  readonly isWhole: boolean;
}

interface Range {
  readonly from: number;
  readonly to: number;
}

const PREVIOUS_WORD = /(?:\S+[^\S\n]+|\n)?$/;
const NEXT_WORD = /^(?:[^\S\n]+\S+|\n)?/;

function wordsAround(text: string, { from, to }: Range): Range[] {
  const start = from - (/\S*$/.exec(text.slice(0, from))?.[0].length ?? 0);
  const end = to + (/^\S*/.exec(text.slice(to))?.[0].length ?? 0);
  const [previous] = PREVIOUS_WORD.exec(text.slice(0, start)) ?? [''];
  const [next] = NEXT_WORD.exec(text.slice(end)) ?? [''];
  const wide = { from: start - previous.length, to: end + next.length };
  const oneSided = [
    { from: wide.from, to: end },
    { from: start, to: wide.to },
  ].filter(
    (side) => from === to || (text.slice(side.from, side.to).match(/\S+/g)?.length ?? 0) > 2,
  );
  return [wide, ...oneSided];
}

function placesOf(text: string, words: string): number[] {
  const places: number[] = [];
  const isEdge = (letter: string | undefined) => letter === undefined || /\s/.test(letter);
  for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1)) {
    const isWhole =
      (isEdge(words[0]) || isEdge(text[at - 1])) &&
      (isEdge(words.at(-1)) || isEdge(text[at + words.length]));
    if (isWhole) places.push(at);
  }
  return places;
}

function wordsBeside(text: string, { from, to }: Range): { front: string[]; behind: string[] } {
  const [front, behind] = [text.slice(0, from), text.slice(to)].map(
    (side) => new Set(side.match(/\S+/g)),
  );
  return {
    front: [...front].filter((word) => !behind.has(word)),
    behind: [...behind].filter((word) => !front.has(word)),
  };
}

function hasPassedWords(old: string, now: string, was: Range, is: Range): boolean {
  const [before, after] = [wordsBeside(old, was), wordsBeside(now, is)];
  return (
    before.front.some((word) => after.behind.includes(word)) ||
    before.behind.some((word) => after.front.includes(word))
  );
}

function whereNow(old: string, now: string, range: Range, isMarked: boolean): Range | null {
  const { start, end } = sharedEnds(old, now);
  for (const { from, to } of wordsAround(old, range)) {
    const words = old.slice(from, to);
    if (words.trim() === '') continue;
    const [before, after] = [placesOf(old, words), placesOf(now, words)];
    const isInStart = to <= start;
    const isInEnd = from >= old.length - end;
    const place =
      before.length === 1 && after.length === 1
        ? after[0]
        : isInStart !== isInEnd || old === now
          ? from + (isInStart ? 0 : now.length - old.length)
          : undefined;
    if (place === undefined || !after.includes(place)) continue;
    const is = { from: place + range.from - from, to: place + range.to - from };
    if (!isMarked || !hasPassedWords(old, now, range, is)) return is;
  }
  return null;
}

function textOfPanel({ tab }: Panel): string {
  return `\n${textIn(tab)}\n`;
}

function rangeIn({ tab, start }: Panel, { from, to }: Selection): Range {
  const offsetOf = (pos: number) => textIn(tab, pos - start - 1).length + 1;
  return { from: offsetOf(from), to: offsetOf(to) };
}

function carriedByText(
  selection: TextSelection,
  was: Panel,
  is: Panel,
  doc: PmNode,
): CarriedSelection {
  const [old, now] = [was, is].map(textOfPanel);
  const { from, to } = rangeIn(was, selection);
  const isMarked = from !== to;
  const whole = whereNow(old, now, { from, to }, isMarked);
  const caret = whole ?? whereNow(old, now, { from: to, to }, isMarked);
  const nearest = Math.min(sharedEnds(old, now).start, now.length - 1);
  const range = caret ?? { from: nearest, to: nearest };
  const [$from, $to] = [range.from, range.to].map((offset) =>
    doc.resolve(is.start + 1 + placeInText(is.tab, offset - 1)),
  );
  const isForward = selection.anchor <= selection.head;
  return {
    selection: TextSelection.between(isForward ? $from : $to, isForward ? $to : $from),
    isWhole: whole !== null,
  };
}

function carriedByPlace(
  selection: Selection,
  was: Panel,
  is: Panel,
  doc: PmNode,
): CarriedSelection {
  const { at, removed, added } = changeBetween(was.tab, is.tab);
  const change = was.start + 1 + at;
  const isOutside = [selection.from, selection.to].every(
    (pos) => pos <= change || pos >= change + removed,
  );
  return {
    selection: selection.map(
      doc,
      new Mapping([
        StepMap.offset(-was.start),
        new StepMap([at + 1, removed, added]),
        StepMap.offset(is.start),
      ]),
    ),
    isWhole: isOutside,
  };
}

function wordsAt({ $from, $to }: Selection): string {
  const before = textIn($from.parent, $from.parentOffset);
  const behind = textIn($to.parent).slice(textIn($to.parent, $to.parentOffset).length);
  const inside = $from.doc.textBetween($from.pos, $to.pos, '\n', '\uFFFC');
  return `${/\S*$/.exec(before)?.[0]}${inside}${/^\S*/.exec(behind)?.[0]}`;
}

function likelier(
  own: Selection | null,
  carried: CarriedSelection | null,
  seen: Selection,
  hasPassedOthers: boolean,
): Selection | null {
  if (!own || !carried) return own ?? carried?.selection ?? null;
  if (carried.isWhole) return carried.selection;
  if (!(own instanceof TextSelection)) return own;
  return wordsAt(own) === wordsAt(seen) && !hasPassedOthers ? own : carried.selection;
}

function startOfTab({ $from, $to }: Selection, tabs: PmNode, place: number): number | null {
  const [start, startOfLast] = [$from, $to].map(($pos) => {
    for (let depth = $pos.depth; depth > 0; depth--)
      if ($pos.node(depth) === tabs)
        return $pos.index(depth) === place ? $pos.posAtIndex(place, depth) : null;
    return null;
  });
  return start === startOfLast ? start : null;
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
  const seenRef = useRef<SeenTabs | null>(null);
  const pillToFocusRef = useRef<number | null>(null);
  const [pendingAnchor, setPendingAnchor] = useState<string | null>(null);
  const documentName = useEditorDocumentName();
  const host = useJsxComponentHost();
  const canAddTab = host?.addChild != null;
  const trackChild = host?.trackChild;
  const { t } = useLingui();

  const showTab = (root: HTMLElement, place: number) => {
    if (stripRef.current?.querySelector('[role="tab"]:focus')) pillToFocusRef.current = place;
    root.dataset.activeIndex = String(place);
    setActiveIndex(place);
  };

  const followOpenTab = useEffectEvent((isByOthers: boolean) => {
    const root = contentRef.current;
    const view = host && getEditorView(host.editor);
    const start = host?.getPos();
    if (!root || !view || start === undefined) return;
    const { doc, selection } = view.state;
    const tabs = doc.nodeAt(start);
    const seen = seenRef.current;
    seenRef.current = tabs && { tabs, selection };
    if (!isByOthers || !seen || !tabs?.childCount || seen.tabs === tabs) return;
    const slots = root.querySelectorAll<HTMLElement>(SLOT_SELECTOR);
    const shown = Number(root.dataset.activeIndex);
    const open = seen.tabs.maybeChild(shown);
    if (!open || slots.length !== tabs.childCount) return;

    const kept = placeOf(shown, seen.tabs, tabs);
    const place = kept ?? Math.min(shown, tabs.childCount - 1);
    const isStillInIt = startOfTab(selection, tabs, place) !== null;
    if (place !== shown) showTab(root, place);
    else if (isStillInIt) return;

    const before = startOfTab(seen.selection, seen.tabs, shown);
    if (before === null || view.composing) return;
    const own = isStillInIt ? selection : null;
    let carried: CarriedSelection | null = null;
    let hasPassedOthers = false;
    if (kept !== null) {
      const was = { tab: open, start: before };
      const is = { tab: tabs.child(kept), start: doc.resolve(start + 1).posAtIndex(kept) };
      carried =
        seen.selection instanceof TextSelection
          ? carriedByText(seen.selection, was, is, doc)
          : carriedByPlace(seen.selection, was, is, doc);
      hasPassedOthers =
        own !== null &&
        !seen.selection.empty &&
        hasPassedWords(
          textOfPanel(was),
          textOfPanel(is),
          rangeIn(was, seen.selection),
          rangeIn(is, own),
        );
    }
    const caret = likelier(own, carried, seen.selection, hasPassedOthers);
    if (caret && startOfTab(caret, tabs, place) !== null)
      view.dispatch(view.state.tr.setSelection(caret));
    else moveCaretIntoPanel(view, slots[place]);
    selectAnew(view);
  });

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

  useLayoutEffect(() => {
    if (!host) return;
    const { editor } = host;
    followOpenTab(true);
    const follow = ({ transaction }: { transaction: Transaction }) => {
      const { current: seen } = seenRef;
      const { doc, selection } = editor.state;
      const start = host.getPos();
      if (transaction.docChanged)
        followOpenTab(isYSyncTransaction(transaction) && !isOwnUndoRedo(transaction));
      else if (seen && start !== undefined && doc.nodeAt(start) === seen.tabs)
        seenRef.current = { ...seen, selection };
    };
    editor.on('transaction', follow);
    return () => {
      editor.off('transaction', follow);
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

  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip || pillToFocusRef.current !== safeActive) return;
    pillToFocusRef.current = null;
    const { activeElement, body } = strip.ownerDocument;
    if (activeElement !== body && !strip.contains(activeElement)) return;
    const pills = strip.querySelectorAll<HTMLElement>('[role="tab"]');
    pills[safeActive]?.focus({ preventScroll: true });
  });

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
