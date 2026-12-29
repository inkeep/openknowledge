import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Tooltip, TooltipProvider, TooltipTrigger } from '@/components/ui/base-tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { documentMetadata } from '@/test-utils/document-versions-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { CloudPagePreview } from './CloudPagePreview';
import { InternalDocPreviewCard, InternalDocPreviewTooltipContent } from './InternalDocPreviewCard';
import type { InternalDocPreview } from './internal-doc-preview.ts';

afterEach(() => {
  cleanup();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  vi.unstubAllGlobals();
});

function serveDocuments(documents: Readonly<Record<string, string>>): string[] {
  const origin = pageCloudServer();
  installClients(createWebClients({ cloudServer: origin, onSignedIn: () => {} }));
  bindPageAccount('reader');
  const beneath = globalThis.fetch;
  const reads: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url);
    if (!url.pathname.startsWith('/v1/')) return beneath(input, init);
    const path = url.searchParams.get('path') ?? '';
    reads.push(path);
    const content = documents[path];
    return content === undefined
      ? Response.json({ code: 'NOT_FOUND', message: 'Document not found' }, { status: 404 })
      : Response.json({
          document: {
            ...documentMetadata(path),
            id: generateResourceId('document'),
            title: 'Draft plan',
          },
          content,
          etag: '"sha256-1"',
        });
  });
  return reads;
}

function preview(path: string) {
  return (
    <TooltipProvider delay={0}>
      <CloudPagePreview href={`${pageCloudServer()}${path}`} />
    </TooltipProvider>
  );
}

test('a link to an mdx page reads that file once, by its exact path, and titles the card from the answer', async () => {
  const reads = serveDocuments({
    'notes/draft.mdx':
      '<!-- Check wording -->\n# Draft plan\n\nShip %%scheduling%% the beta first.',
  });
  renderWithI18n(preview('/studio/plans/~/notes/draft.mdx'));
  await expect.element(page.getByText('Draft plan', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Ship the beta first.', { exact: true })).toBeVisible();
  expect(reads).toEqual(['notes/draft.mdx']);
});

test('a link to a renamed heading says which heading is missing', async () => {
  serveDocuments({ 'draft.md': '# Draft plan\n\nBook the hall.\n\n## New dates' });
  renderWithI18n(preview('/studio/plans/~/draft.md#dates'));
  await expect.element(page.getByText('No headings match "dates"')).toBeVisible();
  expect(screen.queryByText('Book the hall.')).toBeNull();
});

test('the name of a missing heading without a space stays inside the tooltip', async () => {
  renderWithI18n(
    <TooltipProvider>
      <Tooltip open>
        <TooltipTrigger>Plan</TooltipTrigger>
        <InternalDocPreviewTooltipContent
          preview={{
            title: 'Draft plan',
            folderPath: null,
            lastEditedAt: null,
            missingHeading: 'release_dates_'.repeat(12),
          }}
        />
      </Tooltip>
    </TooltipProvider>,
  );
  const tooltip = page.getByRole('tooltip');
  await expect.element(tooltip).toBeVisible();
  expect(tooltip.element().scrollWidth).toBeLessThanOrEqual(tooltip.element().clientWidth);
});

test('a link naming a page without its extension reads only that literal path and shows no card', async () => {
  const reads = serveDocuments({ 'notes/draft.mdx': '# Draft plan\n\nShip the beta first.' });
  renderWithI18n(preview('/studio/plans/~/notes/draft'));
  await expect.poll(() => reads).toEqual(['notes/draft']);
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(page.getByText('Draft plan', { exact: true }).elements()).toHaveLength(0);
  expect(reads).toEqual(['notes/draft']);
});

test('a link to a Studio skill page reads its SKILL.md once, by its full path, and shows its card', async () => {
  const reads = serveDocuments({
    '.claude/skills/triage/SKILL.md': '# Draft plan\n\nSort new bugs by severity.',
  });
  renderWithI18n(preview('/studio/plans/~/skills/.claude/skills/triage/SKILL.md'));
  await expect.element(page.getByText('Draft plan', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Sort new bugs by severity.')).toBeVisible();
  expect(reads).toEqual(['.claude/skills/triage/SKILL.md']);
});

const fullPreview: InternalDocPreview = {
  documentPath: 'guides/install',
  title: 'Install guide',
  folderPath: 'guides',
  lastEditedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  tags: ['setup', 'onboarding'],
  backlinkCount: 2,
  excerpt: 'Install the CLI and run open-knowledge start to boot the server.',
};

function slot(container: HTMLElement, name: string): HTMLElement | null {
  return container.querySelector(`[data-slot="internal-doc-preview-${name}"]`);
}

test('the card of a page shows its title, folder, tags, excerpt, backlinks and age', () => {
  const { container } = renderWithI18n(<InternalDocPreviewCard preview={fullPreview} />);
  expect(screen.getByText('Install guide')).toBeVisible();
  expect(slot(container, 'folder')?.textContent).toContain('guides');
  expect(slot(container, 'tags')?.textContent).toBe('setuponboarding');
  expect(slot(container, 'excerpt')?.textContent).toContain('Install the CLI');
  expect(slot(container, 'meta')?.textContent).toContain('2 backlinks');
  expect(slot(container, 'meta')?.textContent).toContain('ago');
});

test('the card of a page leaves out what is not known, and says when a page is empty', () => {
  const { container, rerender } = renderWithI18n(
    <InternalDocPreviewCard
      preview={{
        title: 'Install guide',
        folderPath: null,
        lastEditedAt: new Date(0).toISOString(),
      }}
    />,
  );
  expect(screen.getByText('Install guide')).toBeVisible();
  for (const name of ['folder', 'tags', 'excerpt', 'empty'])
    expect(slot(container, name), name).toBeNull();
  expect(slot(container, 'meta')?.textContent ?? '').toBe('');

  rerender(
    <InternalDocPreviewCard
      preview={{ ...fullPreview, tags: [], excerpt: '', backlinkCount: 1 }}
    />,
  );
  expect(slot(container, 'tags')).toBeNull();
  expect(slot(container, 'excerpt')).toBeNull();
  expect(slot(container, 'empty')?.textContent).toContain('No excerpt');
  expect(slot(container, 'meta')?.textContent).toMatch(/1 backlink(?!s)/);
});
