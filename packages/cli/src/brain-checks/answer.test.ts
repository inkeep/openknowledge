import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { serveBrainQuestions } from './answer.ts';
import type { BrainQuestion } from './questions.ts';

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-real-path-')));
});

afterEach(() => {
  const locked = join(base, 'locked');
  if (existsSync(locked)) chmodSync(locked, 0o700);
  rmSync(base, { recursive: true, force: true });
});

const askRealPath = (path: string) => ask({ kind: 'real-path', path });

function ask(question: BrainQuestion): Promise<unknown> {
  return new Promise((resolve) => {
    let deliver: (message: unknown) => void = () => {};
    serveBrainQuestions(
      {
        send: (message) => resolve(message),
        on: (event: 'message' | 'disconnect', listener: (message?: unknown) => void) => {
          if (event === 'message') deliver = listener;
        },
      },
      undefined,
      () => {},
    );
    deliver({ id: 1, question });
  });
}

test('a folder that is gone is answered as having no real path', async () => {
  expect(await askRealPath(join(base, 'gone', 'notes'))).toEqual({ id: 1, answer: { path: null } });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder that cannot be read is left unanswered rather than reported as gone',
  async () => {
    const locked = join(base, 'locked');
    mkdirSync(join(locked, 'notes'), { recursive: true });
    chmodSync(locked, 0o000);

    expect(await askRealPath(join(locked, 'notes'))).toEqual({
      id: 1,
      failed: true,
      code: 'EACCES',
    });
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder is answered for by listing it, or the nearest folder there is; one that refuses to be listed, and a file, are answers too',
  async () => {
    const locked = join(base, 'locked');
    mkdirSync(locked, { mode: 0o000 });
    writeFileSync(join(base, 'a.md'), '# A\n');

    for (const [folder, listed] of [
      [base, true],
      [join(base, 'not', 'made', 'yet'), true],
      [locked, false],
      [join(base, 'a.md'), false],
    ] as const)
      expect(await ask({ kind: 'folder-answer', folder }), folder).toEqual({
        id: 1,
        answer: { listed },
      });
  },
);
