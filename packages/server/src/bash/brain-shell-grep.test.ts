import { describe, expect, test } from 'vitest';
import { runBrainCommand } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';

const allLines = 'Request\nrequest\nbar\na.b\nx*y\na|b\nother\nfoobar\nbarfoo\n';

async function run(command: string, signal: AbortSignal) {
  const result = await runBrainCommand({
    store: memoryStore({
      'patterns.txt': allLines,
      'expressions.txt': 'Request\nbar\n',
      'zero-width.txt': 'foo\n',
      'adjacent-zero-width.txt': 'afoo\nar\n',
    }),
    command,
    signal,
  });
  expect(result).toMatchObject({ refusal: undefined, changes: { wrote: [] } });
  return result;
}

describe('grep pattern alternatives', () => {
  test.for<[string, string, number]>([
    ['-c -e Request -e dominance', '1\n', 0],
    ['-c -e dominance -e Request', '1\n', 0],
    ['-n -e Request -e bar', '1:Request\n3:bar\n8:foobar\n9:barfoo\n', 0],
    ["-F -e 'a.b' -e 'x*y' -e 'a|b'", 'a.b\nx*y\na|b\n', 0],
    ['-x -e Request -e bar', 'Request\nbar\n', 0],
    ["-e '^Request$' -e '^bar$'", 'Request\nbar\n', 0],
    ["-P -o -e 'Re\\Kquest' -e 'ba\\Kr'", 'quest\nr\nr\nr\n', 0],
    ["-P -e '(?<word>Request)' -e '(?<word>bar)'", 'Request\nbar\nfoobar\nbarfoo\n', 0],
    ['-o -e foo -e bar', 'bar\nfoo\nbar\nbar\nfoo\n', 0],
    ['-o -e foo -e foobar', 'foobar\nfoo\n', 0],
    ['-o -e foobar -e foo', 'foobar\nfoo\n', 0],
    ['-w -e Request -e bar', 'Request\nbar\n', 0],
    ["-c -e '^' -e missing", '9\n', 0],
    ["-q -e '' -e missing", '', 0],
    ['-E -x -e Request -e bar', 'Request\nbar\n', 0],
    ['-F -x -e Request -e bar', 'Request\nbar\n', 0],
    ['-i -x -e Request -e bar', 'Request\nrequest\nbar\n', 0],
    ['-v -x -e Request -e bar', 'request\na.b\nx*y\na|b\nother\nfoobar\nbarfoo\n', 0],
    ['-q -e Request -e dominance', '', 0],
    ['-q -e missing -e dominance', '', 1],
    ['-c -e missing -e dominance', '0\n', 1],
    ['-e missing -e dominance', '', 1],
    ["-e Request -e ''", allLines, 0],
  ])('OR-combines patterns for grep %s', async ([flags, stdout, exitCode], { signal }) => {
    const result = await run(`grep ${flags} patterns.txt`, signal);
    expect(result).toMatchObject({ stdout, stderr: '', exitCode });
  });

  test('prints the -o matches of each of two identical lines', async ({ signal }) => {
    const result = await run("printf 'foo\\nfoo\\n' | grep -o -e foo -e bar", signal);
    expect(result).toMatchObject({ stdout: 'foo\nfoo\n', stderr: '', exitCode: 0 });
  });

  test.for<[string, string]>([
    ["-x 'Request\nbar'", 'Request\nbar\n'],
    ["-x -e 'Request\nbar'", 'Request\nbar\n'],
    ["-x -e 'Request\nbar' -e dominance", 'Request\nbar\n'],
    ["-e 'missing\n'", allLines],
  ])(
    'splits newline-separated pattern operands for grep %s',
    async ([patterns, stdout], { signal }) => {
      const result = await run(`grep ${patterns} patterns.txt`, signal);
      expect(result).toMatchObject({ stdout, stderr: '', exitCode: 0 });
    },
  );

  test.for(["-e '\\(' -e '\\)'", "-e '^\\(a\\)\\1$'", "-e '^\\(a\\)\\1$' -e '^\\(b\\)\\1$'"])(
    'rejects invalid or unsupported individual patterns for grep %s',
    async (flags, { signal }) => {
      const result = await run(`grep ${flags} patterns.txt`, signal);
      expect(result).toMatchObject({ stdout: '', exitCode: 2 });
      expect(result.stderr).toContain('grep: invalid regular expression:');
    },
  );

  test.for(["-e foo -e '\\('", "-e '\\(' -e foo"])(
    'names only the invalid pattern for grep %s',
    async (flags, { signal }) => {
      const result = await run(`grep ${flags} patterns.txt`, signal);
      expect(result).toMatchObject({
        stdout: '',
        stderr: 'grep: invalid regular expression: \\(\n',
        exitCode: 2,
      });
    },
  );

  test.for<[string, string]>([
    ["-o -e '' -e foo", 'foo\n'],
    ["-o -e foo -e 'q*'", 'foo\n'],
    ["-o -e 'x*' -e foo", 'foo\n'],
    ["-Eo -e 'a?' -e foo", 'foo\n'],
    ["-o -e '' -e ''", ''],
    ["-o -e '$' -e '$'", ''],
    ["-o -e '^' -e '^'", ''],
  ])('finishes a zero-width global scan for grep %s', async ([flags, stdout], { signal }) => {
    const result = await run(`grep ${flags} zero-width.txt`, signal);
    expect(result).toMatchObject({ stdout, stderr: '', exitCode: 0 });
  });

  test.for<[string, string]>([
    ["-o -e 'x*' -e foo -e r", 'foo\nr\n'],
    ["-o -e foo -e r -e 'x*'", 'foo\nr\n'],
    ["-o -e '^' -e foo -e r", 'foo\nr\n'],
    ["-i -o -e 'x*' -e FOO -e R", 'foo\nr\n'],
    ["-P -o -e 'x*' -e 'f\\Koo' -e r", 'oo\nr\n'],
  ])(
    'keeps a match that follows an empty match for grep %s',
    async ([flags, stdout], { signal }) => {
      const result = await run(`grep ${flags} adjacent-zero-width.txt`, signal);
      expect(result).toMatchObject({ stdout, stderr: '', exitCode: 0 });
    },
  );

  test('keeps a match that follows an empty match when -o prints context', async ({ signal }) => {
    const result = await run("grep -o -A1 -e 'x*' -e foo -e r adjacent-zero-width.txt", signal);
    expect(result).toMatchObject({ stderr: '', exitCode: 0 });
    expect(result.stdout.split('\n').filter((line) => line !== '')).toEqual(['foo', 'r']);
  });

  test.for(["-e foo -e 'q*' zero-width.txt", "-e 'x*' -e foo -e r adjacent-zero-width.txt"])(
    'finishes counting matches that can be empty for grep -co %s',
    async (operands, { signal }) => {
      const result = await run(`grep -co ${operands}`, signal);
      expect(result).toMatchObject({
        stdout: expect.stringMatching(/^[1-9]\d*\n$/),
        stderr: '',
        exitCode: 0,
      });
    },
  );

  test('matches every pattern from piped input', async ({ signal }) => {
    const result = await run('cat patterns.txt | grep -x -e Request -e bar', signal);
    expect(result).toMatchObject({ stdout: 'Request\nbar\n', stderr: '', exitCode: 0 });
  });

  test('keeps file operands before explicit patterns (-e or -f)', async ({ signal }) => {
    const expected = { stdout: 'Request\nbar\n', stderr: '', exitCode: 0 };
    expect(await run('grep patterns.txt -x -e Request -e bar', signal)).toMatchObject(expected);
    expect(await run('grep patterns.txt -x -f expressions.txt', signal)).toMatchObject(expected);
  });
});
