import { posix } from 'node:path';
import {
  type DocumentTextResult,
  MAX_DOCUMENTS_PER_TEXT_READ,
} from '@inkeep/openknowledge-core/brain-reads';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';

const FIRST_READ_AHEAD = 8;
const MOST_READ_AHEAD = MAX_DOCUMENTS_PER_TEXT_READ - 1;
const READ_AHEAD_FRESH_MS = 1_000;

interface HeldPage {
  readonly text: Promise<DocumentTextResult | undefined>;
  arrivedAt?: number;
}

export interface ReadAhead {
  take(page: DocumentPath): Promise<DocumentTextResult | undefined>;
  after(page: DocumentPath): readonly DocumentPath[];
  hold(page: DocumentPath): (text: DocumentTextResult | undefined) => void;
}

export function createReadAhead(
  pages: () => Iterable<DocumentPath>,
  now: () => number = Date.now,
): ReadAhead {
  const held = new Map<DocumentPath, HeldPage>();
  const folders = new Map<string, readonly DocumentPath[]>();
  const positions = new Map<DocumentPath, number>();
  let last: DocumentPath | undefined;
  let inOrder = false;
  let round = { asked: 0, used: 0, tooSlow: false };
  const sorted = () => {
    if (folders.size > 0) return;
    for (const [folder, names] of Map.groupBy(pages(), (page) => posix.dirname(page))) {
      folders.set(folder, names.sort());
      for (const [position, name] of names.entries()) positions.set(name, position);
    }
  };
  const follows = (page: DocumentPath, previous: DocumentPath | undefined) => {
    if (previous === undefined || posix.dirname(previous) !== posix.dirname(page)) return false;
    sorted();
    return positions.get(page) === (positions.get(previous) ?? Number.NaN) + 1;
  };
  return {
    async take(page) {
      inOrder = follows(page, last);
      last = page;
      const ahead = held.get(page);
      held.delete(page);
      if (!inOrder) {
        round = { asked: 0, used: 0, tooSlow: false };
        held.clear();
        if (ahead?.arrivedAt === undefined) return undefined;
      }
      if (ahead === undefined) return undefined;
      const text = await ahead.text;
      if (text?.status !== 'ok') return undefined;
      if (now() - (ahead.arrivedAt ?? Number.NEGATIVE_INFINITY) >= READ_AHEAD_FRESH_MS) {
        round.tooSlow = true;
        return undefined;
      }
      round.used += 1;
      return text;
    },
    after(page) {
      if (!inOrder || (round.tooSlow && round.used === 0)) return [];
      const { asked, used, tooSlow } = round;
      const allUsed = asked > 0 && used === asked;
      const inTime = tooSlow ? used : FIRST_READ_AHEAD;
      const count = allUsed ? Math.min(asked * 2, MOST_READ_AHEAD) : inTime;
      const from = (positions.get(page) ?? 0) + 1;
      const following = folders.get(posix.dirname(page))?.slice(from, from + count) ?? [];
      round = { asked: following.length, used: 0, tooSlow: false };
      return following;
    },
    hold(page) {
      const { promise, resolve } = Promise.withResolvers<DocumentTextResult | undefined>();
      const ahead: HeldPage = { text: promise };
      held.set(page, ahead);
      return (text) => {
        ahead.arrivedAt = now();
        resolve(text);
      };
    },
  };
}
