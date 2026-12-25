import { storageName } from '@inkeep/openknowledge-core/names';
import type { JSONContent } from '@tiptap/core';
import { type RefObject, useEffect } from 'react';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';
import { composerDocHasContent } from '@/editor/composer-mention/composer-doc';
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

function draftScope(): { base: string; scope: BrowserStorageScope } | undefined {
  const page = pageAccountForStorage();
  if (page === undefined) return undefined;
  const brain = brainStorageScope();
  if (brain !== undefined) return { base: DRAFT_BASE, scope: brain };
  if (page.signedIn) return { base: DRAFT_BASE, scope: { per: 'account', account: page.account } };
  return {
    base: SIGNED_OUT_DRAFT_NAME,
    scope: { per: 'app', because: 'a draft typed while signed out belongs to no account' },
  };
}

function draftPlace(): DraftPlace | null {
  const at = draftScope();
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
type DraftListener = (sent?: JSONContent) => void;
const listeners = new Set<DraftListener>();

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

function notify(sent?: JSONContent): void {
  for (const listener of listeners) listener(sent);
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

export function sentComposerDraft(sent: JSONContent | null): {
  readonly clear: () => void;
  readonly unedited: () => boolean;
} {
  const from = draftPlace();
  const before = getComposerDraft().doc;
  const words = composerDocHasContent(sent) ? sent : null;
  return {
    unedited: () => getComposerDraft().doc === before,
    clear() {
      if (sent === null) return;
      const { place, state } = ensureLoaded();
      if (place?.owner !== from?.owner) {
        emptyStored(from, words);
        return;
      }
      if (!sameDoc(state.doc, words)) return;
      clearComposerDraft();
      notify(sent);
    },
  };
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
}

export function useClearSentDraft(
  inputRef: RefObject<Pick<ComposerMentionInputHandle, 'getDoc' | 'clear'> | null>,
): void {
  useEffect(
    () =>
      subscribeComposerDraft((sent) => {
        const input = inputRef.current;
        if (sent !== undefined && JSON.stringify(input?.getDoc()) === JSON.stringify(sent))
          input?.clear();
      }),
    [inputRef],
  );
}
