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

  test('CRLF frontmatter removes a deleted last key when the other side appends a new key', () => {
    const crlfBase = '---\r\ntitle: Plan\r\nstatus: draft\r\n---\r\n';
    const withAdded = '---\r\ntitle: Plan\r\nstatus: draft\r\nowner: sam\r\n---\r\n';
    const withDeleted = '---\r\ntitle: Plan\r\n---\r\n';
    const expected = {
      fenced: '---\r\ntitle: Plan\r\nowner: sam\r\n---\r\n',
      keptAside: '',
    };

    expect(mergeFrontmatterKeepingBoth(crlfBase, withAdded, withDeleted)).toEqual(expected);
    expect(mergeFrontmatterKeepingBoth(crlfBase, withDeleted, withAdded)).toEqual(expected);
  });

  test('CRLF frontmatter applies an incoming edit to the old last key without a false conflict', () => {
    const crlfBase = '---\r\ntitle: Plan\r\nstatus: draft\r\n---\r\n';
    expect(
      mergeFrontmatterKeepingBoth(
        crlfBase,
        '---\r\ntitle: Plan\r\nstatus: draft\r\nowner: sam\r\n---\r\n',
        '---\r\ntitle: Plan\r\nstatus: live\r\n---\r\n',
      ),
    ).toEqual({
      fenced: '---\r\ntitle: Plan\r\nstatus: live\r\nowner: sam\r\n---\r\n',
      keptAside: '',
    });
  });

  test('CRLF frontmatter preserves CRLF in keptAside on a true conflict', () => {
    const crlfBase = '---\r\ntitle: Plan\r\nstatus: draft\r\n---\r\n';
    expect(
      mergeFrontmatterKeepingBoth(
        crlfBase,
        '---\r\ntitle: Plan\r\nstatus: mine\r\n---\r\n',
        '---\r\ntitle: Plan\r\nstatus: theirs\r\n---\r\n',
      ),
    ).toEqual({
      fenced: '---\r\ntitle: Plan\r\nstatus: mine\r\n---\r\n',
      keptAside: 'status: theirs\r\n',
    });
  });

  test.each([
    {
      name: 'the local side rewrote CRLF properties with LF',
      last: '---\r\ntitle: Plan\r\nstatus: draft\r\n---\r\n',
      appended: '---\ntitle: Plan\nstatus: draft\nowner: sam\n---\n',
      deleted: '---\r\ntitle: Plan\r\n---\r\n',
      edited: '---\r\ntitle: Plan\r\nstatus: live\r\n---\r\n',
    },
    {
      name: 'a blank line stands before the closing fence',
      last: '---\ntitle: Plan\nstatus: draft\n\n---\n',
      appended: '---\ntitle: Plan\nstatus: draft\nowner: sam\n\n---\n',
      deleted: '---\ntitle: Plan\n\n---\n',
      edited: '---\ntitle: Plan\nstatus: live\n\n---\n',
    },
  ])('an old last key counts as untouched when $name', ({ last, appended, deleted, edited }) => {
    const properties = ({ fenced, keptAside }: { fenced: string; keptAside: string }) => ({
      lines: fenced.split(/\r?\n/).filter((line) => line !== ''),
      keptAside,
    });
    const withoutStatus = { lines: ['---', 'title: Plan', 'owner: sam', '---'], keptAside: '' };

    expect(properties(mergeFrontmatterKeepingBoth(last, appended, deleted))).toEqual(withoutStatus);
    expect(properties(mergeFrontmatterKeepingBoth(last, deleted, appended))).toEqual(withoutStatus);
    expect(properties(mergeFrontmatterKeepingBoth(last, appended, edited))).toEqual({
      lines: ['---', 'title: Plan', 'status: live', 'owner: sam', '---'],
      keptAside: '',
    });
  });

  test.each([
    ['the base', '---\nstatus: draft\n---\n'],
    ['the local side', '---\nstatus: live\n---\n'],
  ])(
    'an incoming copy that differs from %s only in line endings sets nothing aside',
    (_, theirs) => {
      const ours = '---\r\nstatus: live\r\n---\r\n';
      expect(mergeFrontmatterKeepingBoth('---\r\nstatus: draft\r\n---\r\n', ours, theirs)).toEqual({
        fenced: ours,
        keptAside: '',
      });
    },
  );

  test.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('a blank line an incoming %s copy added to an untouched |+ block scalar lands', (_, eol) => {
    const note = `note: |+${eol}  hello${eol}${eol}`;
    expect(
      mergeFrontmatterKeepingBoth(
        `---${eol}title: Plan${eol}${note}---${eol}`,
        '---\ntitle: Plan v2\nnote: |+\n  hello\n\n---\n',
        `---${eol}title: Plan${eol}${note}${eol}---${eol}`,
      ),
    ).toEqual({ fenced: `---\ntitle: Plan v2\n${note}${eol}---\n`, keptAside: '' });
  });

  test('a blank line in an emptied region does not compete with a comment the other side added', () => {
    const onlyStatus = '---\nstatus: draft\n---\n';
    const emptied = '---\n\n---\n';
    const commented = '---\n# note\nstatus: live\n---\n';

    expect(mergeFrontmatterKeepingBoth(onlyStatus, emptied, commented)).toEqual({
      fenced: commented,
      keptAside: '',
    });
    expect(mergeFrontmatterKeepingBoth(onlyStatus, commented, emptied)).toEqual({
      fenced: commented,
      keptAside: '',
    });
  });

  test.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('an untouched YAML |+ trailing block scalar keeps its blank line under %s', (_label, eol) => {
    const blockBase = `---${eol}title: Plan${eol}status: draft${eol}note: |+${eol}  hello${eol}${eol}---${eol}`;
    expect(
      mergeFrontmatterKeepingBoth(
        blockBase,
        `---${eol}title: Plan v2${eol}status: draft${eol}note: |+${eol}  hello${eol}${eol}---${eol}`,
        `---${eol}title: Plan${eol}status: live${eol}note: |+${eol}  hello${eol}${eol}---${eol}`,
      ),
    ).toEqual({
      fenced: `---${eol}title: Plan v2${eol}status: live${eol}note: |+${eol}  hello${eol}${eol}---${eol}`,
      keptAside: '',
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
