import { expect, test, vi } from 'vitest';
import { withStubbedPlatform } from './platform-stub.test-helper.ts';

const looks = vi.hoisted(() => ({ left: 0 }));

vi.mock(
  'node:path',
  async (importOriginal) => (await importOriginal<typeof import('node:path')>()).win32,
);

vi.mock('./directory-root.ts', () => ({
  resolveExistingNativeAncestor: (path: string) => ({
    ancestor: path === '\\\\server\\notes\\' ? '\\\\server\\notes' : path,
    missingSegments: [],
  }),
}));

vi.mock('./fs/find-brain-root.ts', () => ({
  isProjectRoot: (folder: string) => {
    if (looks.left-- === 0) throw new Error(`Still climbing at ${folder}`);
    return folder === '\\\\server\\notes\\team';
  },
}));

test('a file at the top of a network share is in scope, and one in a brain below the top is not', async () => {
  await withStubbedPlatform('win32', async () => {
    const { assertBrainContentScope, NestedBrainScopeError } = await import(
      './brain-content-scope.ts'
    );
    const top = '\\\\server\\notes\\';

    looks.left = 10;
    expect(() => assertBrainContentScope(`${top}photo.png`, top)).not.toThrow();
    looks.left = 10;
    expect(() => assertBrainContentScope(`${top}team\\photo.png`, top)).toThrow(
      NestedBrainScopeError,
    );
  });
});
