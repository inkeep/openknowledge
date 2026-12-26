import { storageName } from '@inkeep/openknowledge-core/names';
import type { JSONContent } from '@tiptap/core';
import { type RefObject, useEffect, useSyncExternalStore } from 'react';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';
import { composerDocHasContent, readComposerDoc } from '@/editor/composer-mention/composer-doc';
import {
  type BrowserStorageScope,
  localItem,
  type StoredItem,
  sessionItem,
} from '@/lib/browser-storage/web-storage';
import { brainStorageScope, pageAccountForStorage, subscribePageBrain } from '@/lib/storage-scope';

const DRAFT_BASE = 'ask-ai-draft-v2';
const SIGNED_OUT_DRAFT_NAME = 'ok-ask-ai-draft-v2';

interface StoredDraft {
  readonly doc: JSONContent | null;
  readonly agent: string | null;
}

interface ComposerDraftState extends StoredDraft {
  readonly dismissed: boolean;
}

const EMPTY: ComposerDraftState = { doc: null, agent: null, dismissed: false };

interface DraftPlace {
  readonly owner: string;
  readonly own: StoredItem;
  readonly shared: StoredItem;
}

type DraftBox = 'shown' | 'home';

function draftScope(box: DraftBox): { base: string; scope: BrowserStorageScope } | undefined {
  const page = pageAccountForStorage();
  if (page === undefined) return undefined;
  const brain = box === 'home' ? undefined : brainStorageScope();
  if (brain !== undefined) return { base: DRAFT_BASE, scope: brain };
  if (page.signedIn) return { base: DRAFT_BASE, scope: { per: 'account', account: page.account } };
  return {
    base: SIGNED_OUT_DRAFT_NAME,
    scope: { per: 'app', because: 'a draft typed while signed out belongs to no account' },
  };
}

function draftPlace(box: DraftBox = 'shown'): DraftPlace | null {
  const at = draftScope(box);
  if (at === undefined) return null;
  const owner = storageName(at.base, at.scope);
  const own = sessionItem(at.base, at.scope);
  const shared = localItem(at.base, at.scope);
  return owner === undefined || own === undefined || shared === undefined
    ? null
    : { owner, own, shared };
}

interface LoadedDraft {
  readonly place: DraftPlace | null;
  readonly state: ComposerDraftState;
}

// precedent #project-scope-as-one-unit app-wide: mirrors the stored Ask AI draft of whichever brain is shown, re-read when the brain changes.
let loaded: LoadedDraft | null = null;
type DraftChange =
  | { readonly kind: 'sent'; readonly isAllOf: (left: JSONContent | null) => boolean }
  | { readonly kind: 'given-back'; readonly doc: JSONContent; readonly above: JSONContent | null }
  | {
      readonly kind: 'rewritten';
      readonly before: JSONContent | null;
      readonly left: JSONContent;
    };
type SentBox = 'cleared' | 'holds-newer-draft' | 'newer-send-pending';
type DraftListener = (change?: DraftChange) => void;
const listeners = new Set<DraftListener>();

interface SentPrompt {
  readonly owner: string | undefined;
  readonly words: string;
  unsent?: 'stayed' | 'returned';
}

interface OtherPlace {
  readonly read: () => { readonly doc: JSONContent | null; readonly isOpen: boolean } | null;
  readonly write: (doc: JSONContent) => boolean;
}

interface UnsentPrompt {
  readonly prompt: SentPrompt;
  readonly from: DraftPlace | null;
  readonly doc: JSONContent;
  readonly agent: string | null;
  readonly elsewhere: OtherPlace | undefined;
}

// precedent #project-scope-as-one-unit app-wide: the prompts this window is sending, each under the draft place it was written in, so a box of that place knows its words were sent.
const onTheirWay = new Set<SentPrompt>();

// precedent #project-scope-as-one-unit app-wide: the prompts of this window that wait until an agent is turned on, each under the draft place it was written in.
const waitingForAgent = new Set<SentPrompt>();

// precedent #project-scope-as-one-unit app-wide: prompts that could not be sent, each held until no other prompt of its place is on its way.
let owedBack: readonly UnsentPrompt[] = [];

function storedDraft(item: StoredItem): StoredDraft | null {
  const raw = item.read();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { agent, ...doc }: JSONContent & { agent?: unknown } = parsed;
    return { doc, agent: typeof agent === 'string' ? agent : null };
  } catch (err) {
    console.warn('failed to parse stored draft — clearing', err);
    return null;
  }
}

function load(place: DraftPlace | null): ComposerDraftState {
  if (place === null) return EMPTY;
  if (place.own.read() !== null) return { ...EMPTY, ...storedDraft(place.own) };
  const state = { ...EMPTY, ...storedDraft(place.shared) };
  place.own.write(draftRecord(state));
  return state;
}

