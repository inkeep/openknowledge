import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { panelBesideText } from '@/components/panel-beside-text';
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

test('the Comments panel explains a failed download, lets you retry and loads on reconnect', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const nextFailure = () =>
    new Promise<void>((failed) => {
      logged.mockImplementation((message) => {
        if (message === '[comments] the Comments panel failed to load') failed();
      });
    });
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
  const panelCode = '/src/comments/V1CommentsPanel.tsx';
  await commands.servePathBytes({
    pathname: panelCode,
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

  const retry = page.getByRole('button', { name: 'Try again' });
  const offlineAlert =
    'Comments could not load because this device is offline. Try again once it is back online.';
  online.mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  await expect.element(page.getByRole('alert')).toHaveTextContent(offlineAlert);
  const failedOnReconnect = nextFailure();
  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  await failedOnReconnect;

  online.mockReturnValue(false);
  const failedOffline = nextFailure();
  await retry.click();
  await failedOffline;
  await expect.element(page.getByRole('alert')).toHaveTextContent(offlineAlert);
  const failedOfflineAgain = nextFailure();
  await retry.click();
  await failedOfflineAgain;
  await expect.element(page.getByRole('alert')).toHaveTextContent(offlineAlert);

  expect(panelBesideText(document.activeElement)).toBe('comments');

  await commands.servePathBytes({
    pathname: panelCode,
    contentType: 'text/javascript',
    body: { pending: true },
  });
  screen.getByRole('button', { name: 'Try again' }).focus();
  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  const thisDoc = await screen.findByRole('button', { name: 'This doc' });
  expect(panelBesideText(document.activeElement)).toBe('comments');
  await expect.poll(() => commands.servedPathsRequested()).toContain(panelCode);
  thisDoc.focus();
  const failedWhileLoading = nextFailure();
  await commands.stopServingPathBytes();
  await failedWhileLoading;
  await expect.element(page.getByRole('alert')).toBeVisible();
  expect(thisDoc.isConnected).toBe(false);
  expect(panelBesideText(document.activeElement)).toBe('comments');

  online.mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  await expect.element(page.getByRole('alert')).toHaveTextContent(offlineAlert);
  screen.getByRole('button', { name: 'Try again' }).focus();
  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));

  expect(
    await screen.findByText('No comments yet. Select text in the document to add one.'),
  ).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(panelBesideText(document.activeElement)).toBe('comments');
  expect(screen.getByText('The rest of the app')).toBeTruthy();
});
