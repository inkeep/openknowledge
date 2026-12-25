import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { unified } from 'unified';
import { expect, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { cpuTimeGrowth } from '../../../../../test-support/work-growth.vitest.test-helper.ts';
import { buildDocPathResolver, remarkDocPathLinks } from './doc-path-links';

const resolver = buildDocPathResolver({
  workspace: { contentDir: '/Users/tester/brain', pathSeparator: '/' },
  documentIndex: documentIndexOf(new Set([storedDocumentPath('notes/a.md')]), true),
});

test.each([
  ['address starts', ':a:/'],
  ['page names in addresses', 'C:/a.md#1/'],
  ['letters without an address', 'abcd'],
])('a long run of %s keeps the work of finding page links subquadratic', (_, piece) => {
  const read = (pieces: number) => {
    const text = { type: 'text', value: piece.repeat(pieces) };
    const tree = { type: 'root', children: [text] };
    const run = () =>
      unified()
        .use([remarkDocPathLinks(resolver)])
        .runSync(tree);
    expect(run()).toEqual({ type: 'root', children: [text] });
    return run;
  };
  expect(cpuTimeGrowth(read(1_000), read(8_000), 8)).toBeLessThanOrEqual(8 ** 1.5);
});
