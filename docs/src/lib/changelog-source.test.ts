import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { describe, expect, test, vi } from 'vitest';
import { buildChangelogSourceFiles } from './changelog-source.ts';
import { ALLOW_PARTIAL_CHANGELOG, type Release } from './releases.ts';
import { CHANGELOG_TIMELINE_LIMIT } from './site.ts';

function note(tag: string): Release {
  return {
    tag,
    title: tag,
    publishedAt: '2026-07-01T00:00:00Z',
    bodyMarkdown: tag,
    bodyHtml: `<p>${tag}</p>`,
    htmlUrl: `https://github.com/inkeep/openknowledge/releases/tag/${tag}`,
  };
}

type Files = ReturnType<typeof buildChangelogSourceFiles>['files'];
type PageFile = Extract<Files[number], { type: 'page' }>;

const isPage = (f: Files[number]): f is PageFile => f.type === 'page';

function releasePages(files: Files): PageFile[] {
  return files.filter(isPage).filter((f) => f.slugs?.length === 1);
}

function indexPage(files: Files): PageFile | undefined {
  return files.filter(isPage).find((f) => f.slugs?.length === 0);
}

describe('buildChangelogSourceFiles', () => {
  test('caps the index timeline but emits a page for every release', () => {
    const releases = Array.from({ length: CHANGELOG_TIMELINE_LIMIT + 12 }, (_, i) =>
      note(`v1.${i}.0`),
    );
    const { files } = buildChangelogSourceFiles(releases);

    expect(indexPage(files)?.data.releases).toHaveLength(CHANGELOG_TIMELINE_LIMIT);
    expect(releasePages(files)).toHaveLength(releases.length);
  });

  test('shows the NEWEST releases on the timeline (fetch is already newest-first)', () => {
    const releases = Array.from({ length: CHANGELOG_TIMELINE_LIMIT + 5 }, (_, i) =>
      note(`v1.${i}.0`),
    );
    const shown = indexPage(buildChangelogSourceFiles(releases).files)?.data.releases ?? [];
    expect(shown[0]?.tag).toBe('v1.0.0');
    expect(shown.at(-1)?.tag).toBe(`v1.${CHANGELOG_TIMELINE_LIMIT - 1}.0`);
  });

  test('does not cap when there are fewer releases than the limit', () => {
    const releases = [note('v1.1.0'), note('v1.0.0')];
    const { files } = buildChangelogSourceFiles(releases);
    expect(indexPage(files)?.data.releases).toHaveLength(2);
    expect(releasePages(files)).toHaveLength(2);
  });

  test('the timeline and feed list only v1 and later, while every v0 release keeps its own page', () => {
    const releases = [note('v2.0.0'), note('v1.0.0'), note('v0.89.23'), note('v0.9.0')];
    const { files } = buildChangelogSourceFiles(releases);

    expect(indexPage(files)?.data.releases.map((release) => release.tag)).toEqual([
      'v2.0.0',
      'v1.0.0',
    ]);
    expect(releasePages(files).map((page) => page.slugs?.[0])).toEqual([
      'v2.0.0',
      'v1.0.0',
      'v0.89.23',
      'v0.9.0',
    ]);
  });

  test('before the first v1 stable the timeline is empty', () => {
    const { files } = buildChangelogSourceFiles([note('v0.89.23')]);
    expect(indexPage(files)?.data.releases).toEqual([]);
    expect(releasePages(files)).toHaveLength(1);
  });
});

function buildWorkers({ onTestFinished }: { onTestFinished: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-'));
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    rmSync(dir, { recursive: true });
  });
  mkdirSync(join(dir, 'docs/.next'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'cli'), { recursive: true });
  writeFileSync(join(dir, 'packages', 'cli', 'CHANGELOG.md'), '## 0.4.0\n\nFrozen.');
  vi.spyOn(process, 'cwd').mockReturnValue(join(dir, 'docs'));
  vi.stubEnv('NEXT_PHASE', PHASE_PRODUCTION_BUILD);
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv(ALLOW_PARTIAL_CHANGELOG, undefined);
  return async () => {
    vi.resetModules();
    return (await import('./changelog-source.ts')).getChangelogSource;
  };
}

const rateLimited = () => new Response(null, { status: 429 });

test('a worker that would be rate-limited uses the notes another worker of the same build read', async ({
  onTestFinished,
}) => {
  const worker = buildWorkers({ onTestFinished });
  const [first, second, reader] = [await worker(), await worker(), await worker()];
  const pending = Promise.withResolvers<Response>();
  const requests = vi.fn(async () => rateLimited()).mockReturnValueOnce(pending.promise);
  vi.stubGlobal('fetch', requests);
  const loads = [first(), second()];
  await vi.waitFor(() => expect(requests).toHaveBeenCalled());
  pending.resolve(
    Response.json([
      {
        tag_name: 'v1.0.0',
        body: 'Notes for v1.0.0.\n<!-- ok-notes-source: stable-tag-tree -->',
      },
      { tag_name: 'v0.4.0', published_at: '2026-07-01T00:00:00Z', body: 'Before the marker.' },
      { tag_name: 'v0.4.0-beta.0', prerelease: true, created_at: '2026-06-01T00:00:00Z' },
    ]),
  );
  for (const source of [...(await Promise.all(loads)), await reader()]) {
    expect(source.getPage([])?.data.releases.map((r) => r.tag)).toEqual(['v1.0.0']);
    expect(source.getPage(['v1.0.0'])?.data.releases[0].bodyMarkdown).toBe('Notes for v1.0.0.');
    expect(source.getPage(['v0.4.0'])?.data.releases[0].bodyHtml).toContain('Frozen.');
  }
  expect(requests).toHaveBeenCalledTimes(1);
});

test('when the one read of a production build fails, every worker fails with its reason', async ({
  onTestFinished,
}) => {
  const worker = buildWorkers({ onTestFinished });
  const [first, second] = [await worker(), await worker()];
  const requests = vi.fn(async () => rateLimited());
  vi.stubGlobal('fetch', requests);
  const results = await Promise.allSettled([first(), second()]);
  for (const result of results) {
    expect(result.status).toBe('rejected');
    expect(String((result as PromiseRejectedResult).reason)).toContain('rate-limited (HTTP 429)');
  }
  expect(requests).toHaveBeenCalledTimes(1);
});
