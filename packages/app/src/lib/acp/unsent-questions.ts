import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import type { ThreadDraftPlace } from './thread-draft-storage';

const UNSENT_QUESTIONS_BASE = 'agent-chat-unsent-questions-v1';

const threadIdsSchema = z.array(z.string());
const listeners = new Set<() => void>();

function itemFor(place: ThreadDraftPlace | null): StoredItem | undefined {
  return place === null ? undefined : localItem(UNSENT_QUESTIONS_BASE, place.scope);
}

function threadIdsIn(item: StoredItem | undefined): readonly string[] {
  const raw = item?.read() ?? null;
  if (raw === null) return [];
  try {
    return threadIdsSchema.safeParse(JSON.parse(raw)).data ?? [];
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }
}

export function hasUnsentQuestion(place: ThreadDraftPlace | null): boolean {
  return place !== null && threadIdsIn(itemFor(place)).includes(place.threadId);
}

export function saveUnsentQuestion(place: ThreadDraftPlace | null, unsent: boolean): boolean {
  if (place === null || hasUnsentQuestion(place) === unsent) return false;
  const item = itemFor(place);
  const others = threadIdsIn(item).filter((threadId) => threadId !== place.threadId);
  const threadIds = unsent ? [place.threadId, ...others] : others;
  if (threadIds.length === 0) item?.remove();
  else item?.write(JSON.stringify(threadIds));
  for (const listener of listeners) listener();
  return true;
}

export interface QuestionClaim {
  readonly take: () => boolean;
  readonly release: () => void;
}

export function claimUnsentQuestion(
  place: ThreadDraftPlace | null,
  onlyWhileOpen: boolean,
  onSettledElsewhere: () => void,
): QuestionClaim {
  let taken = false;
  return {
    take: () => {
      taken = saveUnsentQuestion(place, false);
      if (taken || !onlyWhileOpen) return true;
      onSettledElsewhere();
      return false;
    },
    release: () => {
      if (taken) saveUnsentQuestion(place, true);
      else if (onlyWhileOpen && !hasUnsentQuestion(place)) onSettledElsewhere();
    },
  };
}

export function useHasUnsentQuestion(place: ThreadDraftPlace | null): boolean {
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    const stopWatching = itemFor(place)?.watch(listener);
    return () => {
      listeners.delete(listener);
      stopWatching?.();
    };
  };
  const read = () => hasUnsentQuestion(place);
  return useSyncExternalStore(subscribe, read, read);
}
