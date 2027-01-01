import { expect, test } from 'vitest';
import { type PrintedOutput, printedOutput, shownPrintedOutput } from './printed-output';

type Update = Parameters<typeof printedOutput>[1];

function shownAfter(...updates: Update[]): string {
  const printed = updates.reduce<PrintedOutput | undefined>(printedOutput, undefined);
  return shownPrintedOutput({ content: [], diffs: [], printed });
}

const chunk = (data: string): Update => ({
  _meta: { terminal_output_delta: { data, terminal_id: 'c1' } },
});

const terminalOutput = (data: string): Update => ({
  _meta: { terminal_output: { data, terminal_id: 'c1' } },
});

test.for<{ sent: string; rawOutput: unknown; shown: string }>([
  { sent: 'plain text', rawOutput: 'three files', shown: 'three files' },
  {
    sent: 'text blocks',
    rawOutput: [
      { type: 'text', text: 'one' },
      { type: 'image', data: 'aGk=' },
    ],
    shown: 'one',
  },
  { sent: 'one output string', rawOutput: { output: 'three files' }, shown: 'three files' },
  {
    sent: 'separate output and error streams',
    rawOutput: { exitCode: 1, stdout: 'one', stderr: 'two' },
    shown: 'one\ntwo',
  },
  {
    sent: 'several forms of the same output',
    rawOutput: { stdout: 'one', stderr: 'two', formatted_output: 'one\ntwo' },
    shown: 'one\ntwo',
  },
  { sent: 'the text of a file', rawOutput: { content: 'three files' }, shown: 'three files' },
  {
    sent: 'the error of a tool server',
    rawOutput: { result: null, error: { message: 'not found' } },
    shown: 'not found',
  },
  { sent: 'an error string', rawOutput: { error: 'not found' }, shown: 'not found' },
  { sent: 'only a message', rawOutput: { message: 'not found' }, shown: 'not found' },
  {
    sent: 'a message beside the output',
    rawOutput: { message: 'done', stdout: 'one' },
    shown: 'one',
  },
  { sent: 'only an exit code', rawOutput: { exit_code: 0 }, shown: '' },
  {
    sent: 'only structured data',
    rawOutput: { result: { structuredContent: { a: 1 } } },
    shown: '',
  },
  {
    sent: 'the bytes of an image',
    rawOutput: { status: 'completed', revisedPrompt: null, result: 'iVBORw0KGgo=' },
    shown: '',
  },
  { sent: 'nothing', rawOutput: null, shown: '' },
])('$sent reported as the raw output shows its text or nothing', ({ rawOutput, shown }) => {
  expect(shownAfter({ rawOutput })).toBe(shown);
});

test('chunks sent under either terminal name read as one output', () => {
  expect(shownAfter(terminalOutput('one\n'), terminalOutput('two\n'))).toBe('one\ntwo\n');
});

test('output that an agent sends again as a moving window reads once', () => {
  const lines = Array.from({ length: 2600 }, (_, index) =>
    index > 1000 && index < 1900 ? 'waiting' : `line ${index}`,
  );
  const windowAfter = (count: number) =>
    count <= 2000
      ? `${lines.slice(0, count).join('\n')}\n`
      : lines.slice(count - 2000, count).join('\n');
  const snapshots = [1500, 1990, 2010, 2300, 2600].map(windowAfter);
  snapshots.push(`${snapshots.at(-1)}\n\n[Showing lines 601-2600 of 2600.]`);
  const updates = snapshots.map((next, index) => {
    const previous = snapshots[index - 1] ?? '';
    return terminalOutput(next.startsWith(previous) ? next.slice(previous.length) : next);
  });

  expect(shownAfter(...updates)).toBe(`${lines.join('\n')}\n\n[Showing lines 601-2600 of 2600.]`);
});

const block = Array.from({ length: 500 }, (_, index) => `line ${index}\n`).join('');

test.for<{ repeat: string; updates: Update[]; shown: string }>([
  {
    repeat: 'dots and equal lines from an agent that sends windows',
    updates: ['.', '.', '.\n', 'same line\n', 'same line\n'].map(terminalOutput),
    shown: '...\nsame line\nsame line\n',
  },
  {
    repeat: 'a long block from an agent that sends only what is new',
    updates: [chunk(block), chunk(block)],
    shown: block + block,
  },
])('a command that prints the same again shows it again: $repeat', ({ updates, shown }) => {
  expect(shownAfter(...updates)).toBe(shown);
});

test('an update that carries no output keeps what was already printed', () => {
  expect(shownAfter(chunk('one\n'), { rawOutput: { formatted_output: '', exit_code: 0 } })).toBe(
    'one\n',
  );
});

test('colors and redrawn progress read as a terminal would leave them', () => {
  expect(shownAfter(chunk('\u001b[3'), chunk('2mok\u001b[0m\n10%\r'), chunk('100%\n'))).toBe(
    'ok\n100%\n',
  );
});

test('long output keeps its end and says that the start was trimmed', () => {
  const shown = shownAfter(chunk('first line\n'), chunk('x'.repeat(100_000)), chunk('\nlast line'));
  expect(shown).toMatch(/^… earlier output trimmed\nx/);
  expect(shown).toMatch(/x\nlast line$/);
  expect(shown.length).toBeLessThan(100_000);
});

const wideTail = '界'.repeat(63_999);

test.for<{ sent: string; updates: Update[] }>([
  {
    sent: 'in one report',
    updates: [{ rawOutput: { formatted_output: `z🌍${wideTail}` } }],
  },
  { sent: 'in chunks', updates: [chunk('z🌍'), chunk(wideTail)] },
])('trimming long output sent $sent never leaves half a character', ({ updates }) => {
  expect(shownAfter(...updates)).toBe(`… earlier output trimmed\n${wideTail}`);
});
