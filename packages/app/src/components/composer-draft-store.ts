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
  | { readonly kind: 'sent'; readonly words: string }
  | { readonly kind: 'given-back'; readonly doc: JSONContent; readonly above: JSONContent | null }
  | { readonly kind: 'taken-out'; readonly before: JSONContent; readonly left: JSONContent | null };
type SentBox = 'cleared' | 'holds-newer-draft' | 'newer-send-pending';
type DraftListener = (change?: DraftChange) => void;
const listeners = new Set<DraftListener>();

interface SentPrompt {
  readonly owner: string | undefined;
  readonly words: string;
}

interface UnsentPrompt {
  readonly prompt: SentPrompt;
  readonly from: DraftPlace | null;
  readonly doc: JSONContent;
  readonly agent: string | null;
  readonly onGivenBack: () => void;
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
    unchangedElsewhere = standsElsewhere,
  }: {
    words?: string;
    writtenOn?: DraftBox;
    agent?: string | null;
    standsElsewhere?: (left: JSONContent | null) => boolean;
    unchangedElsewhere?: (left: JSONContent | null) => boolean;
  } = {},
): {
  readonly unedited: () => boolean;
  readonly delivered: (clearBox?: () => SentBox) => void;
  readonly failed: () => void;
  readonly release: () => void;
  readonly parking: (onParked: () => void) => {
    readonly parked: () => void;
    readonly resume: () => boolean;
  };
} {
  const from = draftPlace(writtenOn);
  const { doc: before } = getComposerDraft();
  const doc = composerDocHasContent(sent) ? sent : null;
  const prompt: SentPrompt = { owner: from?.owner, words };
  let givenBack = false;
  const mark = () => {
    if (words === '') return;
    onTheirWay.add(prompt);
    notify();
  };
  const release = () => releasePrompt(prompt);
  const clearWords = () => {
    const { place, state } = ensureLoaded();
    if (place?.owner !== from?.owner) {
      emptyStored(from, doc);
      return;
    }
    if (sameDoc(state.doc, doc)) clearComposerDraft();
    notify({ kind: 'sent', words });
  };
  mark();
  return {
    unedited: () => getComposerDraft().doc === before,
    delivered(clearBox) {
      owedBack = owedBack.filter((unsent) => unsent.prompt !== prompt);
      const box = clearBox?.() ?? 'cleared';
      if (box === 'cleared') clearWords();
      if (doc !== null && givenBack && box !== 'newer-send-pending') takeOut(from, doc);
      release();
    },
    failed() {
      const onGivenBack = () => {
        givenBack = true;
      };
      if (doc !== null && onTheirWay.has(prompt) && !standsElsewhere(draftAt(from).doc))
        owedBack = [...owedBack, { prompt, from, doc, agent, onGivenBack }];
      release();
    },
    release,
    parking: (onParked) => ({
      parked() {
        if (words !== '') waitingForAgent.add(prompt);
        release();
        onParked();
      },
      resume() {
        waitingForAgent.delete(prompt);
        const left = draftAt(from).doc;
        const unchanged = unchangedElsewhere(left) || readComposerDoc(left).instruction === words;
        if (!unchanged || isOnItsWay(from, words)) return false;
        mark();
        return true;
      },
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
    for (const unsent of due.toReversed()) giveBack(unsent);
  }
  notify();
}

function placeIn(left: JSONContent | null, { content: unsent = [] }: JSONContent): number {
  const standing = left?.content ?? [];
  return standing.findIndex((_, at) =>
    sameDoc({ content: standing.slice(at, at + unsent.length) }, { content: unsent }),
  );
}

function giveBack({ from, doc, agent, onGivenBack }: UnsentPrompt): void {
  const left = draftAt(from);
  if (placeIn(left.doc, doc) !== -1) return;
  const draft = {
    doc: { ...doc, content: [...(doc.content ?? []), ...(left.doc?.content ?? [])] },
    agent: left.agent ?? agent,
  };
  rewriteDraft(from, left.doc, draft, { kind: 'given-back', doc, above: left.doc });
  onGivenBack();
}

function takeOut(from: DraftPlace | null, doc: JSONContent): void {
  const { doc: before, agent } = draftAt(from);
  const at = placeIn(before, doc);
  if (before === null || at === -1) return;
  const content = (before.content ?? []).toSpliced(at, doc.content?.length ?? 0);
  const left = composerDocHasContent({ ...before, content }) ? { ...before, content } : null;
  const draft = { doc: left, agent: left === null ? null : agent };
  rewriteDraft(from, before, draft, { kind: 'taken-out', before, left });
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

function includesPrompt(
  prompts: ReadonlySet<SentPrompt>,
  place: DraftPlace | null,
  words: string,
): boolean {
  return [...prompts].some((prompt) => prompt.owner === place?.owner && prompt.words === words);
}

function isOnItsWay(place: DraftPlace | null, words: string): boolean {
  return includesPrompt(onTheirWay, place, words);
}

export function promptWaitsForAgent(words: string): boolean {
  return includesPrompt(waitingForAgent, draftPlace(), words);
}

export function promptIsOnItsWay(words: string): boolean {
  return onTheirWay.size > 0 && isOnItsWay(draftPlace(), words);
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

export function useDraftSettlement(inputRef: DraftInput): void {
  useEffect(
    () =>
      subscribeComposerDraft((change) => {
        const input = inputRef.current;
        if (change === undefined || input === null) return;
        if (change.kind === 'sent') {
          if (input.getContent().instruction === change.words) input.clear();
          return;
        }
        const inBox = input.getDoc();
        const before = change.kind === 'taken-out' ? change.before : change.above;
        if (!sameDoc(composerDocHasContent(inBox) ? inBox : null, before)) return;
        if (change.kind === 'taken-out') {
          if (change.left === null) input.clear();
          else input.setDoc(change.left);
        } else if (before === null) input.setDoc(change.doc);
        else input.prependDoc(change.doc);
      }),
    [inputRef],
  );
}

export function useHoldsPromptOnItsWay(inputRef: DraftInput): boolean {
  return useSyncExternalStore(subscribeComposerDraft, () =>
    promptIsOnItsWay(inputRef.current?.getContent().instruction ?? ''),
  );
}
