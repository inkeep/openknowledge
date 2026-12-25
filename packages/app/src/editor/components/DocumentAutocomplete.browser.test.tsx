import type { Query } from '@tanstack/react-query';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import {
  brainApiQuery,
  brainApiRoute,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { DocumentAutocomplete } from './DocumentAutocomplete';

const pageList = vi.hoisted(() => ({ value: null as unknown }));

vi.mock(import('@/components/PageListContext'), async (importOriginal) => ({
  ...(await importOriginal()),
  useOptionalPageList: () => pageList.value as never,
}));

const SOURCE = '<MirrorSource name="plans">\n\nStarter is free.\n\n</MirrorSource>\n';
const pages = new Map<string, string | null>();
let searches: number;
let reads: string[];
let searchIsDown: boolean;
let answerRead: ((path: string) => Promise<void>) | undefined;
let answerSearch: Promise<void> | undefined;

beforeEach(() => {
  setBrowserBrainId('brain-1');
  searches = 0;
  reads = [];
  searchIsDown = false;
  answerRead = undefined;
  answerSearch = undefined;
  pages.clear();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    if (brainApiRoute(input) === 'search') {
      searches += 1;
      await answerSearch;
      if (searchIsDown) return publicApiError(500, 'INTERNAL_SERVER_ERROR', 'The search is down.');
      return Response.json({
        items: [...pages.keys()].map((path) => ({
          id: `id-${path}`,
          kind: 'document',
          path,
          title: path,
          snippet: null,
        })),
      });
    }
    const path = brainApiQuery(input).get('path') ?? '';
    reads.push(path);
    await answerRead?.(path);
    const content = pages.get(path);
    return content == null
      ? publicApiError(403, 'FORBIDDEN', 'This page cannot be read.')
      : Response.json({ content, document: { id: `id-${path}`, path } });
  });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
});

const isSearch = ({ meta }: Query) => meta?.diagnostic === 'mirror-source-files';

async function openSrc() {
  pageList.value = pageListDouble({ pages: new Set(pages.keys()) });
  const view = renderWithI18n(<DocumentAutocomplete id="prop-src" value="" onChange={() => {}} />);
  await userEvent.click(page.getByRole('combobox'));
  return view;
}

function offered(): string[] {
  return page
    .getByRole('option')
    .elements()
    .map((option) => [...pages.keys()].find((path) => option.textContent?.includes(path)) ?? '');
}

test('Src offers the pages that hold a Mirror Source, and a page it cannot read', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  pages.set('pricing.md', SOURCE);
  pages.set('notes.md', 'A MirrorSource block owns shared text.\n');
  pages.set('example.md', `\`\`\`mdx\n${SOURCE}\`\`\`\n`);
  pages.set('locked.md', null);

  await openSrc();

  await expect.poll(offered).toEqual(['pricing.md', 'locked.md']);
});

test('Src checks four pages at a time, only those its list can show, and offers none before its check', async () => {
  const MENTIONS = 20;
  const LISTED = 50;
  const paths = Array.from({ length: 90 }, (_, index) => `page-${index + 10}.md`);
  for (const [index, path] of paths.entries())
    pages.set(path, index < MENTIONS ? 'A MirrorSource block owns shared text.\n' : SOURCE);
  const held: (() => void)[] = [];
  answerRead = () => new Promise((resolve) => held.push(resolve));

  pageList.value = pageListDouble({ pages: new Set(paths) });
  renderWithI18n(<DocumentAutocomplete id="prop-src" value="" onChange={() => {}} />);
  await expect.poll(() => searches).toBe(1);
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(reads).toEqual([]);

  const src = page.getByRole('combobox');
  await userEvent.click(src);
  await expect.element(page.getByText('Loading paths…')).toBeVisible();
  const sought = MENTIONS + LISTED + 1;
  for (let answered = 0; answered < sought; answered += 1) {
    await expect.poll(() => held.length).toBe(Math.min(4, sought - answered));
    expect(reads).toHaveLength(Math.min(answered + 4, sought));
    held.shift()?.();
  }
  await expect.poll(offered).toEqual(paths.slice(MENTIONS, MENTIONS + LISTED));
  expect(reads.toSorted()).toEqual(paths.slice(0, sought));

  await userEvent.fill(src, 'page-99');
  await expect.poll(() => held.length).toBe(1);
  expect(offered()).toEqual([]);
  await expect.element(page.getByText('Loading paths…')).toBeVisible();
  held.shift()?.();
  await expect.poll(offered).toEqual(['page-99.md']);
  await userEvent.fill(src, '');
  await expect.poll(offered).toHaveLength(LISTED);
  expect(reads).toHaveLength(sought + 1);
});

test('Src reads a found page once while it is open, and again when it opens anew', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  pages.set('pricing.md', SOURCE);
  pages.set('notes.md', 'A MirrorSource block owns shared text.\n');
  const view = await openSrc();
  await expect.poll(offered).toEqual(['pricing.md']);
  expect(reads.toSorted()).toEqual(['notes.md', 'pricing.md']);

  const searchAgain = () => act(() => queryClient.refetchQueries({ predicate: isSearch }));
  searchIsDown = true;
  await searchAgain();
  await expect.poll(offered).toEqual(['pricing.md', 'notes.md']);
  searchIsDown = false;
  await searchAgain();
  await expect.poll(offered).toEqual(['pricing.md']);
  expect(searches).toBe(3);

  queryClient.getQueryCache().onFocus();
  expect(queryClient.isFetching()).toBe(0);
  expect(reads).toHaveLength(2);

  view.unmount();
  await expect
    .poll(() => queryClient.getQueryCache().findAll({ predicate: (query) => !isSearch(query) }))
    .toEqual([]);
  pages.set('notes.md', SOURCE);
  await openSrc();
  await expect.poll(offered).toEqual(['pricing.md', 'notes.md']);
});

test('Src keeps offering its pages while a failed search, or a failed read of a page, is repeated', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  pages.set('pricing.md', SOURCE);
  pages.set('locked.md', null);
  const repeatUnanswered = (isRepeated: (query: Query) => boolean) =>
    act(async () => {
      void queryClient.refetchQueries({ predicate: isRepeated });
      await new Promise((resolve) => setTimeout(resolve));
    });
  searchIsDown = true;
  await openSrc();
  await expect.poll(offered).toEqual(['pricing.md', 'locked.md']);

  const search = Promise.withResolvers<void>();
  answerSearch = search.promise;
  await repeatUnanswered(isSearch);
  expect(offered()).toEqual(['pricing.md', 'locked.md']);
  searchIsDown = false;
  search.resolve();
  await expect.poll(() => reads.toSorted()).toEqual(['locked.md', 'pricing.md']);
  await expect.poll(() => queryClient.isFetching()).toBe(0);

  const read = Promise.withResolvers<void>();
  answerRead = () => read.promise;
  await repeatUnanswered(({ state }) => state.status === 'error');
  expect(offered()).toEqual(['pricing.md', 'locked.md']);
  read.resolve();
});
