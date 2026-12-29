import type * as Y from 'yjs';

interface EditCaches {
  readonly usedAt: () => number | undefined;
  readonly release: () => void;
}

const EDIT_CACHE_QUIET_MS = 10_000;
export const TYPING_CACHE_ALLOWANCE_BYTES = 16 * 1024 * 1024;

const editCaches = new WeakMap<Y.Doc, EditCaches>();

export function registerEditCaches(document: Y.Doc, caches: EditCaches): void {
  editCaches.set(document, caches);
}

export function forgetEditCaches(document: Y.Doc): void {
  editCaches.delete(document);
}

export function editCachesUsedAt(document: Y.Doc): number | undefined {
  return editCaches.get(document)?.usedAt();
}

export function trimEditCaches<Page extends Y.Doc>(
  pages: Iterable<Page>,
  bytesOf: (page: Page) => number,
  roomBytes: number,
  typingAllowanceBytes: number,
): number {
  const held: { caches: EditCaches; usedAt: number; bytes: number }[] = [];
  let total = 0;
  for (const page of pages) {
    const caches = editCaches.get(page);
    const usedAt = caches?.usedAt();
    if (caches === undefined || usedAt === undefined) continue;
    const bytes = bytesOf(page);
    held.push({ caches, usedAt, bytes });
    total += bytes;
  }
  if (total <= roomBytes) return total;
  const quietSince = Date.now() - EDIT_CACHE_QUIET_MS;
  held.sort((left, right) => left.usedAt - right.usedAt);
  for (const { caches, usedAt, bytes } of held) {
    const isTypedOn = usedAt > quietSince;
    const allowedBytes = isTypedOn ? Math.max(roomBytes, 0) + typingAllowanceBytes : roomBytes;
    if (total <= allowedBytes) break;
    caches.release();
    total -= bytes;
  }
  return total;
}
