import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../test-support/work-growth.vitest.test-helper.ts';
import { parseFrontmatterMetadata } from './page-identity.ts';

test('reading page metadata takes work subquadratic in the keys under cluster', async () => {
  const measureWork = await startWorkProfiler(Session, (url) =>
    url.includes('/node_modules/yaml/'),
  );
  const measure = async (count: number) => {
    const keys = Array.from({ length: count }, (_, index) => `  k${index}: v\n`).join('');
    const yaml = `cluster:\n${keys}category: concept\n`;
    const { result, work } = await measureWork(() => parseFrontmatterMetadata(yaml));
    expect(result).toEqual({ cluster: undefined, category: 'concept', tags: undefined });
    return work;
  };
  await measure(250);
  const small = await measure(250);
  const large = await measure(1_000);
  expect(large).toBeGreaterThan(small);
  expect(large / small, `${small} to ${large}`).toBeLessThanOrEqual((1_000 / 250) ** 1.5);
});
