import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import type { BrainKey } from '@inkeep/openknowledge-core/names';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { screen, waitFor, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { answerUnsentCommentsQuestion } from '@/cloud-web/sign-out-question.test-helper';
import { ShellSignOutQuestions } from '@/cloud-web/use-shell-sign-out';
import {
  listCommentDrafts,
  openCommentDraftSession,
  saveCommentDraft,
} from '@/comments/comment-draft-repository';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { catchPageNavigations, nextPageNavigation } from '@/lib/page-navigation.test-helper';
import {
  notePendingWriting,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
  signedInAccountUnacknowledgedWritingNames,
} from '@/lib/pending-brain-record';
import { isolateBroadcastChannels } from '@/test-utils/broadcast-channels.test-helper';
import { recordBusyStates } from '@/test-utils/busy-states.test-helper';
import { AccountSessionsSection } from './AccountSessionsSection';

function mountCurrentSession() {
  const routeTree = createRootRoute({
    component: () => (
      <ShellSignOutQuestions>
        <AccountSessionsSection accountId={SETTINGS_API_ACCOUNT.id} />
      </ShellSignOutQuestions>
    ),
  });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return mountSettingsSection(() => <RouterProvider router={router} />, {
    sessions: {
      nextCursor: null,
      items: [
        {
          kind: 'browser',
          id: 'this-browser',
          current: true,
          userAgent: null,
          createdAt: '2026-11-12T16:30:00.000Z',
          lastActiveAt: '2026-11-12T16:30:00.000Z',
          expiresAt: '2026-12-12T16:30:00.000Z',
        },
      ],
    },
  });
}

test('uses normal browser sign-out for this session, reports a refusal, then signs out and leaves', async () => {
  isolateBroadcastChannels();
  const { fake } = mountCurrentSession();
  const workspaceId = crypto.randomUUID();
  const otherAccount = `other-${crypto.randomUUID()}`;
  const scopeOf = (principalId: string) => ({
    backendId: location.origin,
    brainKey: workspaceId as BrainKey,
    principalId,
  });
  const bodies = async (principalId: string) =>
    (await listCommentDrafts(await openCommentDraftSession(scopeOf(principalId)))).map(
      (record) => record.value.body,
    );
  for (const principalId of [SETTINGS_API_ACCOUNT.id, otherAccount]) {
    await saveCommentDraft(
      await openCommentDraftSession(scopeOf(principalId)),
      {
        id: crypto.randomUUID(),
        kind: 'reply',
        docId: 'doc-id',
        threadId: 'thread',
        value: { body: `draft of ${principalId}`, mentions: [] },
      },
      null,
    );
  }
  const navigations = catchPageNavigations();
  const routed = globalThis.fetch;
  let succeeds = false;
  const firstAnswer = Promise.withResolvers<Response>();
  const signOutRequests: RequestInit[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/auth/sign-out')) return routed(input, init);
    signOutRequests.push(init ?? {});
    return succeeds ? Promise.resolve(Response.json({ success: true })) : firstAnswer.promise;
  });
  const action = await screen.findByRole('button', { name: 'Sign out Browser, this session' });
  await userEvent.tab();
  expect(document.activeElement).toBe(action);
  const states = recordBusyStates(action);
  await userEvent.keyboard('{Enter}');
  await answerUnsentCommentsQuestion('Sign out');
  await expect.element(page.elementLocator(action)).toHaveTextContent('Signing out');
  expect(states()).toEqual([
    { busy: 'true', disabled: 'true', label: 'Sign out' },
    { busy: 'false', disabled: 'false', label: 'Sign out' },
    { busy: 'true', disabled: 'true', label: 'Signing out' },
  ]);
  await waitFor(() => expect(document.activeElement).toBe(action));
  firstAnswer.resolve(Response.json({ success: false }));
  await screen.findByText("You couldn't be signed out. Try again.");
  expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  expect(navigations).toEqual([]);
  expect(document.activeElement).toBe(action);
  expect(await bodies(SETTINGS_API_ACCOUNT.id)).toEqual([`draft of ${SETTINGS_API_ACCOUNT.id}`]);
  expect(await bodies(otherAccount)).toEqual([`draft of ${otherAccount}`]);
  succeeds = true;
  await userEvent.click(action);
  const leaving = nextPageNavigation();
  await answerUnsentCommentsQuestion('Sign out');
  await leaving;
  expect(navigations.map(({ url }) => url)).toEqual([new URL('/', location.origin).href]);
  expect(await bodies(SETTINGS_API_ACCOUNT.id)).toEqual([]);
  expect(await bodies(otherAccount)).toEqual([`draft of ${otherAccount}`]);
  expect(signOutRequests.map(({ method }) => method)).toEqual(['POST', 'POST']);
  expect(fake.requests.some((request) => request.operation === 'me.sessions.end')).toBe(false);
});

test('asks before signing out with unacknowledged writing, allows staying, then signs out on confirmation', async () => {
  isolateBroadcastChannels();
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  const accountId = SETTINGS_API_ACCOUNT.id;
  onTestFinished(() => {
    resetPendingBrainsForTests();
    resetPageAccountForTests();
    meta.remove();
  });
  resetPageAccountForTests();
  bindPageAccount(accountId);
  recordAcceptedBrain(accountId, {
    brainId: 'brain-field-notes',
    workspaceId: 'w1',
    workspaceAlias: 'acme',
    alias: 'field-notes',
    name: 'Field notes',
    description: '',
    createdAt: 1000,
    audience: 'team',
  });
  notePendingWriting(accountId, 'brain-field-notes');
  expect(signedInAccountUnacknowledgedWritingNames()).toEqual(['Field notes']);
  mountCurrentSession();
  const navigations = catchPageNavigations();
  const routed = globalThis.fetch;
  const requests: string[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/auth/sign-out')) return routed(input, init);
    requests.push(String(input));
    return Promise.resolve(Response.json({ success: true }));
  });
  const action = await screen.findByRole('button', { name: 'Sign out Browser, this session' });
  await userEvent.click(action);
  const confirmation = await screen.findByRole('alertdialog', {
    name: 'Sign out before your writing reaches Field notes?',
  });
  expect(confirmation).toHaveAccessibleDescription(
    "Page edits that haven't reached a brain yet stay on this device, and are added the next time you sign in here and open the brain you wrote them in.",
  );
  expect(requests).toEqual([]);
  await userEvent.click(within(confirmation).getByRole('button', { name: 'Stay signed in' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(navigations).toEqual([]);
  expect(requests).toEqual([]);
  await userEvent.click(action);
  const confirmed = await screen.findByRole('alertdialog');
  const leaving = nextPageNavigation();
  await userEvent.click(within(confirmed).getByRole('button', { name: 'Sign out' }));
  await leaving;
  expect(navigations.map(({ url }) => url)).toEqual([new URL('/', location.origin).href]);
  expect(requests).toHaveLength(1);
});
