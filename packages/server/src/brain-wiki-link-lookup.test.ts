import { createTargetNamespace, resolveWikiLinkTargetPath } from '@inkeep/openknowledge-core';
import { expect, test, vi } from 'vitest';
import { buildBrainWikiLinkLookup } from './brain-wiki-link-lookup.ts';

test.each([
  ['CAFE.md', ['z/Café.md', 'a/Café.mdx', 'b/Cafe\u0301.MD'], 'b/Cafe\u0301.MD'],
  ['team/guide.md', ['TEAM/GUIDE.mdx', 'Team/Guide.MD'], 'Team/Guide.MD'],
  ['  Plan.md  ', ['a/plan.mdx', 'b/Plan .md'], 'b/Plan .md'],
  ['Plan.md.mdx', ['a/Plan.md.md', 'b/Plan.md.mdx'], 'b/Plan.md.mdx'],
  ['team/plan.mdx', ['team/plan.md', 'team/plan.mdx'], 'team/plan.mdx'],
  ['team/plan.md', ['team/plan.mdx', 'other/plan.md'], undefined],
  ['missing.md', [], undefined],
  ['team.md', ['Team Index.mdx', 'team /Index.md'], 'team /Index.md'],
] satisfies Array<[string, string[], string | undefined]>)(
  '%j resolves to the same page across inventory orders and bare sets of %j',
  (target, pages, expected) => {
    expect(resolveWikiLinkTargetPath(target, new Set(pages))).toBe(expected);
    expect(resolveWikiLinkTargetPath(target, buildBrainWikiLinkLookup(pages))).toBe(expected);
    expect(resolveWikiLinkTargetPath(target, buildBrainWikiLinkLookup(pages.toReversed()))).toBe(
      expected,
    );
  },
);

test('an extension conflict resolves from its candidates without rescanning the inventory', () => {
  const pages = createTargetNamespace('document', [
    'a/Plan.mdx',
    'b/Plan.md',
    'Team/Guide.md',
    'team/guide.mdx',
  ]);
  const lookup = buildBrainWikiLinkLookup(pages);
  const scan = vi.spyOn(pages, Symbol.iterator);
  expect(resolveWikiLinkTargetPath('Plan.md', lookup)).toBe('b/Plan.md');
  expect(resolveWikiLinkTargetPath('TEAM/GUIDE.mdx', lookup)).toBe('team/guide.mdx');
  expect(scan).not.toHaveBeenCalled();
  expect([...lookup.pages]).toHaveLength(4);
  expect(scan).toHaveBeenCalledOnce();
});
