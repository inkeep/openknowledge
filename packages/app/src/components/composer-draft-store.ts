import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { storageName } from '@inkeep/openknowledge-core/names';
import type { JSONContent } from '@tiptap/core';
import { type RefObject, useEffect, useSyncExternalStore } from 'react';
import { z } from 'zod';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';
import { composerDocHasContent, readComposerDoc } from '@/editor/composer-mention/composer-doc';
import type { SelectionSnapshot } from '@/editor/selection-context';
import { copyOf, selectionOf, withoutSelections } from '@/lib/acp/attachment-selection';
import { stagedCopyPath } from '@/lib/acp/restage-attachments';
import {
  type DraftFile,
  draftFilesOf,
  pruneComposerFiles,
  removeDraftFiles,
  saveDraftFiles,
  storedDraftFiles,
  writeWordsBeforeFiles,
} from '@/lib/acp/thread-draft-files';
import {
  type BrowserStorageScope,
  localItem,
  type StoredItem,
  sessionItem,
} from '@/lib/browser-storage/web-storage';
import { brainStorageScope, pageAccountForStorage, subscribePageBrain } from '@/lib/storage-scope';

const DRAFT_BASE = 'ask-ai-draft-v2';
const SIGNED_OUT_DRAFT_NAME = 'ok-ask-ai-draft-v2';

interface DraftContext {
  readonly selection: SelectionSnapshot | null;
  readonly touchedFiles: readonly string[];
  readonly dismissedFiles: readonly string[];
}

const NO_CONTEXT: DraftContext = { selection: null, touchedFiles: [], dismissedFiles: [] };

const selectionSchema = z.object({
  surface: z.enum(['wysiwyg', 'source', 'frontmatter']),
  documentPath: z.string().min(1),
  markdown: z.string().min(1),
  charLen: z.number(),
  lineCount: z.number(),
});

const contextSchema = z.object({
  files: z.object({ id: z.string(), count: z.int().positive() }).optional().catch(undefined),
  id: z.string().optional().catch(undefined),
  selection: selectionSchema.nullable().catch(null),
  touchedFiles: z.array(z.string()).catch([]),
  dismissedFiles: z.array(z.string()).catch([]),
});

interface StoredDraft extends DraftContext {
  readonly files?: { readonly id: string; readonly count: number };
  readonly id?: string;
  readonly doc: JSONContent | null;
  readonly agent: string | null;
}

interface ComposerDraftState extends StoredDraft {
  readonly attachments: readonly AttachmentPart[];
  readonly dismissed: boolean;
  readonly seenPassage: string | null;
}

const EMPTY: ComposerDraftState = {
  ...NO_CONTEXT,
  doc: null,
  agent: null,
  attachments: [],
  dismissed: false,
  seenPassage: null,
};

interface DraftPlace {
  readonly scope: BrowserStorageScope;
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
    : { owner, own, shared, scope: at.scope };
}

interface LoadedDraft {
  readonly place: DraftPlace | null;
  readonly state: ComposerDraftState;
}

// precedent #project-scope-as-one-unit app-wide: mirrors the stored Ask AI draft of whichever brain is shown, re-read when the brain changes.
let loaded: LoadedDraft | null = null;
type MatchesPrompt = (content: ReturnType<typeof readComposerDoc>) => boolean;
type DraftChange =
  | { readonly kind: 'sent'; readonly isAllOf: MatchesPrompt }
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
  returnedPassage?: SelectionSnapshot | null;
}

interface OtherPlace {
  readonly read: () => { readonly doc: JSONContent | null; readonly isOpen: boolean } | null;
  readonly write: (doc: JSONContent) => boolean;
}

interface UnsentPrompt {
  readonly prompt: SentPrompt;
  readonly context: DraftContext & Pick<StoredDraft, 'id'>;
  readonly from: DraftPlace | null;
  readonly doc: JSONContent;
  readonly agent: string | null;
  readonly elsewhere: OtherPlace | undefined;
}

// precedent #project-scope-as-one-unit app-wide: the prompts this window is sending, each under the draft place it was written in, so a box of that place knows its words were sent.
const onTheirWay = new Set<SentPrompt>();

