import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { subscribeAccountSignOut } from '@/lib/account-sign-out';
import { setControlPlaneLinks } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { cancelBrainSessionSignOut, registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { clients, installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { useCloudWindowSignOut } from './useCloudWindowSignOut';

const CLOUD_SERVER = parseCloudServer('https://app.openknowledge.com');
if (CLOUD_SERVER === undefined) throw new Error('the fixture server was refused');

function SignOut() {
  const signOut = useCloudWindowSignOut({ id: 'account-a' });
  return <Button onClick={() => signOut?.()}>Sign out</Button>;
}
test('tells other tabs at once, saves work, then signs the browser out with one account request', async () => {
  installClients(
    createWebClients({
      cloudServer: CLOUD_SERVER,
      onSignedIn: () => {},
    }),
  );
  const previousUrl = location.href;
  history.replaceState(history.state, '', '/team/project/#/shared');
  switchBrainScope({ brainPath: '/team/project' });
  setControlPlaneLinks({
    workspaceId: 'team',
    loginUrl: '/login',
    signOutUrl: '/auth/sign-out',
  });
  const navigations = recordDocumentNavigations();
  const saved = Promise.withResolvers<void>();
  const stop = registerBrainSessionRecovery({ save: () => saved.promise, resume: () => {} });
  const send = vi.fn(async () => Response.json({ success: true }));
  vi.stubGlobal('fetch', send);
  const otherTab: string[] = [];
  const stopWatchingStart = subscribeAccountSignOut(() => otherTab.push('hears it start'));
  const stopWatchingEnd = clients().signals.subscribe((signal) =>
    otherTab.push(`reads its ${signal} again`),
  );
  const view = renderWithI18n(<SignOut />);
  try {
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await expect
      .poll(() => otherTab, { message: 'another open tab, when the sign-out starts' })
      .toEqual(['hears it start']);
    expect(send).not.toHaveBeenCalled();
    saved.resolve();
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      '/auth/sign-out',
      expect.objectContaining({ method: 'POST' }),
    );
    await expect
      .poll(() => otherTab, { message: 'another open tab, once the account request was answered' })
      .toEqual(['hears it start', 'reads its account again']);
  } finally {
    stopWatchingStart();
    stopWatchingEnd();
    view.unmount();
    stop();
    cancelBrainSessionSignOut();
    switchBrainScope({ brainPath: null });
    vi.unstubAllGlobals();
    history.replaceState(history.state, '', previousUrl);
  }
});
