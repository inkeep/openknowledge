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
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { serveBrainQuestions } from './answer.ts';
import type { BrainQuestion } from './questions.ts';

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-real-path-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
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

describe('a person’s name in Git', () => {
  function gitSettings(text: string): void {
    const path = join(base, 'gitconfig');
    writeFileSync(path, text);
    vi.stubEnv('GIT_CONFIG_GLOBAL', path);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG', undefined);
    vi.stubEnv('GIT_CONFIG_COUNT', undefined);
    vi.stubEnv('GIT_CONFIG_PARAMETERS', undefined);
  }

  test.each([
    ['their name', '[user]\n\tname = Ana Ruiz\n', 'Ana Ruiz'],
    ['none when none is set', '[user]\n\temail = ana@example.com\n', null],
    ['none when it is empty', '[user]\n\tname = \n', null],
    ['none when it cannot be shown as a name', '[user]\n\tname = "Ana\\tRuiz"\n', null],
    ['none when Git cannot read its settings', '[user\n', null],
  ])('is answered as %s', async (_answer, settings, name) => {
    gitSettings(settings);

    expect(await ask({ kind: 'git-name' })).toEqual({ id: 1, answer: { name } });
  });

  test('is not the one of a repository the process was started for', async () => {
    gitSettings('[user]\n\tname = Ana Ruiz\n');
    const repository = join(base, 'repository');
    mkdirSync(join(repository, 'refs'), { recursive: true });
    mkdirSync(join(repository, 'objects'));
    writeFileSync(join(repository, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(repository, 'config'), '[user]\n\tname = Somebody Else\n');
    vi.stubEnv('GIT_DIR', repository);

    expect(await ask({ kind: 'git-name' })).toEqual({ id: 1, answer: { name: 'Ana Ruiz' } });
  });
});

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
