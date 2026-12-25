import { parse } from 'node:path';
import { expect, test, vi } from 'vitest';
import { resolveWriteTargetWithinFolder } from './folder-escape.ts';

const looks = vi.hoisted(() => ({ left: 20 }));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  realpathSync: (path: string) => {
    if (looks.left-- === 0) throw new Error(`Still climbing at ${path}`);
    throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${path}'`), {
      code: 'ENOENT',
    });
  },
}));

test('a write below a drive that has gone reports it missing instead of looking for it without end', () => {
  const drive = parse(process.cwd()).root;
  expect(() => resolveWriteTargetWithinFolder('note.md', drive)).toThrow(/^ENOENT/);
});
