import type * as Y from 'yjs';

const WRITING_MS = 5_000;
const PAUSE_MS = 60_000;

const writtenAt = new Map<number, number>();

export function noteSourceWriters({ beforeState, afterState }: Y.Transaction): void {
  dropOld();
  for (const [client, clock] of afterState)
    if (clock > (beforeState.get(client) ?? 0)) writtenAt.set(client, Date.now());
}

export function recentSourceWriters(doc: Y.Doc | null, within = WRITING_MS): ReadonlySet<number> {
  dropOld();
  const since = Date.now() - within;
  return new Set(
    [...writtenAt].flatMap(([client, at]) =>
      at > since && doc?.store.clients.has(client) ? [client] : [],
    ),
  );
}

export function spacesBeingTyped(
  ytext: Y.Text,
  offset: number,
  written: string,
  printed: string,
): { from: number; to: number }[] {
  const writers = recentSourceWriters(ytext.doc, PAUSE_MS);
  if (writers.size === 0) return [];
  const typed = endsOfWriting(ytext, writers)
    .map((end) => end - offset - 1)
    .filter(
      (at) =>
        written[at] === ' ' && /[^\s\\]/.test(written.charAt(at - 1)) && endsLine(written, at + 1),
    );
  if (typed.length === 0) return [];
  const before = endsByWords(written);
  const after = endsByWords(printed);
  const spaces: { from: number; to: number }[] = [];
  for (const from of typed) {
    const words = written.slice(written.lastIndexOf('\n', from - 1) + 1, from).trim();
    const was = before.get(words) ?? [];
    const now = after.get(words) ?? [];
    if (was.length !== 1 || now.length !== 1) continue;
    const isBehindTheLast = now[0] > (spaces.at(-1)?.to ?? 0);
    if (isBehindTheLast && endsLine(printed, now[0])) spaces.push({ from, to: now[0] });
  }
  return spaces;
}

function endsLine(text: string, at: number): boolean {
  return /^(?:\r?\n|\r?$)/.test(text.slice(at, at + 2));
}

function endsByWords(text: string): Map<string, number[]> {
  const ends = new Map<string, number[]>();
  let start = 0;
  for (const line of text.split('\n')) {
    const words = line.trim();
    const end = start + line.trimEnd().length;
    const same = ends.get(words);
    if (same) same.push(end);
    else ends.set(words, [end]);
    start += line.length + 1;
  }
  return ends;
}

function endsOfWriting({ doc, _start }: Y.Text, writers: ReadonlySet<number>): number[] {
  const newest = new Set([...writers].map((client) => doc?.store.clients.get(client)?.at(-1)));
  const ends: number[] = [];
  let end = 0;
  for (let item = _start; item; item = item.right) {
    if (item.deleted) continue;
    end += item.length;
    if (newest.has(item)) ends.push(end);
  }
  return ends;
}

function dropOld(): void {
  const since = Date.now() - PAUSE_MS;
  for (const [client, at] of writtenAt) if (at <= since) writtenAt.delete(client);
}
