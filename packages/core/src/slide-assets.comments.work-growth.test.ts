import { expect, test } from 'vitest';
import { cpuTimeGrowth } from '../../../test-support/work-growth.vitest.test-helper.ts';
import { slideImageReferences } from './slide-assets.ts';

test('comment openers that never close keep slide work growth subquadratic', () => {
  const deck = (count: number) => `![Photo](photo.png)\n\n---\n\n${'<!--'.repeat(count)}\n`;
  const small = deck(512);
  const large = deck(32768);
  for (const source of [small, large]) {
    expect(slideImageReferences(source)).toMatchObject([{ href: 'photo.png' }]);
  }
  const step = large.length / small.length;
  const growth = cpuTimeGrowth(
    () => slideImageReferences(small),
    () => slideImageReferences(large),
    Math.round(step),
  );
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});

test('carriage-return runs after a frontmatter opener keep slide work growth subquadratic', () => {
  const deck = (count: number) => `---${'\r'.repeat(count)}![Photo](photo.png)`;
  const small = deck(512);
  const large = deck(32768);
  for (const source of [small, large]) {
    expect(slideImageReferences(source)).toMatchObject([{ href: 'photo.png' }]);
  }
  const step = large.length / small.length;
  const growth = cpuTimeGrowth(
    () => slideImageReferences(small),
    () => slideImageReferences(large),
    Math.round(step),
  );
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});
