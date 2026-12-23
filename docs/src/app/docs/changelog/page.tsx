import { DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page';
import type { Metadata } from 'next';
import { ChangelogTimeline } from '@/components/changelog-timeline';
import { EMPTY_TIMELINE, getChangelogSource } from '@/lib/changelog-source';
import { CHANGELOG_ROUTE, ISOLATED, metaDescription, SITE_NAME, SITE_URL } from '@/lib/site';

export const dynamic = 'force-static';

const PAGE_TITLE = 'Changelog';
const PAGE_DESCRIPTION = `Release notes for ${SITE_NAME} v1 and later.`;
const RSS_ROUTE = `${CHANGELOG_ROUTE}/rss.xml`;

export const metadata: Metadata = {
  title: PAGE_TITLE,
  description: metaDescription(PAGE_DESCRIPTION),
  alternates: {
    canonical: `${SITE_URL}${CHANGELOG_ROUTE}`,
    types: {
      'application/rss+xml': `${SITE_URL}${RSS_ROUTE}`,
      'text/markdown': `${SITE_URL}${CHANGELOG_ROUTE}.md`,
    },
  },
  openGraph: {
    title: `${PAGE_TITLE} · ${SITE_NAME}`,
    description: metaDescription(PAGE_DESCRIPTION),
    url: `${SITE_URL}${CHANGELOG_ROUTE}`,
  },
};

export default async function ChangelogPage() {
  const source = await getChangelogSource();
  const releases = source.getPage([])?.data.releases ?? [];

  const toc = releases.map((release) => ({
    title: release.title,
    url: `#${release.tag}`,
    depth: 2,
  }));

  return (
    <DocsPage
      toc={toc}
      data-ok-toc={toc.length > 0 ? '' : undefined}
      tableOfContent={{ enabled: toc.length > 0, style: 'clerk' }}
      className="pb-12"
    >
      <DocsTitle>{PAGE_TITLE}</DocsTitle>
      {ISOLATED ? <p>{EMPTY_TIMELINE}</p> : <ChangelogTimeline releases={releases} />}
    </DocsPage>
  );
}
