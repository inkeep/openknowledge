import {
  type AttachmentPart,
  isValidAttachmentPart,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { z } from 'zod';
import {
  baseWithTail,
  localItemsWithBase,
  localItemsWithBaseInEveryScope,
  type TailedItem,
} from '@/lib/browser-storage/scoped-names';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { isPassageAttachment, type PassageAttachment } from './passage-attachment';
import type { ThreadDraftPlace } from './thread-draft-storage';

const DRAFT_FILES_BASE = 'agent-chat-draft-files-v1';
const DRAFT_FILES_MAX_CHARACTERS = 1_500_000;

const storedFilesSchema = z.object({
  changedAt: z.number(),
  leftInUnsentChat: z.literal(true).optional(),
  files: z
    .array(
      z.object({
        index: z.int().nonnegative(),
        part: z.custom<AttachmentPart>(isValidAttachmentPart),
      }),
    )
    .readonly(),
});
type StoredFiles = z.infer<typeof storedFilesSchema>;
export type DraftFile = StoredFiles['files'][number];

export function draftFilesOf(attachments: readonly AttachmentPart[]): DraftFile[] {
  return attachments.flatMap((part, index) => (isPassageAttachment(part) ? [] : [{ index, part }]));
}

export function withDraftFiles(
  passages: readonly PassageAttachment[],
  files: readonly DraftFile[],
): AttachmentPart[] {
  const parts: AttachmentPart[] = [...passages];
  for (const { index, part } of files) parts.splice(index, 0, part);
  return parts;
}

function itemAt({ scope, threadId }: ThreadDraftPlace): StoredItem | undefined {
  return localItem(baseWithTail(DRAFT_FILES_BASE, [threadId]), scope);
}

function parse(raw: string | null): StoredFiles | null {
  if (raw === null) return null;
  try {
    return storedFilesSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function newestFirst(items: readonly TailedItem[]) {
  return items
    .flatMap(({ item, tail: [threadId] }) => {
      const raw = item.read();
      const stored = parse(raw);
      return raw === null || stored === null || threadId === undefined
        ? []
        : [{ item, threadId, raw, stored }];
    })
    .sort((left, right) => right.stored.changedAt - left.stored.changedAt);
}

function giveUpFiles(item: StoredItem, stored: StoredFiles): void {
  item.write(JSON.stringify({ ...stored, files: [] }));
}

export function writeWordsBeforeFiles(words: StoredItem, value: string): boolean {
  if (words.write(value)) return true;
  const given: { item: StoredItem; raw: string }[] = [];
  for (const { item, raw, stored } of newestFirst(
    localItemsWithBaseInEveryScope(DRAFT_FILES_BASE),
  ).reverse()) {
    if (stored.files.length === 0) continue;
    giveUpFiles(item, stored);
    given.push({ item, raw });
    if (words.write(value)) return true;
  }
  for (const { item, raw } of given) item.write(raw);
  return false;
}

function limitDraftFiles(): void {
  let used = 0;
  for (const { item, raw, stored } of newestFirst(
    localItemsWithBaseInEveryScope(DRAFT_FILES_BASE),
  )) {
    used += raw.length;
    if (used > DRAFT_FILES_MAX_CHARACTERS) giveUpFiles(item, stored);
  }
}

export function draftFilesText(place: ThreadDraftPlace): string | null {
  return itemAt(place)?.read() ?? null;
}

export function storedDraftFiles(place: ThreadDraftPlace): StoredFiles | null {
  return parse(draftFilesText(place));
}

export function saveDraftFiles(
  place: ThreadDraftPlace,
  files: readonly DraftFile[],
  options: { readonly leftInUnsentChat?: true } = {},
): boolean {
  const changedAt = Date.now();
  const write = (kept: readonly DraftFile[]) => {
    const value = JSON.stringify({ changedAt, ...options, files: kept } satisfies StoredFiles);
    return value.length <= DRAFT_FILES_MAX_CHARACTERS && itemAt(place)?.write(value) === true;
  };
  let fitting = files;
  if (files.length > 0 && !write(files)) {
    fitting = [];
    for (const file of files) if (write([...fitting, file])) fitting = [...fitting, file];
  }
  if (fitting.length === 0) removeDraftFiles(place);
  else limitDraftFiles();
  return (storedDraftFiles(place)?.files.length ?? 0) === files.length;
}

export function markDraftFiles(place: ThreadDraftPlace, leftInUnsentChat?: true): void {
  const stored = storedDraftFiles(place);
  if (stored !== null && stored.leftInUnsentChat !== leftInUnsentChat)
    itemAt(place)?.write(JSON.stringify({ ...stored, leftInUnsentChat }));
}

export function newestDraftFilesLeftInUnsentChat(
  scope: ScopedStorageScope,
  changedAfter: number,
  adoptable: (threadId: string) => boolean,
) {
  return newestFirst(localItemsWithBase(DRAFT_FILES_BASE, scope)).find(
    ({ stored, threadId }) =>
      stored.leftInUnsentChat === true &&
      stored.files.length > 0 &&
      stored.changedAt > changedAfter &&
      adoptable(threadId),
  );
}

export function removeDraftFiles(place: ThreadDraftPlace): void {
  itemAt(place)?.remove();
}

export function pruneFilesWithoutWords(
  scope: ScopedStorageScope,
  withWords: ReadonlySet<string>,
  changedAfter: number,
): void {
  for (const { item, stored, threadId } of newestFirst(localItemsWithBase(DRAFT_FILES_BASE, scope)))
    if (!withWords.has(threadId) && stored.changedAt <= changedAfter) item.remove();
}
