import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { changelogMarkdown } from '@/lib/changelog-markdown';
import { getChangelogSource } from '@/lib/changelog-source';
import { getLLMText } from '@/lib/get-llm-text';
import { markdownResponse } from '@/lib/markdown-response';
import { pageSlugsFromMarkdownRoute } from '@/lib/markdown-routes';
import { absoluteSiteUrl, ISOLATED, SITE_URL } from '@/lib/site';
import { source } from '@/lib/source';

export const dynamic = 'force-static';

const NOT_FOUND_BODY = `# 404 Not Found

No OpenKnowledge documentation page exists at this URL.

Find the ${ISOLATED ? 'docs' : 'docs and changelog'} at <${SITE_URL}/llms.txt>.
`;

function missingPage() {
  return markdownResponse(NOT_FOUND_BODY, { status: 404 });
}

interface RouteProps {
  params: Promise<{ slug: string[] }>;
}

export async function GET(_request: Request, props: RouteProps) {
  const { slug } = await props.params;
  if (slug[0] === 'changelog') {
    if (
      process.env.NODE_ENV === 'production' &&
      process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD
    ) {
      return missingPage();
    }
    const changelog = await getChangelogSource();
    const page = changelog.getPage(slug.slice(1));
    if (!page) return missingPage();
    return markdownResponse(changelogMarkdown(page), { canonicalUrl: absoluteSiteUrl(page.url) });
  }
  const page = source.getPage(pageSlugsFromMarkdownRoute(slug));
  if (!page) return missingPage();

  return markdownResponse(await getLLMText(page), {
    canonicalUrl: absoluteSiteUrl(page.url),
  });
}

export async function generateStaticParams() {
  const docs = [...source.generateParams(), { slug: ['index'] }];
  if (process.env.NODE_ENV === 'development') return docs;
  const changelog = await getChangelogSource();
  return [...docs, ...changelog.getPages().map(({ slugs }) => ({ slug: ['changelog', ...slugs] }))];
}
