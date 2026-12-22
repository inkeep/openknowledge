import { expect, test, vi } from 'vitest';
import { resolveFederated } from './resolve.ts';

test.each([
  { options: undefined, fresh: false },
  { options: { fresh: true }, fresh: true },
])(
  'a qualified selector takes the direct route without listing or consulting a conflicting pin (options $options)',
  async ({ options, fresh }) => {
    const target = { id: 'cloud:acme/notes', scope: 'acme', name: 'notes' };
    const brains = {
      list: vi.fn(async () => []),
      current: vi.fn(async () => ({ id: 'other', scope: 'projects', name: 'other' })),
      qualified: vi.fn(async () => ({ ok: true as const, project: target })),
      call: vi.fn(async () => ({ content: [] })),
    };
    expect(await resolveFederated(brains, 'acme/notes', options)).toEqual({
      ok: true,
      project: target,
    });
    expect(brains.qualified).toHaveBeenCalledWith('acme/notes', { fresh });
    expect(brains.list).not.toHaveBeenCalled();
    expect(brains.current).not.toHaveBeenCalled();
  },
);

test('a short name needs the full catalog but an ID or qualified name does not', async () => {
  const project = { id: 'specific', scope: 'acme', name: 'notes' };
  const brains = {
    page: async () => ({ projects: [project], nextCursor: 'more' }),
    list: async () => [],
    call: vi.fn(),
  };
  expect(await resolveFederated(brains, 'notes')).toMatchObject({
    ok: false,
    error: { code: 'ambiguous-brain' },
  });
  for (const selector of ['acme/notes', 'specific'])
    expect(await resolveFederated(brains, selector)).toMatchObject({ ok: true, project });
});
