import {
  type AttachmentPart,
  isValidAttachmentPart,
  isValidPassageNoteMentions,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { t } from '@lingui/core/macro';
import type { JSONContent } from '@tiptap/core';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { composerDocHasContent, readComposerDoc } from '@/editor/composer-mention/composer-doc';
import { type ShownBrain, useShownBrain } from '@/lib/brain-scope';
import { baseWithTail, localItemsWithBase } from '@/lib/browser-storage/scoped-names';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { placeStorageScope } from '@/lib/storage-scope';
import { toast, toastId } from '@/lib/toast';
import { isPassageAttachment, type PassageAttachment } from './passage-attachment';
import { removedOpenFile, saveRemovedOpenFile } from './removed-open-files';
import type { AgentThreadClient } from './thread-client';
import {
  type DraftFile,
  draftFilesOf,
  draftFilesText,
  newestDraftFilesLeftInUnsentChat,
  pruneFilesWithoutWords,
  removeDraftFiles,
  saveDraftFiles,
  storedDraftFiles,
  writeWordsBeforeFiles,
} from './thread-draft-files';
import { threadHasUserMessage } from './thread-event-model';
import { saveUnsentQuestion } from './unsent-questions';

const THREAD_DRAFTS_BASE = 'agent-chat-drafts-v1';
export const SAVE_DELAY_MS = 400;
export const KEPT_THREAD_DRAFTS = 50;
export const THREAD_DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const questionOfAnyLengthSchema = z.looseObject({
  note: z.string().optional(),
  noteMentions: z.array(z.custom((mention) => isValidPassageNoteMentions([mention]))).optional(),
});

function isPassageWithItsQuestion(value: unknown): value is PassageAttachment {
  const { data } = questionOfAnyLengthSchema.safeParse(value);
  const passage: unknown = { ...data, note: undefined, noteMentions: undefined };
  return isValidAttachmentPart(passage) && isPassageAttachment(passage);
}

const storedThreadDraftSchema = z.object({
  savedAt: z.number(),
  leftInUnsentChat: z.literal(true).optional(),
  doc: z.looseObject({ type: z.literal('doc') }),
  passages: z.array(z.custom<PassageAttachment>(isPassageWithItsQuestion)).optional(),
});
type StoredThreadDraft = z.infer<typeof storedThreadDraftSchema>;

export interface StoredThreadDraftContent {
  readonly doc: JSONContent;
  readonly passages: readonly PassageAttachment[];
}

const EMPTY_DOC: JSONContent = { type: 'doc', content: [] };

function contentOf(draft: StoredThreadDraft): StoredThreadDraftContent {
  return { doc: draft.doc, passages: draft.passages ?? [] };
}

export interface ThreadDraftPlace {
  readonly scope: ScopedStorageScope;
  readonly threadId: string;
}

export function threadDraftPlace(
  threadId: string,
  shown: ShownBrain | null,
): ThreadDraftPlace | null {
  const scope = placeStorageScope(shown);
  return scope === undefined ? null : { scope, threadId };
}

function itemAt(place: ThreadDraftPlace): StoredItem | undefined {
  return localItem(baseWithTail(THREAD_DRAFTS_BASE, [place.threadId]), place.scope);
}

function parseStoredDraftRaw(raw: string): StoredThreadDraft | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const parsed = storedThreadDraftSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function readStored(item: StoredItem): StoredThreadDraft | null {
  const raw = item.read();
  return raw === null ? null : parseStoredDraftRaw(raw);
}

function isFresh(draft: StoredThreadDraft, now: number): boolean {
  return now - draft.savedAt < THREAD_DRAFT_MAX_AGE_MS;
}

function pruneThreadDrafts(scope: ScopedStorageScope, now: number): void {
  const kept: { item: StoredItem; threadId: string; savedAt: number; raw: string }[] = [];
  for (const { item, tail } of localItemsWithBase(THREAD_DRAFTS_BASE, scope)) {
    const raw = item.read();
    if (raw === null) continue;
    const draft = parseStoredDraftRaw(raw);
    if (draft === null || !isFresh(draft, now)) {
      if (item.read() === raw) item.remove();
    } else {
      kept.push({ item, threadId: tail[0] ?? '', savedAt: draft.savedAt, raw });
    }
  }
  kept.sort((left, right) => right.savedAt - left.savedAt);
  for (const { item, threadId, raw } of kept.splice(KEPT_THREAD_DRAFTS - 1)) {
    if (item.read() !== raw) continue;
    item.remove();
    removeDraftFiles({ scope, threadId });
  }
  const withWords = new Set(kept.map(({ threadId }) => threadId));
  pruneFilesWithoutWords(scope, withWords, now - THREAD_DRAFT_MAX_AGE_MS);
}

function encodeStoredThreadDraft(
  doc: JSONContent,
  options: {
    readonly leftInUnsentChat?: true;
    readonly passages?: readonly PassageAttachment[];
    readonly now: number;
  },
): string {
  const passages = options.passages ?? [];
  const record: StoredThreadDraft = storedThreadDraftSchema.parse({
    savedAt: options.now,
    ...(options.leftInUnsentChat === undefined ? {} : { leftInUnsentChat: true }),
    doc,
    ...(passages.length === 0 ? {} : { passages }),
  });
  return JSON.stringify(record);
}

export function saveStoredThreadDraft(
  place: ThreadDraftPlace,
  doc: JSONContent,
  options: {
    readonly leftInUnsentChat?: true;
    readonly passages?: readonly PassageAttachment[];
    readonly now?: number;
  } = {},
): boolean {
  const item = itemAt(place);
  if (item === undefined) return false;
  const passages = options.passages ?? [];
  if (!composerDocHasContent(doc) && passages.length === 0) {
    item.remove();
    return true;
  }
  const now = options.now ?? Date.now();
  const encoded = encodeStoredThreadDraft(doc, { ...options, now });
  if (item.read() === null) pruneThreadDrafts(place.scope, now);
  if (writeWordsBeforeFiles(item, encoded)) return true;
  console.warn('[thread-draft-storage] the browser refused to save a chat draft', {
    threadId: place.threadId,
  });
  return false;
}

export function keepHandedOverThreadDraft(
  place: ThreadDraftPlace,
  content: {
    readonly doc?: JSONContent;
    readonly attachments: readonly AttachmentPart[];
    readonly removedOpenFilePath?: string | null;
    readonly movedFromThreadId?: string;
  },
): 'whole' | 'words' | false {
  saveRemovedOpenFile(place, content.removedOpenFilePath ?? null);
  const kept = saveStoredThreadDraft(place, content.doc ?? EMPTY_DOC, {
    leftInUnsentChat: true,
    passages: content.attachments.filter(isPassageAttachment),
  });
  if (!kept) return false;
  const { movedFromThreadId } = content;
  if (movedFromThreadId !== undefined)
    removeDraftFiles({ scope: place.scope, threadId: movedFromThreadId });
  const files = draftFilesOf(content.attachments);
  return saveDraftFiles(place, files, { leftInUnsentChat: true }) ? 'whole' : 'words';
}

export function releaseHandedOverThreadDraft(place: ThreadDraftPlace | null): void {
  const item = place === null ? undefined : itemAt(place);
  if (place === null || item === undefined) return;
  const draft = readStored(item);
  if (draft?.leftInUnsentChat !== true) return;
  saveStoredThreadDraft(place, draft.doc, { now: draft.savedAt, passages: draft.passages });
}

export function loadStoredThreadDraft(
  place: ThreadDraftPlace | null,
  now = Date.now(),
): StoredThreadDraftContent | null {
  const item = place === null ? undefined : itemAt(place);
  if (place === null || item === undefined) return null;
  const draft = readStored(item);
  if (draft === null) return null;
  if (isFresh(draft, now)) return contentOf(draft);
  item.remove();
  return null;
}

export function loadStoredDraftFiles(
  place: ThreadDraftPlace | null,
  now = Date.now(),
): readonly DraftFile[] {
  const stored = place === null ? null : storedDraftFiles(place);
  if (place === null || stored === null) return [];
  if (
    now - stored.changedAt < THREAD_DRAFT_MAX_AGE_MS ||
    loadStoredThreadDraft(place, now) !== null
  )
    return stored.files;
  removeDraftFiles(place);
  return [];
}

export function adoptDraftLeftInUnsentChat(
  place: ThreadDraftPlace | null,
  client: Pick<AgentThreadClient, 'getThread'>,
):
  | (StoredThreadDraftContent & {
      readonly files?: readonly DraftFile[];
      readonly removedOpenFilePath?: string;
    })
  | null {
  if (place === null) return null;
  const { threadId } = place;
  const now = Date.now();
  let newest: { item: StoredItem; draft: StoredThreadDraft; threadId: string } | null = null;
  for (const { item, tail } of localItemsWithBase(THREAD_DRAFTS_BASE, place.scope)) {
    const draft = readStored(item);
    const leftThreadId = tail[0];
    if (draft?.leftInUnsentChat !== true || !isFresh(draft, now)) continue;
    if (
      leftThreadId === undefined ||
      leftThreadId === threadId ||
      client.getThread(leftThreadId) !== null
    )
      continue;
    if (newest === null || draft.savedAt > newest.draft.savedAt)
      newest = { item, draft, threadId: leftThreadId };
  }
  const newestFiles = newestDraftFilesLeftInUnsentChat(
    place.scope,
    now - THREAD_DRAFT_MAX_AGE_MS,
    (leftThreadId) => leftThreadId !== threadId && client.getThread(leftThreadId) === null,
  );
  const left =
    newestFiles !== undefined &&
    (newest === null || newestFiles.stored.changedAt > newest.draft.savedAt)
      ? newestFiles
      : newest;
  if (left === null) return null;
  const leftPlace = { scope: place.scope, threadId: left.threadId };
  const files = loadStoredDraftFiles(leftPlace, now);
  const words = loadStoredThreadDraft(leftPlace, now) ?? { doc: EMPTY_DOC, passages: [] };
  const adopted = { ...words, ...(files.length === 0 ? {} : { files }) };
  removeStoredThreadDraft(leftPlace);
  removeDraftFiles(leftPlace);
  saveStoredThreadDraft(place, adopted.doc, { now, passages: adopted.passages });
  saveDraftFiles(place, files);
  const removedOpenFilePath = removedOpenFile(place) ?? removedOpenFile(leftPlace);
  saveRemovedOpenFile(leftPlace, null);
  saveRemovedOpenFile(place, removedOpenFilePath);
  return removedOpenFilePath === null ? adopted : { ...adopted, removedOpenFilePath };
}

export function removeStoredThreadDraft(place: ThreadDraftPlace | null): void {
  if (place !== null) itemAt(place)?.remove();
}

export function forgetStoredThreadDraft(place: ThreadDraftPlace): void {
  removeStoredThreadDraft(place);
  removeDraftFiles(place);
  saveRemovedOpenFile(place, null);
  saveUnsentQuestion(place, false);
}

function saveComposerDraft(
  place: ThreadDraftPlace,
  { doc, passages }: StoredThreadDraftContent,
  unsent: { readonly leftInUnsentChat?: true } = {},
): boolean {
  const files = draftFilesText(place);
  if (saveStoredThreadDraft(place, doc, { ...unsent, passages }))
    return draftFilesText(place) === files;
  const item = itemAt(place);
  if (item === undefined) return false;
  const saved = readStored(item);
  if (
    passages.length > 0 &&
    composerDocHasContent(doc) &&
    JSON.stringify(readComposerDoc(doc)) !== JSON.stringify(readComposerDoc(saved?.doc ?? null))
  ) {
    const words = encodeStoredThreadDraft(doc, { ...unsent, now: Date.now() });
    if (writeWordsBeforeFiles(item, words)) return false;
  }
  if (unsent.leftInUnsentChat && saved !== null && !saved.leftInUnsentChat) {
    item.write(JSON.stringify({ ...saved, leftInUnsentChat: true }));
  }
  return false;
}

function storedWords(place: ThreadDraftPlace): string | null {
  const item = itemAt(place);
  const stored = item === undefined ? null : readStored(item);
  return stored && JSON.stringify(contentOf(stored));
}

function saveAsWritten(
  written: { current: string | null },
  place: ThreadDraftPlace,
  draft: StoredThreadDraftContent,
  unsent?: { readonly leftInUnsentChat?: true },
): boolean {
  const before = storedWords(place);
  const saved = saveComposerDraft(place, draft, unsent);
  const after = storedWords(place);
  if (saved || after !== before) written.current = after;
  return saved;
}

export function warnOnceWhenUnsaved(
  threadId: string,
  warned: { current: boolean },
  saved: boolean,
): void {
  if (saved) {
    warned.current = false;
    return;
  }
  if (warned.current) return;
  warned.current = true;
  toast.show({
    id: toastId(`unsaved-chat-draft:${threadId}`),
    title: t`Couldn't save all of this chat's draft on this device. Copy anything you need to keep.`,
    tone: 'warning',
  });
}

export function useThreadDraftAutosave(
  threadId: string,
  client: AgentThreadClient,
): (draft: StoredThreadDraftContent, change?: 'sent-part-taken-out') => void {
  const shown = useShownBrain();
  const written = useRef<string | null>(null);
  const latest = useRef<StoredThreadDraftContent | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const warned = useRef(false);
  useEffect(() => {
    const place = threadDraftPlace(threadId, shown);
    const save = (pageLeaving: boolean) => {
      const draft = latest.current;
      if (draft === null || place === null) return;
      const detached = client.getThread(threadId)?.detachedDraft === true;
      if (!pageLeaving && !detached && timer.current === null) return;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      const model = pageLeaving ? client.getThreadModel(threadId) : null;
      const unsent = detached || (pageLeaving && (model === null || !threadHasUserMessage(model)));
      const saved = saveAsWritten(written, place, draft, unsent ? { leftInUnsentChat: true } : {});
      if (!pageLeaving) warnOnceWhenUnsaved(threadId, warned, saved);
    };
    const saveAsPageLeaves = () => save(true);
    window.addEventListener('pagehide', saveAsPageLeaves);
    return () => {
      window.removeEventListener('pagehide', saveAsPageLeaves);
      save(false);
      latest.current = null;
    };
  }, [client, threadId, shown]);
  return (draft, change) => {
    const place = threadDraftPlace(threadId, shown);
    if (place === null) return;
    latest.current = draft;
    const save = () => warnOnceWhenUnsaved(threadId, warned, saveAsWritten(written, place, draft));
    if (change === 'sent-part-taken-out' && timer.current === null) {
      if (storedWords(place) === written.current) save();
      return;
    }
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      save();
    }, SAVE_DELAY_MS);
  };
}
