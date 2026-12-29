import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { withTempDir } from '../test-support/temp-dir.test-helper.ts';
import { readJsoncOrError } from './read-jsonc.mjs';

test('reads JSONC comments and trailing commas without changing quoted text', () =>
  withTempDir('read-jsonc-', (dir) => {
    const file = join(dir, 'tsconfig.json');
    writeFileSync(
      file,
      '{\n // resolution\n "paths": ["http://x/y", /* inline */ "/*quoted*/", ",]",],\n}',
    );
    expect(readJsoncOrError(file)).toEqual({
      ok: true,
      value: { paths: ['http://x/y', '/*quoted*/', ',]'] },
    });
  }));

test('distinguishes a missing config from a broken one', () =>
  withTempDir('read-jsonc-', (dir) => {
    const file = join(dir, 'tsconfig.json');
    expect(readJsoncOrError(file)).toMatchObject({ ok: false, code: 'ENOENT' });
    writeFileSync(file, '{ "compilerOptions": ');
    expect(readJsoncOrError(file)).toMatchObject({ ok: false, code: 'EPARSE' });
  }));
