import { Session } from 'node:inspector/promises';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { createPage, drain, fx, mirrorAll, useQueueFixture } from './queue.test-helper.ts';
import { readWhenLinkTablesReady } from './readiness.ts';
import { linkTablesReader } from './reads.ts';

const measuredSources = new Set(
  [
    './reads.ts',
    '../../../server/src/link-graph-index.ts',
    '../../../core/src/constants/cc1.ts',
  ].map((path) => new URL(path, import.meta.url).href),
);

useQueueFixture();

const skill = storedDocumentPath('.agents/skills/demo/SKILL.md');
const reference = (index: number) =>
  storedDocumentPath(`.agents/skills/demo/references/guide-${index}.md`);

test('reading every page of a skill takes work in proportion to its pages', async () => {
  const measureWork = await startWorkProfiler(Session, (url) => measuredSources.has(url));
  const pages = [skill];
  await createPage(skill, '# Demo\n');
  const measured = async (references: number) => {
    for (let index = pages.length - 1; index < references; index++) {
      await createPage(reference(index), '# Guide\n');
      pages.push(reference(index));
    }
    await mirrorAll();
    await drain();
    const backlinks = await measureWork(() =>
      readWhenLinkTablesReady(fx.db, (tx) => linkTablesReader(tx, 'brain').backlinkCounts(pages)),
    );
    const orphans = await measureWork(() =>
      readWhenLinkTablesReady(fx.db, (tx) =>
        linkTablesReader(tx, 'brain').orphanCountChunk('both', 0),
      ),
    );
    expect(backlinks.result).toEqual(
      Object.fromEntries(pages.map((path) => [path, path === skill ? references : 1])),
    );
    expect(orphans.result).toMatchObject({ count: 0, done: true });
    return { backlinks: backlinks.work, orphans: orphans.work };
  };
  const sizes = { small: 24, large: 192 };
  const small = await measured(sizes.small);
  const large = await measured(sizes.large);
  const bound = (sizes.large / sizes.small) ** 1.5;
  expect(large.backlinks).toBeGreaterThan(small.backlinks);
  expect(large.orphans).toBeGreaterThan(small.orphans);
  expect.soft(large.backlinks / small.backlinks).toBeLessThanOrEqual(bound);
  expect.soft(large.orphans / small.orphans).toBeLessThanOrEqual(bound);
});
