import { describe, expect, test } from 'vitest';
import { LinkListChangedError } from './link-graph-errors.ts';
import { keysetRows, type NamePage, type NameRows } from './link-list-keyset.ts';

const nameOf = (name: string) => name;
const everyRow = () => true;

function listOf(count: number) {
  const names = Array.from({ length: count }, (_, index) => `n/${String(index).padStart(6, '0')}`);
  const visited = { reads: 0, rows: 0, largestRead: 0 };
  const read: NameRows<string> = (from, inclusive, limit) => {
    const start =
      from === undefined ? 0 : names.findIndex((name) => (inclusive ? name >= from : name > from));
    const rows = start === -1 ? [] : names.slice(start, start + limit);
    visited.reads += 1;
    visited.rows += rows.length;
    visited.largestRead = Math.max(visited.largestRead, limit);
    return rows;
  };
  const page = (request: NamePage, keep: (name: string) => boolean = everyRow) =>
    keysetRows(read, nameOf, keep, request);
  return { names, visited, page };
}

describe('a one-row page over a long list', () => {
  const count = 20_000;
  const reads = { atMost: 40 };

  test('refuses a seek no name answers in few reads, visiting each row once', () => {
    const { visited, page } = listOf(count);

    expect(() => page({ limit: 1, position: { prefix: 'n/', isLast: () => false } })).toThrow(
      LinkListChangedError,
    );

    expect(visited.rows).toBe(count);
    expect(visited.reads).toBeLessThanOrEqual(reads.atMost);
    expect(visited.largestRead).toBeLessThan(count / 4);
  });

  test('finds a far name behind a shared prefix in few reads and continues right after it', () => {
    const { names, visited, page } = listOf(count);
    const last = names[count - 3];

    const rows = page({ limit: 1, position: { prefix: 'n/', isLast: (name) => name === last } });

    expect(rows).toEqual(names.slice(-2));
    expect(visited.reads).toBeLessThanOrEqual(reads.atMost);
  });

  test('passes over rows it does not keep in few reads', () => {
    const { names, visited, page } = listOf(count);
    const kept = names.slice(-1);

    expect(page({ limit: 1 }, (name) => kept.includes(name))).toEqual(kept);

    expect(visited.rows).toBe(count);
    expect(visited.reads).toBeLessThanOrEqual(reads.atMost);
  });

  test('reads only the page when its first rows answer it', () => {
    const { names, visited, page } = listOf(count);

    expect(page({ limit: 1 })).toEqual(names.slice(0, 2));
    expect(page({ limit: 1, position: { after: names[9] ?? '' } })).toEqual(names.slice(10, 12));

    expect(visited).toEqual({ reads: 2, rows: 4, largestRead: 2 });
  });
});

test('pages of any size walk a list once, whether or not a page starts from a prefix', () => {
  const { names, page } = listOf(97);
  const even = (name: string) => Number(name.slice(2)) % 2 === 0;
  for (const keep of [everyRow, even])
    for (const limit of [1, 2, 5, 40, 200])
      for (const byPrefix of [false, true]) {
        const walked: string[] = [];
        let position: NamePage['position'];
        for (;;) {
          const rows = page({ limit, ...(position === undefined ? {} : { position }) }, keep);
          walked.push(...rows.slice(0, limit));
          const last = rows.slice(0, limit).at(-1);
          if (rows.length <= limit || last === undefined) break;
          position = byPrefix ? { prefix: 'n/', isLast: (name) => name === last } : { after: last };
        }
        expect(walked, `limit ${limit}`).toEqual(names.filter(keep));
      }
});
