import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { ListWidget } from '@/components/PropertyWidgets';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import {
  brainApiQuery,
  brainApiRoute,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { TagDialog } from './TagDialog';

let answer: Promise<Response>;

beforeEach(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
    brainApiRoute(input) === 'tags/documents' && brainApiQuery(input).get('name') === 'proj'
      ? answer
      : new Response(null, { status: 404 }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function pressTheTagInPageProperties() {
  renderWithI18n(
    <TooltipProvider>
      <ListWidget keyName="tags" value={['proj']} onCommit={() => {}} />
      <TagDialog />
    </TooltipProvider>,
  );
  await page.getByRole('button', { name: 'Open documents tagged #proj' }).click();
  return page.getByRole('dialog', { name: 'Documents tagged #proj' });
}

test('a tag in page properties lists the pages that have it, and a page in the list opens', async () => {
  const url = window.location.href;
  onTestFinished(() => window.history.replaceState(null, '', url));
  const held = Promise.withResolvers<Response>();
  answer = held.promise;

  const dialog = await pressTheTagInPageProperties();
  await expect.element(dialog.getByText('Loading')).toBeVisible();
  held.resolve(
    Response.json({
      items: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          path: 'alpha.md',
          title: 'Alpha title',
          matchingTags: ['proj'],
        },
        {
          id: '00000000-0000-4000-8000-000000000002',
          path: 'beta.mdx',
          title: 'beta',
          matchingTags: [],
        },
      ],
      truncated: false,
    }),
  );

  await expect
    .poll(() =>
      dialog
        .getByRole('listitem')
        .elements()
        .map((row) => row.textContent),
    )
    .toEqual(['Alpha titlealpha.md#proj', 'betabeta.mdx']);
  await dialog.getByRole('button', { name: /^beta/ }).click();

  await expect.poll(() => window.location.hash).toBe('#/beta.mdx');
  await expect.element(dialog).not.toBeInTheDocument();
});

test('a tag no other page has says so', async () => {
  answer = Promise.resolve(Response.json({ items: [], truncated: false }));
  const dialog = await pressTheTagInPageProperties();
  await expect.element(dialog.getByText('Only the current document uses #proj.')).toBeVisible();
});

test('a list of tagged pages that cannot be read says why', async () => {
  answer = Promise.resolve(publicApiError(403, 'FORBIDDEN', 'You cannot read this brain.'));
  const dialog = await pressTheTagInPageProperties();
  await expect.element(dialog.getByText('You cannot read this brain.')).toBeVisible();
});
