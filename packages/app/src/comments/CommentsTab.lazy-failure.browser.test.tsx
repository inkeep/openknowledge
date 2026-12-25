import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => {
  const context = {
    activeProvider: { configuration: { name: 'notes' } },
    principal: { id: 'me' },
    principalState: { kind: 'known', principal: { id: 'me' } },
    recycleDocument: vi.fn(),
  };
  return {
    ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
    useDocumentContext: () => context,
    useOptionalDocumentContext: () => context,
  };
});
vi.mock('./document-id', () => ({ useCommentDocumentId: () => 'doc-1' }));

import { CommentsTab } from './CommentsTab';
import { setCommentsAvailable } from './provider';

afterEach(() => {
  cleanup();
  setCommentsAvailable(false);
});

test('the Comments panel is busy while its code downloads; when that fails it says why inside the panel, and Try again downloads it once the connection is back', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')) === 'GET' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      '/v1/brains/local/comments'
      ? Promise.resolve(
          Response.json({
            items: [],
            nextCursor: null,
          } satisfies PublicApiOutputs['brains']['comments']['list']),
        )
      : beneath(input, init),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await commands.servePathBytes({
    pathname: '/src/comments/V1CommentsPanel.tsx',
    status: 404,
    contentType: 'text/plain',
    body: 'Not Found',
  });
  onTestFinished(() => commands.stopServingPathBytes());
  setCommentsAvailable(true);

  renderWithI18n(
    <AppErrorBoundary>
      <p>The rest of the app</p>
      <CommentsTab documentPath="notes" />
    </AppErrorBoundary>,
  );
  expect(screen.getByRole('region', { name: 'Comments' }).getAttribute('aria-busy')).toBe('true');

  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent(
      'Comments could not load. The connection may have dropped, or a newer version of OpenKnowledge may have been deployed since this tab opened.',
    );
  expect(screen.getByText('The rest of the app')).toBeTruthy();

  online.mockReturnValue(false);
  await page.getByRole('button', { name: 'Try again' }).click();

  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent(
      'Comments could not load because this device is offline. Try again once it is back online.',
    );

  online.mockReturnValue(true);
  await commands.stopServingPathBytes();
  await page.getByRole('button', { name: 'Try again' }).click();

  expect(
    await screen.findByText('No comments yet. Select text in the document to add one.'),
  ).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(screen.getByText('The rest of the app')).toBeTruthy();
});