// precedent #project-scope-as-one-unit app-wide: how often somebody put a file into or out of the question of each draft place in this window, so a question on its way knows whether it was changed since.
const fileChanges = new Map<string | undefined, number>();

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
    const { agent, attrs, ...doc }: JSONContent & { agent?: unknown } = parsed;
    const context = contextSchema.safeParse(attrs).data ?? NO_CONTEXT;
    return {
      ...context,
      doc: composerDocHasContent(doc) ? doc : null,
      agent: typeof agent === 'string' ? agent : null,
    };
  } catch (err) {
    console.warn('failed to parse stored draft — clearing', err);
    return null;
  }
}

// precedent #project-scope-as-one-unit app-wide: reconnect this window's selections to the same saved slots when it returns to a brain.
const savedSelections = new Map<
  string,
  { id: string; slots: Map<number, WeakRef<AttachmentPart>> }
>();

function rememberSelections(owner: string, id: string, files: readonly DraftFile[]): void {
  const previous = savedSelections.get(owner);
  const slots = new Map<number, WeakRef<AttachmentPart>>();
  for (const { index, part } of files) {
    const original = previous?.id === id ? previous.slots.get(index)?.deref() : undefined;
    if (original) copyOf(original, part);
    slots.set(index, new WeakRef(selectionOf(part)));
  }
  savedSelections.set(owner, { id, slots });
}

function load(place: DraftPlace | null): ComposerDraftState {
  if (place === null) return EMPTY;
  const own = place.own.read() !== null;
  const shared = storedDraft(place.shared);
  const state = { ...EMPTY, ...(own ? storedDraft(place.own) : shared) };
  if (!own) place.own.write(draftRecord(state));
  const { scope } = place;
  if (scope.per === 'app') return state;
  pruneComposerFiles(scope, [state.files?.id, shared?.files?.id]);
  if (!state.files) return state;
  const saved = storedDraftFiles({ scope, composerId: state.files.id });
  if (saved) rememberSelections(place.owner, state.files.id, saved.files);
  const attachments =
    saved?.files.map(({ part }) => part).filter((part) => part.kind !== 'path') ?? [];
  return { ...state, attachments };
}

function ensureLoaded(): LoadedDraft {
  const place = draftPlace();
  if (loaded === null || loaded.place?.owner !== place?.owner)
    loaded = { place, state: load(place) };
  return loaded;
}

function samePassage(a: SelectionSnapshot | null, b: SelectionSnapshot | null): boolean {
  return a?.documentPath === b?.documentPath && a?.markdown === b?.markdown;
}

