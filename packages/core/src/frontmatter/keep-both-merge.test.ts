import { describe, expect, test } from 'vitest';
import { cpuTimeGrowth } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { mergeFrontmatterKeepingBoth } from './keep-both-merge.ts';

const base = '---\ntitle: Plan\nstatus: draft\n---\n';

describe('mergeFrontmatterKeepingBoth', () => {
  test('a key the incoming side added lands after the local keys', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        base,
        '---\ntitle: Plan v2\nstatus: draft\n---\n',
        '---\ntitle: Plan\nstatus: draft\nowner: sam\n---\n',
      ),
    ).toEqual({ fenced: '---\ntitle: Plan v2\nstatus: draft\nowner: sam\n---\n', keptAside: '' });
  });

  test('a key the incoming side removed is removed when the local side left it alone', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        base,
        '---\ntitle: Plan v2\nstatus: draft\n---\n',
        '---\ntitle: Plan\n---\n',
      ),
    ).toEqual({ fenced: '---\ntitle: Plan v2\n---\n', keptAside: '' });
  });

  test('a key one side removed and the other changed keeps the change', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        base,
        '---\ntitle: Plan v2\n---\n',
        '---\ntitle: Plan\nstatus: final\n---\n',
      ),
    ).toEqual({ fenced: '---\ntitle: Plan v2\nstatus: final\n---\n', keptAside: '' });
  });

  test('a nested value travels with its key', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        '---\ntitle: Plan\nmeta:\n  a: 1\n---\n',
        '---\ntitle: Mine\nmeta:\n  a: 1\n---\n',
        '---\ntitle: Plan\nmeta:\n  a: 2\n  b: 3\n---\n',
      ),
    ).toEqual({ fenced: '---\ntitle: Mine\nmeta:\n  a: 2\n  b: 3\n---\n', keptAside: '' });
  });

  test('properties the incoming side added to a document without any take their region', () => {
    expect(mergeFrontmatterKeepingBoth('', '', '---\ntitle: New\n---\n')).toEqual({
      fenced: '---\ntitle: New\n---\n',
      keptAside: '',
    });
  });

  test('a document both sides gave properties merges them into one region', () => {
    expect(
      mergeFrontmatterKeepingBoth('', '---\ntitle: Mine\n---\n', '---\nowner: sam\n---\n'),
    ).toEqual({ fenced: '---\ntitle: Mine\nowner: sam\n---\n', keptAside: '' });
  });

  test('a merge that would leave an alias without its anchor keeps the local region and sets the incoming one aside', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        '---\na: &x 1\nb: 2\n---\n',
        '---\nb: 2\n---\n',
        '---\na: &x 1\nb: 2\nc: *x\n---\n',
      ),
    ).toEqual({ fenced: '---\nb: 2\n---\n', keptAside: 'a: &x 1\nb: 2\nc: *x\n' });
  });

  test('incoming properties that name a key twice are set aside whole', () => {
    const ours = '---\ntitle: Plan v2\nstatus: draft\n---\n';
    const theirs = 'title: Plan\nstatus: draft\nowner: sam\nowner: ana\n';
    expect(mergeFrontmatterKeepingBoth(base, ours, `---\n${theirs}---\n`)).toEqual({
      fenced: ours,
      keptAside: theirs,
    });
  });
});

test.each([
  {
    name: 'properties with many mistakes',
    count: 16_000,
    theirs: (count: number) => `a: [${','.repeat(count)}]\n`,
    merged: (ours: string, theirs: string) => ({ fenced: `---\n${ours}---\n`, keptAside: theirs }),
  },
  {
    name: 'many added properties',
    count: 1_000,
    theirs: (count: number) =>
      `title: Plan\nstatus: draft\n${Array.from({ length: count }, (_, i) => `k${i}: 1\n`).join('')}`,
    merged: (_ours: string, theirs: string) => ({
      fenced: `---\n${theirs.replace('title: Plan', 'title: Plan v2')}---\n`,
      keptAside: '',
    }),
  },
])('$name are read in steady time', ({ count, theirs, merged }) => {
  const ours = 'title: Plan v2\nstatus: draft\n';
  const merge = (n: number) => {
    const incoming = theirs(n);
    const keepBoth = () =>
      mergeFrontmatterKeepingBoth(base, `---\n${ours}---\n`, `---\n${incoming}---\n`);
    expect(keepBoth()).toEqual(merged(ours, incoming));
    return keepBoth;
  };
  expect(cpuTimeGrowth(merge(count), merge(8 * count), 8)).toBeLessThanOrEqual(8 ** 1.5);
});
