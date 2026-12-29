import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { JSONContent } from '@tiptap/core';
import type { DraftImages, RefusedComposerAttachment } from '@/editor/use-composer-attachments';
import { isChatHeldAcrossBrains, onHeldChatsReleased } from '@/lib/acp/held-chats';
import { registerBrainScopeReset } from '@/lib/brain-scope';

export interface ThreadDraftContent {
  readonly storedAsDraft?: true;
  readonly doc?: JSONContent;
  readonly removedOpenFilePath?: string | null;
  readonly movedFromThreadId?: string;
  readonly focusOnRestore?: boolean;
  readonly images?: DraftImages;
  readonly attachments: readonly AttachmentPart[];
  readonly refused?: readonly RefusedComposerAttachment[];
}

export interface ThreadDraftSnapshot {
  readonly text: string;
  readonly doc: JSONContent | null;
  readonly attachments: readonly AttachmentPart[];
  readonly removedOpenFilePath: string | null;
  readonly uploadsPending: boolean;
}

const pending = new Map<string, string>();

const listeners = new Map<string, (text: string) => boolean>();

const pendingContent = new Map<string, ThreadDraftContent>();

const contentListeners = new Map<string, (content: ThreadDraftContent) => boolean>();

const readers = new Map<string, () => ThreadDraftSnapshot>();

const pendingSends = new Map<string, boolean>();

// precedent #project-scope-as-one-unit app-wide: each listener belongs to a mounted chat view, which removes it on unmount.
const sendListeners = new Map<string, (followOnAccept: boolean) => void>();

function dropSendsOf(released: (threadId: string) => boolean): void {
  for (const threadId of pendingContent.keys()) {
    if (released(threadId)) pendingContent.delete(threadId);
  }
  for (const threadId of pendingSends.keys()) if (released(threadId)) pendingSends.delete(threadId);
}

registerBrainScopeReset(() => dropSendsOf((threadId) => !isChatHeldAcrossBrains(threadId)));
onHeldChatsReleased(dropSendsOf);

export function stageThreadDraft(threadId: string, text: string): void {
  if (text.trim() === '') return;
  const held = pending.get(threadId);
  pending.set(threadId, held === undefined ? text : `${held}\n\n${text}`);
  flushStagedThreadDraft(threadId);
}

export function flushStagedThreadDraft(threadId: string): void {
  const text = pending.get(threadId);
  const listener = listeners.get(threadId);
  if (text === undefined || listener === undefined) return;
  if (listener(text) === true) {
    pending.delete(threadId);
    flushThreadDraftSend(threadId);
  }
}

export function subscribeStagedThreadDraft(
  threadId: string,
  onDraft: (text: string) => boolean,
): () => void {
  listeners.set(threadId, onDraft);
  flushStagedThreadDraft(threadId);
  return () => {
    if (listeners.get(threadId) === onDraft) listeners.delete(threadId);
  };
}

export function stageThreadDraftContent(threadId: string, content: ThreadDraftContent): void {
  const held = pendingContent.get(threadId);
  if (held === undefined) {
    pendingContent.set(threadId, content);
  } else {
    const refused = [...(held.refused ?? []), ...(content.refused ?? [])];
    pendingContent.set(threadId, {
      ...held,
      ...content,
      doc: content.doc ?? held.doc,
      attachments: [...held.attachments, ...content.attachments],
      ...(refused.length === 0 ? {} : { refused }),
    });
  }
  flushStagedThreadDraftContent(threadId);
}

export function hasStagedStoredThreadDraft(threadId: string): boolean {
  return pendingContent.get(threadId)?.storedAsDraft === true;
}

export function flushStagedThreadDraftContent(threadId: string): void {
  const content = pendingContent.get(threadId);
  const listener = contentListeners.get(threadId);
  if (content === undefined || listener === undefined) return;
  if (listener(content) === true) {
    pendingContent.delete(threadId);
    flushThreadDraftSend(threadId);
  }
}

export function subscribeStagedThreadDraftContent(
  threadId: string,
  onContent: (content: ThreadDraftContent) => boolean,
): () => void {
  contentListeners.set(threadId, onContent);
  flushStagedThreadDraftContent(threadId);
  return () => {
    if (contentListeners.get(threadId) === onContent) contentListeners.delete(threadId);
  };
}

export function requestThreadDraftSend(threadId: string, followOnAccept = true): void {
  pendingSends.set(threadId, followOnAccept);
  flushThreadDraftSend(threadId);
}

function flushThreadDraftSend(threadId: string): void {
  const followOnAccept = pendingSends.get(threadId);
  if (followOnAccept === undefined || pending.has(threadId) || pendingContent.has(threadId)) return;
  const listener = sendListeners.get(threadId);
  if (listener === undefined) return;
  pendingSends.delete(threadId);
  listener(followOnAccept);
}

export function subscribeThreadDraftSend(
  threadId: string,
  onSend: (followOnAccept: boolean) => void,
): () => void {
  sendListeners.set(threadId, onSend);
  flushThreadDraftSend(threadId);
  return () => {
    if (sendListeners.get(threadId) === onSend) sendListeners.delete(threadId);
  };
}

export function registerThreadDraftReader(
  threadId: string,
  read: () => ThreadDraftSnapshot,
): () => void {
  readers.set(threadId, read);
  return () => {
    if (readers.get(threadId) === read) readers.delete(threadId);
  };
}

export function readThreadDraft(threadId: string): ThreadDraftSnapshot | null {
  const read = readers.get(threadId);
  return read === undefined ? null : read();
}

export function isEmptyThreadDraft(snapshot: ThreadDraftSnapshot): boolean {
  return snapshot.text === '' && snapshot.attachments.length === 0;
}

export function hasThreadDraft(threadId: string): boolean {
  const draft = readThreadDraft(threadId);
  return (
    pending.has(threadId) ||
    pendingContent.has(threadId) ||
    (draft !== null && (draft.uploadsPending || !isEmptyThreadDraft(draft)))
  );
}

export function resetStagedThreadDrafts(): void {
  pending.clear();
  listeners.clear();
  pendingContent.clear();
  contentListeners.clear();
  readers.clear();
  pendingSends.clear();
  sendListeners.clear();
}
