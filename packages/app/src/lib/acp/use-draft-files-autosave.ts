import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useEffect, useRef } from 'react';
import { useShownBrain } from '@/lib/brain-scope';
import type { AgentThreadClient } from './thread-client';
import { type DraftFile, draftFilesOf, markDraftFiles, saveDraftFiles } from './thread-draft-files';
import {
  loadStoredDraftFiles,
  SAVE_DELAY_MS,
  type ThreadDraftPlace,
  threadDraftPlace,
  warnOnceWhenUnsaved,
} from './thread-draft-storage';
import { threadHasUserMessage } from './thread-event-model';

interface FilesInBox {
  shown: readonly DraftFile[];
  timer: number | null;
}

function sameFiles(left: readonly DraftFile[], right: readonly DraftFile[]): boolean {
  return (
    left.length === right.length &&
    left.every(({ index, part }, at) => index === right[at]?.index && part === right[at].part)
  );
}

function onlyLost(files: readonly DraftFile[], shown: readonly DraftFile[]): boolean {
  return (
    files.length < shown.length &&
    files.every(({ part }) => shown.some((before) => before.part === part))
  );
}

function dropWaiting(box: FilesInBox): void {
  if (box.timer !== null) clearTimeout(box.timer);
  box.timer = null;
}

function saveWaiting(place: ThreadDraftPlace, box: FilesInBox): boolean {
  if (box.timer === null) return true;
  dropWaiting(box);
  return saveDraftFiles(place, box.shown);
}

export function useDraftFilesAutosave(threadId: string, client: AgentThreadClient) {
  const shown = useShownBrain();
  const box = useRef<FilesInBox>({ shown: [], timer: null });
  const warned = useRef(false);
  useEffect(() => {
    const place = threadDraftPlace(threadId, shown);
    if (place === null) return;
    const files = box.current;
    const detached = () => client.getThread(threadId)?.detachedDraft === true;
    const saveAsPageLeaves = () => {
      saveWaiting(place, files);
      const model = client.getThreadModel(threadId);
      if (detached() || model === null || !threadHasUserMessage(model)) markDraftFiles(place, true);
    };
    window.addEventListener('pagehide', saveAsPageLeaves);
    return () => {
      window.removeEventListener('pagehide', saveAsPageLeaves);
      warnOnceWhenUnsaved(threadId, warned, saveWaiting(place, files));
      if (detached()) markDraftFiles(place, true);
    };
  }, [client, threadId, shown]);
  return {
    restoreFiles: (): readonly DraftFile[] => {
      const place = threadDraftPlace(threadId, shown);
      const files = loadStoredDraftFiles(place);
      if (place !== null) markDraftFiles(place);
      box.current.shown = files;
      return files;
    },
    saveFilesSoon: (attachments: readonly AttachmentPart[]): void => {
      const place = threadDraftPlace(threadId, shown);
      if (place === null) return;
      const files = draftFilesOf(attachments);
      const before = box.current.shown;
      if (sameFiles(files, before)) return;
      dropWaiting(box.current);
      box.current.shown = files;
      const save = () => warnOnceWhenUnsaved(threadId, warned, saveWaiting(place, box.current));
      box.current.timer = window.setTimeout(save, SAVE_DELAY_MS);
      if (onlyLost(files, before)) save();
    },
    dropWaitingFiles: (): void => dropWaiting(box.current),
  };
}
