import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveExistingNativeAncestor } from './directory-root.ts';

describe('resolveExistingNativeAncestor', () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'ok-directory-root-'));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('returns the native spelling of an existing directory reached through a link', () => {
    const target = join(scratch, 'target');
    mkdirSync(target);
    const link = join(scratch, 'link');
    symlinkSync(target, link, 'dir');

    expect(resolveExistingNativeAncestor(link)).toEqual({
      ancestor: realpathSync.native(target),
      missingSegments: [],
    });
  });

  it('resolves the existing ancestor through an alias while retaining the absent tail separately', () => {
    const target = join(scratch, 'target');
    mkdirSync(target);
    const alias = join(scratch, 'alias');
    symlinkSync(target, alias, 'junction');
    expect(resolveExistingNativeAncestor(join(alias, 'new', 'note.md'))).toEqual({
      ancestor: realpathSync.native(target),
      missingSegments: ['new', 'note.md'],
    });
  });

  it('propagates cycles so membership and authoritative callers can apply their own error contracts', () => {
    const loop = join(scratch, 'loop');
    symlinkSync(loop, loop, 'dir');
    expect(() => resolveExistingNativeAncestor(join(loop, 'note.md'))).toThrow();
  });

  it('retains the trailing segment when its parent is a file', () => {
    const file = join(scratch, 'not-a-directory');
    writeFileSync(file, '');

    expect(resolveExistingNativeAncestor(join(file, 'sub'))).toEqual({
      ancestor: realpathSync.native(file),
      missingSegments: ['sub'],
    });
  });
});
