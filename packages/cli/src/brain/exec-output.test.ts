import { expect, test } from 'vitest';
import { printExecAnswer } from './exec-output.ts';

const raw = 'Café\t\x1b]52;c;test\x07\x1b[31m\x08\rnext\r\n\x00\x0b\x0c\x0e\x1f\x7f\x80\x9b\x9f\r';
const shown =
  'Café\t\\u001b]52;c;test\\u0007\\u001b[31m\\u0008\\u000dnext\r\n\\u0000\\u000b\\u000c\\u000e\\u001f\\u007f\\u0080\\u009b\\u009f\\u000d';

test('exec JSON keeps the original response on a terminal, where its diagnostics show controls', () => {
  const body = { stdout: raw, stderr: raw, wrote: [{ op: 'create', path: 'a\x07.md' }] };
  const out: string[] = [];
  const err: string[] = [];
  printExecAnswer(body, 'json', {
    outIsTty: true,
    errIsTty: true,
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  });
  expect(out.join('')).toBe(`${JSON.stringify(body, null, 2)}\n`);
  expect(err.join('')).toBe('Wrote 1 path: a\\u0007.md.\n');
});

test.each([
  { outIsTty: true, errIsTty: true, stdout: shown, stderr: shown },
  { outIsTty: true, errIsTty: false, stdout: shown, stderr: raw },
  { outIsTty: false, errIsTty: true, stdout: raw, stderr: shown },
  { outIsTty: false, errIsTty: false, stdout: raw, stderr: raw },
])(
  'exec displays controls per stream (stdout TTY $outIsTty, stderr TTY $errIsTty)',
  ({ outIsTty, errIsTty, stdout, stderr }) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = printExecAnswer(
      {
        stdout: raw,
        stderr: raw,
        exitCode: 7,
        filesRead: [{ path: 'file\x1b', localPath: 'copy\x08' }],
        wrote: [{ op: 'update', path: 'a\x07.md' }],
        warnings: [{ code: 'notice', detail: 'see\x1b]8;;link\x9c' }],
      },
      'text',
      { outIsTty, errIsTty, out: (text) => out.push(text), err: (text) => err.push(text) },
    );
    expect(code).toBe(7);
    expect(out.join('')).toBe(
      stdout +
        (outIsTty ? '\nSaved file\\u001b to copy\\u0008\n' : '\nSaved file\x1b to copy\x08\n'),
    );
    expect(err.join('')).toBe(
      stderr +
        (errIsTty
          ? '\nWrote 1 path: a\\u0007.md.\nnotice: see\\u001b]8;;link\\u009c\n'
          : '\nWrote 1 path: a\x07.md.\nnotice: see\x1b]8;;link\x9c\n'),
    );
  },
);
