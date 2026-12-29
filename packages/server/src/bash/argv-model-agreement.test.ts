import { describe, expect, test } from 'vitest';
import { classifyArgs, pathArgs, type Stage } from './classify-args.ts';
import { grepSearch } from './grep-needles.ts';

function stage(args: string[]): Stage {
  return { command: args[0], args };
}

describe('one argv model, read by every consumer', () => {
  test.for<[string[], string[]]>([
    [['grep', '-m', '5', 'needle', 'notes.md'], ['notes.md']],
    [['grep', '-e', 'needle', 'notes.md'], ['notes.md']],
    [
      ['grep', '-f', 'pats.txt', 'notes.md'],
      ['pats.txt', 'notes.md'],
    ],
    [['grep', '--include=*.md', 'needle', '.'], ['.']],
    [['grep', '-A', '2', 'needle', 'notes.md'], ['notes.md']],
    [['grep', '-rn', '--include', '*.md', 'needle', '.'], ['.']],
    [['grep', '-rn', '--include=*.md', 'needle', '.'], ['.']],
    [['grep', '--exclude-dir', '*.md', 'needle', '.'], ['.']],
    [['grep', '--exclude', '*.md', 'needle', '.'], ['.']],
    [
      ['grep', '-f', 'pats.txt', '*.md'],
      ['pats.txt', '*.md'],
    ],
    [
      ['grep', '--file=pats.txt', '*.md'],
      ['pats.txt', '*.md'],
    ],
    [['grep', '-m', '5', 'PRD-*', '.'], ['.']],
    [['grep', '-A', '2', 'PRD-*', '.'], ['.']],
    [['grep', 'PRD-*', '.'], ['.']],
    [['grep', '-e', 'PRD-1', '*.md'], ['*.md']],
    [['grep', '-e', '-l', 'notes.md'], ['notes.md']],
    [['grep', '--', '-l', 'notes.md'], ['notes.md']],
    [
      ['grep', '-h', 'see also', 'README.md', 'specs/two.md'],
      ['README.md', 'specs/two.md'],
    ],
    [
      ['grep', '-hA3', 'see also', 'README.md', 'specs/two.md'],
      ['README.md', 'specs/two.md'],
    ],
    [['grep', '-rA3', 'alpha', '.'], ['.']],
    [['grep', 'also'], []],
    [['sort', '-k', '2', 'notes.md'], ['notes.md']],
    [['sort', '-t', ',', 'notes.md'], ['notes.md']],
    [['sort', '-k', '*', 'a.md'], ['a.md']],
    [['uniq', '-f', '2', 'notes.md'], ['notes.md']],
    [['uniq', '-s', '1', 'notes.md'], ['notes.md']],
    [['uniq', '-w', '3', 'notes.md'], ['notes.md']],
    [['uniq', '-c', 'notes.md'], ['notes.md']],
    [['uniq', '-f', '*'], []],
    [['cut', '-d', ',', '-f', '1', 'notes.md'], ['notes.md']],
    [['cut', '-d,', '-f1', 'notes.md'], ['notes.md']],
    [['find', '.', '-name', '*.md'], ['.']],
    [
      ['find', '.', '-newer', 'ref.md'],
      ['.', 'ref.md'],
    ],
    [['find', 'docs', '-maxdepth', '2'], ['docs']],
    [['head', '-n', '5', 'notes.md'], ['notes.md']],
    [['head', '-5', 'auth.md'], ['auth.md']],
    [['head', '-5'], []],
    [['tail', '-c', '20', 'notes.md'], ['notes.md']],
    [['tail', '-5', 'auth.md'], ['auth.md']],
    [['wc', '-l', 'notes.md'], ['notes.md']],
    [['cat', '-n', 'notes.md'], ['notes.md']],
    [
      ['cat', 'a.md', 'b.mdx', 'c.txt'],
      ['a.md', 'b.mdx', 'c.txt'],
    ],
    [['ls', '-la', 'docs'], ['docs']],
  ])('%j names exactly the path operands in order', ([args, paths]) => {
    expect(pathArgs(stage(args))).toEqual(paths);
  });

  test('an unknown attached value is not a path', () => {
    expect(pathArgs(stage(['sort', '--weird=out.md', 'notes.md']))).toEqual(['notes.md']);
  });

  test('a bundled switch is never read as a value', () => {
    for (const args of [
      ['ls', '-la', 'docs'],
      ['grep', '-rn', 'needle', '.'],
    ]) {
      expect(classifyArgs(stage(args)).filter((arg) => arg.role === 'attached-value')).toEqual([]);
    }
  });

  test('a glued value on a flag that takes one is read as a value', () => {
    const glued = classifyArgs(stage(['cut', '-d,', '-f1', 'notes.md'])).filter(
      (arg) => arg.role === 'attached-value',
    );
    expect(glued.map((arg) => arg.value)).toEqual([',', '1']);
  });

  test.for<[string[], string[]]>([
    [['-rn', 'needle', '.'], ['.']],
    [['-r', '-m', '5', 'needle', '.'], ['.']],
    [['-r', '-A', '2', 'needle', '.'], ['.']],
    [['-r', '--include=*.md', 'needle', '.'], ['.']],
    [['-r', '--max-count', '3', 'needle', '.'], ['.']],
    [['-r', '-e', 'needle', '.'], ['.']],
    [['-rl', 'needle'], []],
    [['-rnC3', 'needle'], []],
    [['-r', '--include', '*.md', 'needle', 'docs'], ['docs']],
    [['-r', '--exclude', 'draft.md', 'needle', 'docs'], ['docs']],
    [['-r', '--exclude-dir', 'notes', 'needle', 'docs'], ['docs']],
    [['-nA1', 'needle', 'notes.md'], ['notes.md']],
    [['-nA', '1', 'needle', 'notes.md'], ['notes.md']],
    [['-inm5', 'needle', 'notes.md'], ['notes.md']],
    [['-ie', 'needle', 'notes.md'], ['notes.md']],
    [['-rieneedle', 'docs'], ['docs']],
  ])('grep %j searches the right paths for the right word', ([args, paths]) => {
    expect(pathArgs(stage(['grep', ...args]))).toEqual(paths);
    expect(grepSearch('grep', args).needles).toEqual(['needle']);
  });

  test.for([
    ['-inf', 'words.txt', 'notes.md'],
    ['-infwords.txt', 'notes.md'],
  ])('grep %j names both the pattern file and the searched page', (args) => {
    expect(pathArgs(stage(['grep', ...args]))).toEqual(['words.txt', 'notes.md']);
    expect(grepSearch('grep', args).needles).toBeUndefined();
  });
});
