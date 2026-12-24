import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import {
  cpuTimeGrowth,
  startWorkProfiler,
} from '../../../test-support/work-growth.vitest.test-helper.ts';
import {
  createAssetMoveRewriteContext,
  createWikiRenameContext,
  rewriteAssetLinksForMoves,
} from './managed-rename-rewrite.ts';
import { referenceRewriter } from './services/store-rename-references.ts';

const measuredSources = new Set(
  [
    './managed-rename-rewrite.ts',
    './rename-reference-sites.ts',
    '../../core/src/utils/wiki-link-resolve.ts',
    '../../core/src/utils/target-identity.ts',
  ].map((path) => new URL(path, import.meta.url).href),
);

const startProfiler = () => startWorkProfiler(Session, (url) => measuredSources.has(url));

const sizes = { small: 64, large: 256 };
const bound = (sizes.large / sizes.small) ** 1.5;
const page = { from: 'notes/page.md', to: 'notes/page.md' };

function numbered(count: number, name: (index: number) => string): string[] {
  return Array.from({ length: count }, (_, index) => name(index));
}

function moveAssets(markdown: string, moves: Record<string, string>, files: readonly string[]) {
  const context = createAssetMoveRewriteContext(new Map(Object.entries(moves)), files);
  return rewriteAssetLinksForMoves(markdown, page, context);
}

test('moving a file rewrites plain wiki links in proportion to the links plus the files', async () => {
  const measureWork = await startProfiler();
  const move = (size: number) => {
    const body = (moved: string) =>
      numbered(size, (index) => `[[Page ${index}]] [[${moved}]]\n`).join('');
    const files = ['assets/pic.png', ...numbered(size, (index) => `files/file-${index}.png`)];
    return measureWork(() => {
      const result = moveAssets(body('pic.png'), { 'assets/pic.png': 'assets/final.png' }, files);
      expect(result.markdown).toBe(body('final.png'));
      expect(result.rewrites).toBe(size);
    });
  };
  const small = await move(sizes.small);
  const large = await move(sizes.large);
  expect(large.work).toBeGreaterThan(small.work);
  expect(large.work / small.work).toBeLessThanOrEqual(bound);
});

test('renaming a page rewrites a linking page without reading the file list again', async () => {
  const measureWork = await startProfiler();
  const rename = (files: number) => {
    const rewrite = referenceRewriter(
      createWikiRenameContext(
        ['notes/old.md', 'notes/page.md'],
        new Map([['notes/old.md', 'notes/new.md']]),
      ),
      [],
      [],
      numbered(files, (index) => `files/file-${index}.png`),
    );
    return measureWork(() =>
      rewrite('[[old]] [[Missing]] ![[file-1.png]]\n', 'notes/page.md', 'notes/page.md'),
    );
  };
  await rename(1);
  const small = await rename(sizes.small);
  const large = await rename(sizes.large);
  for (const { result } of [small, large])
    expect(result).toEqual({
      markdown: '[[notes/new|old]] [[Missing]] ![[file-1.png]]\n',
      rewrites: 1,
    });
  expect(large.work).toBeLessThanOrEqual(small.work * 1.5);
});

test('a repeated cover key is rewritten in proportion to its rows', () => {
  const rows = { small: 25, large: 400 };
  const move = (count: number) => {
    const page = (cover: string) => `---\n${`cover: ${cover}\n`.repeat(count)}---\n# Trip\n`;
    const markdown = page('/img/a.png');
    const rewrite = () => moveAssets(markdown, { 'img/a.png': 'img/c.png' }, ['img/a.png']);
    expect(rewrite()).toMatchObject({ markdown: page('/img/c.png'), rewrites: count });
    return rewrite;
  };
  const step = rows.large / rows.small;
  const growth = cpuTimeGrowth(move(rows.small), move(rows.large), step);
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});

test('a file block is rewritten in proportion to its sources and targets', () => {
  const attributes = { small: 100, large: 1_600 };
  const move = (count: number) => {
    const block = (name: string) =>
      `<WikiEmbedFile ${numbered(count, (index) => `src="/${name}-${index}.pdf"`).join(' ')} ${numbered(
        count,
        (index) => `target="other-${index}.pdf"`,
      ).join(' ')} target="${name}-${count - 1}.pdf" />\n`;
    const moves = new Map(
      numbered(count, String).map((index) => [`old-${index}.pdf`, `new-${index}.pdf`]),
    );
    const context = createAssetMoveRewriteContext(moves, [...moves.keys()]);
    const markdown = block('old');
    const rewrite = () => rewriteAssetLinksForMoves(markdown, page, context);
    expect(rewrite()).toMatchObject({ markdown: block('new'), rewrites: count + 1 });
    return rewrite;
  };
  const step = attributes.large / attributes.small;
  const growth = cpuTimeGrowth(move(attributes.small), move(attributes.large), step);
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});
