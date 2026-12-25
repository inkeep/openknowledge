import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { screen, waitFor } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { registerCommentDraftFlush } from '@/comments/comment-draft-lifecycle';
import { Button } from '@/components/ui/base-button';
import { subscribeAccountSignOut } from '@/lib/account-sign-out';
import { setControlPlaneLinks } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { cancelBrainSessionSignOut, registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { clients, installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { nextPageNavigation } from '@/lib/page-navigation.test-helper';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { useCloudWindowSignOut } from './useCloudWindowSignOut';

const CLOUD_SERVER =
  parseCloudServer('https://app.openknowledge.com') ?? expect.unreachable('the server parses');

function SignOut() {
  const signOut = useCloudWindowSignOut({ id: 'account-a' });
  return <Button onClick={() => signOut?.()}>Sign out</Button>;
}

function openCloudBrainMenu(save: () => Promise<void>, send: () => Promise<Response>) {
  installClients(createWebClients({ cloudServer: CLOUD_SERVER, onSignedIn: () => {} }));
  const previousUrl = location.href;
  history.replaceState(history.state, '', '/team/project/#/shared');
  switchBrainScope({ brainPath: '/team/project' });
  setControlPlaneLinks({ workspaceId: 'team', loginUrl: '/login', signOutUrl: '/auth/sign-out' });
  vi.stubGlobal('fetch', send);
  const stopSaving = registerBrainSessionRecovery({ save, resume: () => {} });
  const starts: string[] = [];
  const outcomes: boolean[] = [];
  const stopWatching = subscribeAccountSignOut((waitUntilSettled) => {
    starts.push('hears it start');
    void waitUntilSettled(60_000).then(({ signedOut }) => outcomes.push(signedOut));
  });
  const view = renderWithI18n(<SignOut />);
  onTestFinished(() => {
    stopWatching();
    view.unmount();
    stopSaving();
    cancelBrainSessionSignOut();
    switchBrainScope({ brainPath: null });
    vi.unstubAllGlobals();
    history.replaceState(history.state, '', previousUrl);
  });
  return { starts, outcomes };
}

test('tells other tabs at once, saves work, signs the browser out with one account request, then says it worked', async () => {
  const navigations = recordDocumentNavigations();
  const saved = Promise.withResolvers<void>();
  const send = vi.fn(async () => Response.json({ success: true }));
  const otherTab = openCloudBrainMenu(() => saved.promise, send);
  const reads: string[] = [];
  onTestFinished(clients().signals.subscribe((signal) => reads.push(signal)));

  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await expect
    .poll(() => otherTab.starts, { message: 'another open tab, when the sign-out starts' })
    .toEqual(['hears it start']);
  expect(send).not.toHaveBeenCalled();
  expect(reads).toEqual([]);

  saved.resolve();
  await waitFor(() => expect(navigations.urls()).toHaveLength(1));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    '/auth/sign-out',
    expect.objectContaining({ method: 'POST' }),
  );
  await expect
    .poll(() => reads, { message: 'what another open tab reads again, once it was answered' })
    .toEqual(['account']);
  await expect.poll(() => otherTab.outcomes, { message: 'whether it worked' }).toEqual([true]);
});

test('signs out although an open comment draft cannot be saved', async () => {
  const navigations = recordDocumentNavigations();
  openCloudBrainMenu(
    async () => {},
    async () => Response.json({ success: true }),
  );
  onTestFinished(
    registerCommentDraftFlush(async () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }),
  );

  const leaving = nextPageNavigation();
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));

  await leaving;
  expect(navigations.urls()).toHaveLength(1);
});

test.each([
  { failure: 'the service refuses it', save: async () => {} },
  {
    failure: 'the work cannot be saved',
    save: async () => {
      throw new Error('storage is full');
    },
  },
])('tells other tabs that a sign-out did not work when $failure', async ({ save }) => {
  const otherTab = openCloudBrainMenu(save, async () => new Response(null, { status: 503 }));

  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));

  await expect.poll(() => otherTab.outcomes).toEqual([false]);
});
