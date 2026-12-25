import { expect, test } from 'vitest';
import { packageShares } from '../../test-support/package-slices.test-helper';

const PACKAGE = new URL('./', import.meta.url);
const UNRECORDED = 'src/added-after-the-times.test.ts';

test('every daemon test file runs in exactly one share, divided by the times the shares were given', async () => {
  const [{ listed }] = await packageShares(PACKAGE, { count: 1, times: {}, added: [UNRECORDED] });
  const [a, b, c, d, e, f] = listed.filter((path) => path !== UNRECORDED);
  const times = { [a]: 60, [b]: 50, [c]: 40, [d]: 30, [e]: 20, [f]: 10 };
  const shares = await packageShares(PACKAGE, { count: 3, times, added: [UNRECORDED] });
  for (const share of shares) expect(share.listed).toEqual(listed);
  const ran = shares.flatMap((share) => share.ran);
  expect(ran.toSorted()).toEqual(listed);
  expect(new Set(ran).size).toBe(ran.length);
  expect(shares.map((share) => share.ran.filter((path) => path in times).toSorted())).toEqual([
    [a, f],
    [b, e],
    [c, d],
  ]);
}, 120_000);
