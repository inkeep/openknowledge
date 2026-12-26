import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
} from '@/components/header-banner-toast.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient, queryClient } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window.test-helper';
import { UnsavedSignInBanner, UnsavedSignInBannerProvider } from './UnsavedSignInBanner';

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;
const KEYCHAIN_NOTICE =
  'Your sign-in is not saved yet. Unlock the Keychain and OpenKnowledge will try saving it again. If OpenKnowledge stops before saving it, you may need to sign in at the next launch.';

function openMainWindow(saved: () => boolean) {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { platform: 'darwin' },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(window, 'okDesktop');
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs }));
  endpoint.answerLocal('account.get', async () => {
    return {
      kind: 'signed_in',
      cloudOrigin: CLOUD_SERVER,
      accountId: 'usr_ada',
      email: null,
      saved: saved(),
    };
  });
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  const mainWindow = (mode: 'visible' | 'hidden') => (
    <QueryClientProvider client={queries}>
      <BannerToaster />
      <Activity mode={mode}>
        <UnsavedSignInBannerProvider>
          <UnsavedSignInBanner />
        </UnsavedSignInBannerProvider>
      </Activity>
    </QueryClientProvider>
  );
  const { rerender } = renderWithI18n(mainWindow('visible'));
  return {
    endpoint,
    queries,
    hideAndShowAgain: async () => {
      rerender(mainWindow('hidden'));
      rerender(mainWindow('visible'));
      await settleBannerToasts();
    },
  };
}

afterEach(closeBannerToasts);

test('a sign-in this computer could not save shows the Keychain notice as a warning toast that stays until it is closed', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { hideAndShowAgain } = openMainWindow(() => false);

  const banner = await vi.waitFor(async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    return screen.getByTestId('unsaved-sign-in-banner');
  });
  expect(banner.dataset.type).toBe('warning');
  expect(banner.textContent).toBe(KEYCHAIN_NOTICE);

  vi.advanceTimersByTime(60_000);
  expect(screen.getByTestId('unsaved-sign-in-banner').textContent).toBe(KEYCHAIN_NOTICE);

  vi.useRealTimers();
  await userEvent.click(closeToastButton(banner));

  await waitFor(() => expect(screen.queryByTestId('unsaved-sign-in-banner')).toBeNull());
  await hideAndShowAgain();
  expect(screen.queryByTestId('unsaved-sign-in-banner')).toBeNull();

  await closeBannerToasts();
  openMainWindow(() => false);
  await expect
    .element(page.getByTestId('unsaved-sign-in-banner'))
    .toHaveTextContent(KEYCHAIN_NOTICE);
});

test.for([
  { when: 'this computer says its account changed', event: 'account' },
  { when: 'the event stream comes back after a drop', event: 'resync' },
] as const)('a sign-in saved later takes the notice away when $when', async ({ event }) => {
  let saved = false;
  const { endpoint } = openMainWindow(() => saved);
  await expect.poll(() => screen.queryByText(KEYCHAIN_NOTICE)).not.toBeNull();
  await expect.poll(() => endpoint.connections.map(({ state }) => state)).toEqual(['open']);

  saved = true;
  if (event === 'account') endpoint.sendEvent('account');
  else endpoint.dropEvents();

  await expect.element(page.getByText(KEYCHAIN_NOTICE)).not.toBeInTheDocument();
});

test('a dismissed notice returns when the sign-in becomes unsaved again', async () => {
  let saved = false;
  const { endpoint, queries } = openMainWindow(() => saved);
  const notice = page.getByTestId('unsaved-sign-in-banner');
  await expect.element(notice).toHaveTextContent(KEYCHAIN_NOTICE);
  await expect.poll(() => endpoint.connections.map(({ state }) => state)).toEqual(['open']);
  await notice.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(notice).not.toBeInTheDocument();

  saved = true;
  endpoint.sendEvent('account');
  await expect
    .poll(() => queries.getQueryData([DEVICE_ROOT, 'local-account']))
    .toMatchObject({ saved: true });
  await act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)));

  saved = false;
  endpoint.sendEvent('account');
  await expect.element(notice).toHaveTextContent(KEYCHAIN_NOTICE);
});

async function openThroughDoorway() {
  const brainId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const landing = Promise.withResolvers<void>();
  let landingRequested = false;
  onTestFinished(() => localStorage.clear());
  onTestFinished(() => landing.resolve());
  onTestFinished(() => queryClient.clear());
  const brainServer = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(brainServer);
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brainServer);
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_in',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
        accountId: SETTINGS_API_ACCOUNT.id,
        email: SETTINGS_API_ACCOUNT.email,
        saved: false,
      }));
      endpoint.answerCloud('workspaces.list', async () => {
        landingRequested = true;
        await landing.promise;
        return { items: [], nextCursor: null };
      });
      endpoint.answerLocal('brains.list', () => ({
        items: [
          {
            id: brainId,
            name: 'Field notes',
            description: '',
            lastOpenedAt: '2026-11-09T09:00:00.000Z',
            createdAt: null,
            folder: '/Users/ada/Documents/Field notes',
            availability: { kind: 'available' },
          },
        ],
        nextCursor: null,
      }));
    },
  });
  const notice = page.getByTestId('unsaved-sign-in-banner');
  await expect.element(notice).toHaveTextContent(KEYCHAIN_NOTICE);
  await expect.poll(() => landingRequested).toBe(true);
  expect(desktop.router.state.location.pathname).toBe('/');
  return {
    notice,
    showBrain: async () => {
      landing.resolve();
      await desktop.shownAt(`/this-device/${brainId}/`);
      await expect.element(page.getByRole('treeitem', { name: 'note.md' })).toBeVisible();
      await settleBannerToasts();
    },
  };
}

test('closing the sign-in notice while the window opens keeps it closed in the brain', async () => {
  const { notice, showBrain } = await openThroughDoorway();
  await notice.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(notice).not.toBeInTheDocument();

  await showBrain();

  expect(notice.query()).not.toBeInTheDocument();
});

test('an open sign-in notice stays visible as the window opens the brain', async () => {
  const { notice, showBrain } = await openThroughDoorway();
  await showBrain();
  await expect.element(notice).toHaveTextContent(KEYCHAIN_NOTICE);
});
