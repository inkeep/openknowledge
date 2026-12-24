import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { parseFrontmatterYaml } from './yaml-codec.ts';

const measuredSources = ['./yaml-codec.ts', './unique-keys.ts'].map(
  (path) => new URL(path, import.meta.url).href,
);

function entries(count: number, indent = ''): string {
  return Array.from({ length: count }, (_, index) => `${indent}k${index}: v\n`).join('');
}

const shapes: ReadonlyArray<{ label: string; yaml: (count: number) => string; read: boolean }> = [
  { label: 'distinct keys', yaml: (count) => entries(count), read: true },
  {
    label: 'distinct keys in a nested map',
    yaml: (count) => `list:\n  - name: a\n    meta:\n${entries(count, '      ')}`,
    read: true,
  },
  {
    label: 'distinct keys in an inline map',
    yaml: (count) => `meta: {${entries(count).trimEnd().replaceAll('\n', ', ')}}\n`,
    read: true,
  },
  {
    label: 'one key repeated at the end',
    yaml: (count) => `${entries(count)}k0: again\n`,
    read: false,
  },
];

test.each(shapes)(
  'reads frontmatter with $label in work subquadratic in the keys',
  async ({ yaml, read }) => {
    const measureWork = await startWorkProfiler(
      Session,
      (url) => url.includes('/node_modules/yaml/') || measuredSources.includes(url),
    );
    const measure = async (count: number) => {
      const source = yaml(count);
      const { result, ran, work } = await measureWork(() => parseFrontmatterYaml(source));
      expect(result.map !== null).toBe(read);
      expect(ran).toContain('parseFrontmatterYaml');
      return work;
    };
    await measure(250);
    const small = await measure(250);
    const large = await measure(1_000);
    expect(large).toBeGreaterThan(small);
    expect(large / small, `${small} to ${large}`).toBeLessThanOrEqual((1_000 / 250) ** 1.5);
  },
);
