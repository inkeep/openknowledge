import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { loader, type MetaData, type StaticSource } from 'fumadocs-core/source';
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { loadStableReleases, type Release, releaseSchema } from '@/lib/releases';
import { CHANGELOG_TIMELINE_LIMIT, ISOLATED, metaDescription, SITE_NAME } from '@/lib/site';

export interface ChangelogPageData {
  title: string;
  releases: Release[];
}

export type ChangelogSource = Awaited<ReturnType<typeof getChangelogSource>>;

export const EMPTY_TIMELINE = 'No v1 release notes to show yet.';

const FIRST_TIMELINE_MAJOR = 1;

function onTimeline(release: Release): boolean {
  const major = /^v(\d+)\./.exec(release.tag)?.[1];
  return major !== undefined && Number(major) >= FIRST_TIMELINE_MAJOR;
}

let cachedSource: ReturnType<typeof buildChangelogSource> | undefined;

export function getChangelogSource() {
  cachedSource ??= buildChangelogSource();
  return cachedSource;
}

const SNAPSHOT_POLL_MS = 50;

function claim(path: string): boolean {
  try {
    closeSync(openSync(path, 'wx'));
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false;
    throw error;
  }
}

function publish(path: string, contents: string) {
  const draft = `${path}.${randomUUID()}`;
  writeFileSync(draft, contents);
  renameSync(draft, path);
}

async function readPublished(snapshot: string, failure: string): Promise<Release[]> {
  for (;;) {
    if (existsSync(snapshot)) {
      return releaseSchema.array().parse(JSON.parse(readFileSync(snapshot, 'utf8')));
    }
    if (existsSync(failure)) throw new Error(readFileSync(failure, 'utf8'));
    await setTimeout(SNAPSHOT_POLL_MS);
  }
}

async function releasesForBuild(): Promise<Release[]> {
  if (process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD) return loadStableReleases();

  const dir = join(process.cwd(), '.next');
  const snapshot = join(dir, 'changelog.json');
  const failure = join(dir, 'changelog.failed');
  if (!claim(join(dir, 'changelog.claim'))) return readPublished(snapshot, failure);
  try {
    const releases = await loadStableReleases();
    publish(snapshot, JSON.stringify(releases));
    return releases;
  } catch (error) {
    publish(failure, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

async function buildChangelogSource() {
  const releases = ISOLATED ? [] : await releasesForBuild();
  return loader({ baseUrl: '/docs/changelog', source: buildChangelogSourceFiles(releases) });
}

export function buildChangelogSourceFiles(
  releases: Release[],
): StaticSource<{ pageData: ChangelogPageData; metaData: MetaData }> {
  return {
    files: [
      {
        type: 'page',
        path: 'index.mdx',
        slugs: [],
        data: {
          title: 'Changelog',
          releases: releases.filter(onTimeline).slice(0, CHANGELOG_TIMELINE_LIMIT),
        },
      },
      ...releases.map((release) => ({
        type: 'page' as const,
        path: `${release.tag}.mdx`,
        slugs: [release.tag],
        data: { title: release.title, releases: [release] },
      })),
    ],
  };
}

export function getReleasePages(source: ChangelogSource) {
  return source.getPages().filter((page) => page.slugs.length === 1);
}

export function formatReleaseDate(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(ms);
}

export const CHANGELOG_CARD = {
  title: `Changelog · ${SITE_NAME}`,
  description: metaDescription(`Release notes for ${SITE_NAME} v1 and later.`),
};

export function releaseCard({ title, tag, publishedAt }: Release) {
  const date = formatReleaseDate(publishedAt);
  return {
    title: `${title} · ${SITE_NAME} Changelog`,
    description: metaDescription(
      `Release notes for ${SITE_NAME} ${tag}${date ? `, published ${date}` : ''}.`,
    ),
  };
}
