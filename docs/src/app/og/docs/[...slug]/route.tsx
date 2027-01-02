import { notFound } from 'next/navigation';
import { ImageResponse } from 'next/og';
import {
  CHANGELOG_CARD,
  getChangelogSource,
  getReleasePages,
  releaseCard,
} from '@/lib/changelog-source';
import { isOffVercelCi } from '@/lib/off-vercel-ci';
import {
  DocPageCard,
  dmSansFontsArg,
  loadDmSans,
  OG_CONTENT_TYPE,
  OG_RESPONSE_HEADERS,
  OG_SIZE,
} from '@/lib/og-card';
import { source } from '@/lib/source';

export const dynamic = 'force-static';
export const dynamicParams = false;

interface RouteProps {
  params: Promise<{ slug: string[] }>;
}

async function cardOf(slug: string[]) {
  const page = source.getPage(slug);
  if (page) return page.data;
  const [section, tag] = slug;
  if (section !== 'changelog') return undefined;
  if (tag === undefined) return CHANGELOG_CARD;
  const release = (await getChangelogSource()).getPage([tag])?.data.releases[0];
  return release && releaseCard(release);
}

export async function GET(_request: Request, props: RouteProps) {
  const { slug } = await props.params;
  const card = await cardOf(slug);
  if (!card) notFound();

  const fonts = await loadDmSans();
  return new ImageResponse(<DocPageCard title={card.title} description={card.description} />, {
    ...OG_SIZE,
    fonts: dmSansFontsArg(fonts),
    headers: { ...OG_RESPONSE_HEADERS, 'Content-Type': OG_CONTENT_TYPE },
  });
}

export async function generateStaticParams() {
  const pages = [...source.generateParams(), { slug: ['changelog'] }];
  if (isOffVercelCi()) return pages;
  const releases = getReleasePages(await getChangelogSource());
  return [...pages, ...releases.map((page) => ({ slug: ['changelog', page.slugs[0]] }))];
}
