import type * as Y from 'yjs';

const WRITING_MS = 5_000;

const writtenAt = new Map<number, number>();

export function noteSourceWriters({ beforeState, afterState }: Y.Transaction): void {
  dropOld();
  for (const [client, clock] of afterState)
    if (clock > (beforeState.get(client) ?? 0)) writtenAt.set(client, Date.now());
}

export function recentSourceWriters(doc: Y.Doc | null): ReadonlySet<number> {
  dropOld();
  return new Set([...writtenAt.keys()].filter((client) => doc?.store.clients.has(client)));
}

function dropOld(): void {
  const since = Date.now() - WRITING_MS;
  for (const [client, at] of writtenAt) if (at <= since) writtenAt.delete(client);
}