function ensureLoaded(): LoadedDraft {
  const place = draftPlace();
  if (loaded === null || loaded.place?.owner !== place?.owner)
    loaded = { place, state: load(place) };
  return loaded;
}

function sameDoc(a: JSONContent | null, b: JSONContent | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function draftRecord({ doc, agent }: StoredDraft): string {
  return JSON.stringify(doc === null || agent === null ? doc : { ...doc, agent });
}

function holds(item: StoredItem, doc: JSONContent | null): boolean {
  return sameDoc(storedDraft(item)?.doc ?? null, doc);
}

function emptyStored(place: DraftPlace | null, expected: JSONContent | null): void {
  if (place === null) return;
  if (holds(place.own, expected)) place.own.write(draftRecord(EMPTY));
  if (holds(place.shared, expected)) place.shared.remove();
}

function notify(change?: DraftChange): void {
  for (const listener of listeners) listener(change);
}

export function getComposerDraft(): ComposerDraftState {
  return ensureLoaded().state;
}

export function setComposerDraftDoc(doc: JSONContent | null): void {
  const next = composerDocHasContent(doc) ? doc : null;
  const { place, state } = ensureLoaded();
  const draft = { doc: next, agent: next === null ? null : state.agent };
  loaded = { place, state: { ...state, ...draft } };
  if (next === null) emptyStored(place, state.doc);
  else {
    place?.own.write(draftRecord(draft));
    place?.shared.write(draftRecord(draft));
  }
  notify();
}

export function setComposerDraftAgent(agent: string | null): void {
  const { place, state } = ensureLoaded();
  const draft = { doc: state.doc, agent };
  loaded = { place, state: { ...state, ...draft } };
  if (place !== null && draft.doc !== null) {
    place.own.write(draftRecord(draft));
    if (holds(place.shared, draft.doc)) place.shared.write(draftRecord(draft));
  }
  notify();
}

export function setComposerDismissed(dismissed: boolean): void {
  const { place, state } = ensureLoaded();
  if (state.dismissed === dismissed) return;
  loaded = { place, state: { ...state, dismissed } };
  notify();
}

export function clearComposerDraft(): void {
  setComposerDraftDoc(null);
}

export function sentComposerDraft(
  sent: JSONContent | null,
  {
    words = '',
    writtenOn = 'shown',
    agent = getComposerDraft().agent,
    standsElsewhere = () => false,
    elsewhere,
  }: {
    words?: string;
    writtenOn?: DraftBox;
    agent?: string | null;
    standsElsewhere?: (left: JSONContent | null) => boolean;
    elsewhere?: OtherPlace;
  } = {},
): {
  readonly retry: () => boolean;
  readonly resume: () => boolean;
  readonly unedited: () => boolean;
  readonly delivered: (clearBox?: () => SentBox) => void;
  readonly failed: () => void;
  readonly release: () => void;
  readonly parking: (
    onParked: () => void,
    onRetry: () => void,
  ) => {
    readonly parked: () => void;
    readonly retry: () => boolean;
    readonly resume: () => boolean;
  };
} {
  const from = draftPlace(writtenOn);
  const { doc: before } = getComposerDraft();
  const doc = composerDocHasContent(sent) ? sent : null;
  const prompt: SentPrompt = { owner: from?.owner, words };
  const mark = () => {
    onTheirWay.add(prompt);
    notify();
  };
  const release = () => releasePrompt(prompt);
  const sentContent = JSON.stringify(readComposerDoc(doc));
  const isAllOf = (left: JSONContent | null) => {
    const content = readComposerDoc(left);
    return doc === null ? content.instruction === words : JSON.stringify(content) === sentContent;
  };
  const clearWords = () => {
    const left = draftAt(from).doc;
    const isWhole = sameDoc(left, doc) || isAllOf(left);
    if (draftPlace()?.owner !== from?.owner) {
      emptyStored(from, isWhole ? left : doc);
      return;
    }
    if (isWhole) clearComposerDraft();
    notify({ kind: 'sent', isAllOf });
  };
  const retry = () => {
    const sharesWords = [...onTheirWay].some(
      (other) =>
        other.owner === prompt.owner &&
        (other.words === words || holdsWords(other.words, words) || holdsWords(words, other.words)),
    );
    if (sharesWords) return false;
    mark();
    return true;
  };
  const standsAlone = () => {
    const left = draftAt(from).doc;
    return standsElsewhere(left) || isAllOf(left);
  };
  const standsWithOtherText = () =>
    doc !== null &&
    [draftAt(from).doc, elsewhere?.read()?.doc ?? null].some(
      (left) => placeOf(prompt, left, doc) !== -1,
    );
  const resume = () => {
    waitingForAgent.delete(prompt);
    return (standsAlone() || standsWithOtherText()) && retry();
  };
  mark();
  return {
    retry,
    resume,
    unedited: () => getComposerDraft().doc === before,
    delivered(clearBox) {
      owedBack = owedBack.filter((unsent) => unsent.prompt !== prompt);
      if (doc !== null && prompt.unsent !== undefined) takeOut(prompt, from, doc, elsewhere);
      const box = clearBox?.() ?? 'cleared';
      if (box === 'cleared') clearWords();
      release();
    },
    failed() {
      if (!onTheirWay.has(prompt)) return;
      prompt.unsent ??= 'stayed';
      if (doc !== null && !standsElsewhere(draftAt(from).doc))
        owedBack = [...owedBack, { prompt, from, doc, agent, elsewhere }];
      release();
    },
    release,
    parking: (onParked, onRetry) => ({
      retry() {
        if (!retry()) return false;
        onRetry();
        return true;
      },
      parked() {
        if (words !== '') waitingForAgent.add(prompt);
        release();
        onParked();
      },
      resume,
    }),
  };
}

function draftAt(place: DraftPlace | null): ComposerDraftState {
  const shown = ensureLoaded();
  return shown.place?.owner === place?.owner ? shown.state : load(place);
}

function releasePrompt(prompt: SentPrompt): void {
  if (!onTheirWay.delete(prompt)) return;
  if (![...onTheirWay].some(({ owner }) => owner === prompt.owner)) {
    const isDue = ({ from }: UnsentPrompt) => from?.owner === prompt.owner;
    const due = owedBack.filter(isDue);
    owedBack = owedBack.filter((unsent) => !isDue(unsent));
    for (const unsent of due.toReversed()) if (giveBack(unsent)) unsent.prompt.unsent = 'returned';
  }
  notify();
}

function linesOf(doc: JSONContent | null): JSONContent[] {
  return (doc?.content ?? []).flatMap(({ content = [], ...paragraph }) => {
    const lines: JSONContent[][] = [[]];
    for (const node of content) {
      if (node.type === 'hardBreak') lines.push([]);
      else lines.at(-1)?.push(node);
    }
    return lines.map((line) => (line.length === 0 ? paragraph : { ...paragraph, content: line }));
  });
}

function promptLines(doc: JSONContent): JSONContent[] {
  const lines = linesOf(doc);
  return lines.slice(0, lines.findLastIndex(({ content }) => content !== undefined) + 1);
}

function placeIn(left: JSONContent | null, prompt: JSONContent): number {
  const standing = linesOf(left);
  const unsent = promptLines(prompt);
  return standing.findIndex((_, at) =>
    sameDoc({ content: standing.slice(at, at + unsent.length) }, { content: unsent }),
  );
}

function placeOf({ unsent }: SentPrompt, left: JSONContent | null, doc: JSONContent): number {
  const at = placeIn(left, doc);
  return unsent === 'returned' || (unsent === 'stayed' && at === 0) ? at : -1;
}

function above(prompt: JSONContent, left: JSONContent | null): JSONContent {
  return { ...prompt, content: [...(prompt.content ?? []), ...(left?.content ?? [])] };
}

function giveBack({ from, doc, agent, elsewhere }: UnsentPrompt): boolean {
  const left = draftAt(from);
  const other = elsewhere?.read() ?? null;
  if (other !== null && (other.isOpen || left.doc === null)) {
    if (placeIn(other.doc, doc) !== -1) return false;
    if (elsewhere?.write(above(doc, other.doc)) === true) {
      if (draftPlace()?.owner === from?.owner)
        notify({ kind: 'given-back', doc, above: other.doc });
      return true;
    }
  }
  if (placeIn(left.doc, doc) !== -1) return false;
  const draft = { doc: above(doc, left.doc), agent: left.agent ?? agent };
  rewriteDraft(from, left.doc, draft, { kind: 'given-back', doc, above: left.doc });
  return true;
}

function withoutPrompt(
  prompt: SentPrompt,
  left: JSONContent | null,
  doc: JSONContent,
): JSONContent | null {
  const at = placeOf(prompt, left, doc);
  if (left === null || at === -1) return null;
  const content = linesOf(left).toSpliced(at, promptLines(doc).length);
  return composerDocHasContent({ content }) ? { ...left, content } : null;
}

function takeOut(
  prompt: SentPrompt,
  from: DraftPlace | null,
  doc: JSONContent,
  elsewhere: OtherPlace | undefined,
): void {
  const recorded = elsewhere?.read()?.doc ?? null;
  const other = withoutPrompt(prompt, recorded, doc);
  if (other !== null && elsewhere?.write(other) && draftPlace()?.owner === from?.owner)
    notify({ kind: 'rewritten', before: recorded, left: other });
  const { doc: before, agent } = draftAt(from);
  const left = withoutPrompt(prompt, before, doc);
  if (left !== null)
    rewriteDraft(from, before, { doc: left, agent }, { kind: 'rewritten', before, left });
}

export function keepArrivalEditHere() {
  const from = draftPlace();
  return (edit: JSONContent, agent: string | null) => {
    const home = draftPlace('home');
    const onHome = draftAt(home).doc;
    if (placeIn(onHome, edit) !== -1) return;
    const isShownOnHome =
      draftPlace()?.owner === home?.owner &&
      [...openBoxes].some((box) => holdsInstruction(box, readComposerDoc(edit).instruction));
    const place = onHome === null && isShownOnHome ? home : from;
    const { doc: before, agent: chosen } = draftAt(place);
    const left = { ...edit, content: [...(before?.content ?? []), ...(edit.content ?? [])] };
    const draft = { doc: left, agent: agent ?? chosen };
    rewriteDraft(place, before, draft, { kind: 'rewritten', before, left });
  };
}

function rewriteDraft(
  from: DraftPlace | null,
  before: JSONContent | null,
  draft: StoredDraft,
  change: DraftChange,
): void {
  from?.own.write(draftRecord(draft));
  if (from !== null && holds(from.shared, before)) from.shared.write(draftRecord(draft));
  const shown = ensureLoaded();
  if (shown.place?.owner !== from?.owner) return;
  loaded = { place: shown.place, state: { ...shown.state, ...draft } };
  notify(change);
}

function holdsWords(text: string, words: string): boolean {
  const lines = (from: string) => `\n${from.split(/\s*\n\s*/).join('\n')}\n`;
  return words !== '' && lines(text).includes(lines(words));
}

export function promptWaitsForAgent(words: string): boolean {
  const owner = draftPlace()?.owner;
  return [...waitingForAgent].some((prompt) => prompt.owner === owner && prompt.words === words);
}

export function promptIsOnItsWay(words: string, box: DraftBox = 'shown'): boolean {
  if (onTheirWay.size === 0) return false;
  const owner = draftPlace(box)?.owner;
  return [...onTheirWay].some(
    (prompt) =>
      prompt.owner === owner &&
      (prompt.words === words || (prompt.unsent !== undefined && holdsWords(words, prompt.words))),
  );
}

export function wordsChangedOutsideDraft(): void {
  notify();
}

export function subscribeComposerDraft(listener: DraftListener): () => void {
  listeners.add(listener);
  const stopBrain = subscribePageBrain(() => listener());
  return () => {
    listeners.delete(listener);
    stopBrain();
  };
}

export function __resetComposerDraftForTests(): void {
  loaded = null;
  onTheirWay.clear();
  waitingForAgent.clear();
  owedBack = [];
}

type DraftInput = RefObject<Pick<
  ComposerMentionInputHandle,
  'getContent' | 'getDoc' | 'setDoc' | 'prependDoc' | 'clear'
> | null>;

// precedent #project-scope-as-one-unit app-wide: the prompt boxes this window shows, so an edit that one of them holds is not stored a second time.
const openBoxes = new Set<DraftInput>();

function holdsInstruction(box: DraftInput, words: string): boolean {
  return box.current?.getContent().instruction === words;
}

export function useDraftSettlement(
  inputRef: DraftInput,
  untouchedSeed?: RefObject<string | null>,
  isOwnSeed = false,
): void {
  useEffect(() => {
    openBoxes.add(inputRef);
    return () => {
      openBoxes.delete(inputRef);
    };
  }, [inputRef]);
  useEffect(
    () =>
      subscribeComposerDraft((change) => {
        const input = inputRef.current;
        if (change === undefined || input === null) return;
        if (change.kind === 'sent') {
          if (change.isAllOf(input.getDoc())) input.clear();
          return;
        }
        const doc = input.getDoc();
        const inBox = composerDocHasContent(doc) ? doc : null;
        const stood = change.kind === 'given-back' ? change.above : change.before;
        const holdsSeed = typeof untouchedSeed?.current === 'string';
        if (!sameDoc(inBox, stood) && !holdsSeed) return;
        if (change.kind === 'rewritten') input.setDoc(change.left);
        else if (inBox === null || (holdsSeed && !isOwnSeed)) input.setDoc(change.doc);
        else input.prependDoc(change.doc);
      }),
    [inputRef, untouchedSeed, isOwnSeed],
  );
}

export function useHoldsPromptOnItsWay(inputRef: DraftInput, box: DraftBox = 'shown'): boolean {
  return useSyncExternalStore(subscribeComposerDraft, () =>
    promptIsOnItsWay(inputRef.current?.getContent().instruction ?? '', box),
  );
}
