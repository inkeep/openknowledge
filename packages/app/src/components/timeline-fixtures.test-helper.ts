import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
  restoredVersionOf,
} from '@/test-utils/document-versions-fetch.test-helper';

export function contributor(id: string, name: string = id): WriterCredit {
  return { createdBy: { id: id, name, image: null, email: '' }, actor: null };
}

export function editEntry(version: string, author: string): TimelineEntry {
  return {
    version,
    previousVersion: null,
    startedAt: '2026-04-16T23:58:00Z',
    endedAt: '2026-04-17T00:00:00Z',
    rename: null,
    contributors: [contributor(author)],
    summaries: [],
  };
}

const DOCUMENT_NOT_OPEN_TITLE = 'Document is not currently open — open it in the editor first.';

const RESTORE_REFUSALS = {
  'document-not-open': [409, 'CONCURRENT_OVERWRITE_REFUSED', DOCUMENT_NOT_OPEN_TITLE],
  'version-unreadable': [410, 'VERSION_UNREADABLE', 'This version can no longer be read.'],
} as const satisfies Record<string, readonly [number, string, string]>;

export function restoreRefusal(type: keyof typeof RESTORE_REFUSALS): Response {
  const [status, code, message] = RESTORE_REFUSALS[type];
  return publicApiError(status, code, message);
}

const RESTORE_ENTRIES: readonly TimelineEntry[] = [
  { ...editEntry('a'.repeat(40), 'Ada'), previousVersion: 'b'.repeat(40) },
  { ...editEntry('b'.repeat(40), 'Bea'), previousVersion: 'c'.repeat(40) },
];

export interface RollbackHarness {
  readonly requests: () => number;
  readonly restored: () => readonly unknown[];
  readonly answer: (input: RequestInfo | URL) => Promise<Response>;
  readonly resolve: (response: Response) => void;
  readonly rearm: () => void;
}

export function createRollbackHarness(): RollbackHarness {
  let pending = Promise.withResolvers<Response>();
  const bodies: unknown[] = [];
  return {
    requests: () => bodies.length,
    restored: () => bodies,
    answer(input) {
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return Promise.resolve(metadata);
      if (listsDocumentVersions(input)) {
        return Promise.resolve(Response.json({ items: RESTORE_ENTRIES, nextCursor: null }));
      }
      const restored = restoredVersionOf(input);
      if (restored !== null) {
        bodies.push(restored);
        return pending.promise;
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    },
    resolve(response) {
      pending.resolve(response);
    },
    rearm() {
      pending = Promise.withResolvers<Response>();
    },
  };
}
