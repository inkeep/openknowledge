import type * as Y from 'yjs';
import { z } from 'zod';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { localItem } from '@/lib/browser-storage/web-storage';
import { brainStorageScope } from '@/lib/storage-scope';
import { documentLineageId } from './extensions/doc-context';
import { MAX_TRACKED_DOC_SCROLL } from './scroll-restore-coordination';
import type { NavigationPin } from './source-editor-navigation';

export const READING_PLACES_BASE = 'reading-places-v1';
const id = z.object({ client: z.int().nonnegative(), clock: z.int().nonnegative() });
const position = z.object({
  type: z.null(),
  tname: z.literal('source'),
  item: id.nullable(),
  assoc: z.literal(0),
});
const place = z.object({
  documentId: z.string().min(1),
  at: z.number(),
  fraction: z.number().min(0).max(1),
  offset: z.number(),
  pin: z.object({ start: position, end: position }).optional(),
});
const places = z.array(place);

export function readingPlaceStorage(ydoc: Y.Doc) {
  const brain = getBrainScopeSignal();
  const scope = brainStorageScope();
  const item = scope && localItem(READING_PLACES_BASE, scope);
  function read() {
    try {
      return places.safeParse(JSON.parse(item?.readOrThrow() ?? '[]')).data;
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof DOMException)) throw error;
    }
  }

  return {
    read() {
      const documentId = documentLineageId(ydoc);
      return documentId ? read()?.find((entry) => entry.documentId === documentId) : undefined;
    },
    save(at: number, fraction: number, offset: number, pin: NavigationPin | undefined) {
      const documentId = documentLineageId(ydoc);
      if (!documentId || brain.aborted || !item) return;
      const all = read();
      const kept = all?.find((entry) => entry.documentId === documentId);
      const hasNewer = kept && kept.at > at && kept.at <= Date.now();
      if (!all || hasNewer) return;
      const keep = all.filter((entry) => entry !== kept);
      const next = [...keep, { documentId, at, fraction, pin, offset }];
      item.write(JSON.stringify(next.slice(-MAX_TRACKED_DOC_SCROLL)));
    },
  };
}
