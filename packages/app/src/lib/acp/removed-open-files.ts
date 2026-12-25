import { z } from 'zod';
import { localItem } from '@/lib/browser-storage/web-storage';
import type { ThreadDraftPlace } from './thread-draft-storage';

const REMOVED_OPEN_FILES_BASE = 'agent-chat-removed-open-files-v1';
const KEPT_REMOVALS = 50;

const removalsSchema = z.array(z.object({ threadId: z.string(), path: z.string() }));
type Removals = z.infer<typeof removalsSchema>;

function removalsIn(raw: string | null): Removals {
  if (raw === null) return [];
  try {
    return removalsSchema.safeParse(JSON.parse(raw)).data ?? [];
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }
}

export function removedOpenFile(place: ThreadDraftPlace | null): string | null {
  if (place === null) return null;
  const removals = removalsIn(localItem(REMOVED_OPEN_FILES_BASE, place.scope)?.read() ?? null);
  return removals.find(({ threadId }) => threadId === place.threadId)?.path ?? null;
}

export function saveRemovedOpenFile(place: ThreadDraftPlace | null, path: string | null): void {
  if (place === null || removedOpenFile(place) === path) return;
  const item = localItem(REMOVED_OPEN_FILES_BASE, place.scope);
  const others = removalsIn(item?.read() ?? null).filter(
    ({ threadId }) => threadId !== place.threadId,
  );
  const removals =
    path === null
      ? others
      : [{ threadId: place.threadId, path }, ...others].slice(0, KEPT_REMOVALS);
  if (removals.length === 0) item?.remove();
  else item?.write(JSON.stringify(removals));
}
