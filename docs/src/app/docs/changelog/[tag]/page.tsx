import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page';
import { ArrowLeft } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { formatReleaseDate, getChangelogSource, getReleasePages } from '@/lib/changelog-source';
import { CHANGELOG_ROUTE, metaDescription, SITE_NAME, SITE_URL } from '@/lib/site';

export const dynamic = 'force-static';
export const dynamicParams = false;

export async function generateStaticParams() {
  const source = await getChangelogSource();
  return getReleasePages(source).map((page) => ({ tag: page.slugs[0] }));
}

export async function generateMetadata(
  props: PageProps<'/docs/changelog/[tag]'>,
): Promise<Metadata> {
  const { tag } = await props.params;
  const source = await getChangelogSource();
  const release = source.getPage([tag])?.data.releases[0];
  if (!release) notFound();

  const url = `${CHANGELOG_ROUTE}/${tag}`;
  const description = metaDescription(
    `Release notes for ${SITE_NAME} ${release.tag}${
      release.publishedAt ? `, published ${formatReleaseDate(release.publishedAt)}` : ''
    }.`,
  );

  return {
    title: `${release.title} · Changelog`,
    description,
    alternates: {
      canonical: `${SITE_URL}${url}`,
      types: { 'text/markdown': `${SITE_URL}${url}.md` },
    },
    openGraph: {
      type: 'article',
      siteName: SITE_NAME,
      title: `${release.title} · ${SITE_NAME} Changelog`,
      description,
      url: `${SITE_URL}${url}`,
    },
  };
}

export default async function ReleasePage(props: PageProps<'/docs/changelog/[tag]'>) {
  const { tag } = await props.params;
  const source = await getChangelogSource();
  const release = source.getPage([tag])?.data.releases[0];
  if (!release) notFound();

  const date = formatReleaseDate(release.publishedAt);

  return (
    <DocsPage className="pb-12" tableOfContent={{ enabled: false }}>
      <Link
        href={CHANGELOG_ROUTE}
        className="mb-4 inline-flex items-center gap-1.5 text-sm font-medium text-fd-muted-foreground no-underline transition-colors hover:text-fd-primary"
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
        Changelog
      </Link>
      <DocsTitle>{release.title}</DocsTitle>
      {date ? <DocsDescription>{`Released ${date}.`}</DocsDescription> : null}
      <DocsBody>
        <h2 className="sr-only">Release notes</h2>
        {release.bodyHtml ? (
          // oxlint-disable-next-line react/no-danger -- trusted maintainer-authored release notes, rendered at build time
          <div dangerouslySetInnerHTML={{ __html: release.bodyHtml }} />
        ) : (
          <p>No notes for this release.</p>
        )}
        <p>
          <a href={release.htmlUrl} target="_blank" rel="noreferrer">
            View {release.tag} on GitHub
          </a>
        </p>
      </DocsBody>
    </DocsPage>
  );
}
