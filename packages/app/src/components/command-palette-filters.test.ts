import { expect, test } from 'vitest';
import {
  mergeBrainResults,
  PALETTE_BRAINS_SEARCH_MAX_ROWS,
  PALETTE_BRAINS_SEARCH_PER_BRAIN,
} from './command-palette-filters.ts';
import type { BrainSearchEntry } from './command-palette-search.ts';

test('when brains answer together with more pages than the list holds, every one of them gets rows', () => {
  const brains = ['Alps', 'Baltic', 'Celtic', 'Danube', 'Etna', 'Fjord'].map((name) => ({
    key: name,
    name,
  }));
  const pages = Array.from(
    { length: PALETTE_BRAINS_SEARCH_PER_BRAIN },
    (_, index): BrainSearchEntry => ({
      kind: 'file',
      name: `Quarterly ${index}`,
      path: `Quarterly ${index}.md`,
    }),
  );

  const rows = mergeBrainResults(brains, new Map(brains.map(({ key }) => [key, pages])));

  expect(rows).toHaveLength(PALETTE_BRAINS_SEARCH_MAX_ROWS);
  expect(new Set(rows.map(({ brain }) => brain.name))).toEqual(
    new Set(brains.map(({ name }) => name)),
  );
});