function sameDoc(a: JSONContent | null, b: JSONContent | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function draftRecord({ doc, agent, ...draft }: StoredDraft): string {
  const { id, files, ...context } = contextSchema.parse(draft);
  const { selection, touchedFiles, dismissedFiles } = context;
  const hasContext = selection !== null || touchedFiles.length > 0 || dismissedFiles.length > 0;
  const attrs = hasContext ? { id, files, ...context } : (id || files) && { id, files };
  const content = doc ?? (files ? { type: 'doc', content: [] } : null);
  return JSON.stringify(content && { ...content, agent: agent ?? undefined, attrs });
}

function holds(item: StoredItem, { id, doc, files }: StoredDraft): boolean {
  const stored = storedDraft(item) ?? EMPTY;
  const isAnotherQuestion = id !== undefined && stored.id !== undefined && id !== stored.id;
  const hasOtherFiles = stored.files !== undefined && files?.id !== stored.files.id;
  return !isAnotherQuestion && !hasOtherFiles && sameDoc(stored.doc, doc);
}

function writeDraft(draft: StoredDraft, write: (value: string) => boolean): void {
  if (write(draftRecord(draft))) return;
  const words = { ...draft, ...NO_CONTEXT, id: undefined };
  if (draft.files && write(draftRecord(words))) return;
  write(draftRecord({ ...words, files: undefined }));
}

function saveDraft(
  place: DraftPlace | null,
  before: StoredDraft,
  draft: StoredDraft,
  isTyped = false,
): void {
  if (place === null) return;
  writeDraft(draft, place.own.write);
  const isShared = isTyped || holds(place.shared, before);
  const left = before.files?.id === draft.files?.id ? undefined : before.files?.id;
  const isHeldElsewhere = !isShared && left === storedDraft(place.shared)?.files?.id;
  if (!isTyped && left && !isHeldElsewhere && place.scope.per !== 'app')
    removeDraftFiles({ scope: place.scope, composerId: left });
  if (!isShared) return;
  if (draft.doc === null && !draft.files) place.shared.remove();
  else if (draft.doc !== before.doc)
    writeDraft(draft, (value) => writeWordsBeforeFiles(place.shared, value));
  else writeDraft(draft, place.shared.write);
}

function notify(change?: DraftChange): void {
  for (const listener of listeners) listener(change);
}

export function getComposerDraft(): ComposerDraftState {
  return ensureLoaded().state;
}

function updateDraft(change: Partial<ComposerDraftState>, { place, state } = ensureLoaded()): void {
  const marked = change.selection ?? null;
  const isAnotherQuestion =
    state.doc === null || (marked !== null && !samePassage(marked, state.selection));
  const id = isAnotherQuestion ? crypto.randomUUID() : state.id;
  const draft = { ...state, id, ...change };
  if (change.attachments) {
    const { length } = change.attachments;
    const attached = Math.max(0, length - state.attachments.length);
    const missing = (state.files?.count ?? 0) - state.attachments.length;
    const count = draft.doc || length > 0 ? length + Math.max(0, missing - attached) : 0;
    const separator = window.okDesktop?.platform === 'win32' ? '\\' : '/';
    draft.attachments = change.attachments.map((part) =>
      (part.kind === 'image' || part.kind === 'blob') && stagedCopyPath(part, separator)
        ? copyOf(part, { ...part, path: undefined })
        : part,
    );
    draft.files = count > 0 ? { id: crypto.randomUUID(), count } : undefined;
  } else if (change.doc !== undefined && (!state.doc || !draft.doc) && !state.attachments.length) {
    draft.files = undefined;
  }
  const before = isAnotherQuestion ? { ...state, id: undefined } : state;
  if (state.doc !== null || draft.doc !== null || state.files || draft.files)
    saveDraft(place, before, draft, change.doc != null);
  if (place && place.scope.per !== 'app' && draft.files && state.files !== draft.files) {
    const { scope } = place;
    const files = draftFilesOf(draft.attachments.filter((part) => part.kind !== 'path'));
    rememberSelections(place.owner, draft.files.id, files);
    saveDraftFiles({ scope, composerId: draft.files.id }, files);
  }
  if (place?.owner !== loaded?.place?.owner) return;
  loaded = { place, state: draft };
  notify();
}

export function setComposerDraftDoc(doc: JSONContent | null): void {
  updateDraft(composerDocHasContent(doc) ? { doc } : { doc: null, agent: null });
}

export function setComposerDraftAgent(agent: string | null): void {
  updateDraft({ agent });
}

export function setComposerContext(
  change: Partial<DraftContext & Pick<ComposerDraftState, 'attachments'>>,
): void {
  updateDraft(change);
}

function fileChangesIn(place: DraftPlace | null): number {
  return fileChanges.get(place?.owner) ?? 0;
}

export function noteFilesChanged(): () => void {
  const place = draftPlace();
  const count = (by: number) => fileChanges.set(place?.owner, fileChangesIn(place) + by);
  count(1);
  return () => count(-1);
}

export async function putIntoQuestion(
  attach: () => Promise<void>,
  attached: () => readonly AttachmentPart[],
): Promise<void> {
  const before = attached();
  const takeBack = noteFilesChanged();
  await attach();
  if (attached().every((part) => before.includes(part))) takeBack();
}

export function takeDraftFiles(held: readonly AttachmentPart[] = []): readonly AttachmentPart[] {
  const { place, state } = ensureLoaded();
  const attachments = state.attachments.filter(
    (part) => part.kind !== 'path' || held.includes(part),
  );
  if (attachments.length === state.attachments.length) return state.attachments;
  loaded = { place, state: { ...state, attachments } };
  notify();
  return attachments;
}

export function dropContextWithoutWords(): void {
  if (getComposerDraft().doc === null) updateDraft(NO_CONTEXT);
}

export function setComposerDismissed(dismissed: boolean): void {
  const { place, state } = ensureLoaded();
  if (state.dismissed === dismissed) return;
  loaded = { place, state: { ...state, dismissed } };
  notify();
}

export function noteSeenPassage(seenPassage: string | null): void {
  const { place, state } = ensureLoaded();
  if (state.seenPassage === seenPassage) return;
  loaded = { place, state: { ...state, seenPassage } };
  notify();
}

export function clearComposerDraft(): void {
  updateDraft({ ...NO_CONTEXT, doc: null, agent: null, files: undefined, attachments: [] });
}

export function clearComposerWords(): void {
  updateDraft({ ...NO_CONTEXT, doc: null, agent: null });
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
  readonly keepsFile: (part: AttachmentPart) => boolean;
  readonly delivered: (
    clearBox?: (isAllOf: MatchesPrompt) => SentBox,
    submitted?: readonly AttachmentPart[],
  ) => void;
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
  const { id, selection, touchedFiles, dismissedFiles } = draftAt(from);
  const context = { id, selection, touchedFiles, dismissedFiles };
  const changesBefore = fileChangesIn(from);
  const doc = composerDocHasContent(sent) ? sent : null;
  const prompt: SentPrompt = { owner: from?.owner, words };
  const mark = () => {
    onTheirWay.add(prompt);
    notify();
  };
  const release = () => releasePrompt(prompt);
  const sentContent = JSON.stringify(readComposerDoc(doc));
  const isAllOf: MatchesPrompt = (content) =>
    doc === null ? content.instruction === words : JSON.stringify(content) === sentContent;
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
    return standsElsewhere(left) || isAllOf(readComposerDoc(left));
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
    keepsFile: (part) =>
      draftAt(from).attachments.some(
        (kept) => kept.kind !== 'path' && selectionOf(kept) === selectionOf(part),
      ),
    delivered(clearBox, submitted = []) {
      owedBack = owedBack.filter((unsent) => unsent.prompt !== prompt);
      if (doc !== null && prompt.unsent !== undefined) takeOut(prompt, from, doc, elsewhere);
      const left = draftAt(from);
      const sameWords = sameDoc(left.doc, doc) || isAllOf(readComposerDoc(left.doc));
      const box = clearBox?.(isAllOf) ?? 'cleared';
      if (box !== 'newer-send-pending') {
        const kept = withoutSelections(left.attachments, submitted);
        const removed = kept.length !== left.attachments.length;
        const at = { place: from, state: left };
        const isAsSent = box === 'cleared' && fileChangesIn(from) === changesBefore;
        if (sameWords && isAsSent)
          updateDraft(
            {
              ...NO_CONTEXT,
              doc: null,
              agent: null,
              selection: samePassage(left.selection, selection) ? null : left.selection,
              ...(removed && { attachments: kept }),
            },
            at,
          );
        else if (removed) updateDraft({ attachments: kept }, at);
        if (isAsSent && draftPlace()?.owner === from?.owner) notify({ kind: 'sent', isAllOf });
      }
      release();
    },
    failed() {
      if (!onTheirWay.has(prompt)) return;
      prompt.unsent ??= 'stayed';
      if (doc !== null && !standsElsewhere(draftAt(from).doc))
        owedBack = [...owedBack, { prompt, context, from, doc, agent, elsewhere }];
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

function giveBack({ prompt, context, from, doc, agent, elsewhere }: UnsentPrompt): boolean {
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
  const passageBeside = left.doc === null ? null : left.selection;
  if (passageBeside === null) prompt.returnedPassage = context.selection;
  const pages = context.touchedFiles.filter((path) => !context.dismissedFiles.includes(path));
  const draft = {
    ...(left.doc === null
      ? context
      : {
          selection: passageBeside ?? context.selection,
          touchedFiles: [...new Set([...pages, ...left.touchedFiles])],
        }),
    doc: above(doc, left.doc),
    agent: left.agent ?? agent,
  };
  rewriteDraft(from, left, draft, { kind: 'given-back', doc, above: left.doc });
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
  const before = draftAt(from);
  const left = withoutPrompt(prompt, before.doc, doc);
  if (left === null) return;
  const isReturned = samePassage(before.selection, prompt.returnedPassage ?? null);
  const selection = isReturned ? null : before.selection;
  rewriteDraft(
    from,
    before,
    { doc: left, selection },
    { kind: 'rewritten', before: before.doc, left },
  );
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
    const before = draftAt(place);
    const left = { ...edit, content: [...(before.doc?.content ?? []), ...(edit.content ?? [])] };
    const draft = { doc: left, agent: agent ?? before.agent };
    rewriteDraft(place, before, draft, { kind: 'rewritten', before: before.doc, left });
  };
}

function rewriteDraft(
  from: DraftPlace | null,
  before: StoredDraft,
  draft: Partial<StoredDraft>,
  change: DraftChange,
): void {
  saveDraft(from, before, { ...before, ...draft });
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
  savedSelections.clear();
  fileChanges.clear();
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
          if (change.isAllOf(input.getContent())) input.clear();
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
