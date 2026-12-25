import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import { leaveUnfinishedComment } from '@/comments/stored-comment-draft.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { unsentCommentsQuestion } from './sign-out-question.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

test('places Sessions between Profile details and Danger zone and keeps Profile selected', async () => {
  const shell = renderCloudWebAt('/~/account/profile', {});
  await shell.shownAt('/~/account/profile');
  await screen.findByRole('heading', { name: 'Danger zone' });
  expect(
    screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent),
  ).toEqual(['Profile details', 'Sessions', 'Danger zone']);
  expect(screen.getByRole('heading', { level: 1, name: 'Profile' })).toBeVisible();
  expect(await screen.findByRole('link', { name: 'Profile' })).toHaveAttribute(
    'aria-current',
    'page',
  );
});

const REFUSED = "You couldn't be signed out. Try again.";

async function signOutOnProfile() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  renderWithI18n(<BaseToaster />);
  const answer = Promise.withResolvers<Response>();
  const asked = Promise.withResolvers<void>();
  const signOutRequests = vi.fn(() => {
    asked.resolve();
    return answer.promise;
  });
  const shell = renderCloudWebAt(
    '/~/account/profile',
    {
      workspaces: [{ workspaceId: 'ws_acme', alias: 'acme', name: 'Acme' }],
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
    },
    (url) => (url.pathname === '/auth/sign-out' ? signOutRequests() : undefined),
  );
  await userEvent.click(
    await screen.findByRole('button', { name: 'Sign out Browser, this session' }),
  );
  await asked.promise;
  return {
    refuse: () => answer.resolve(new Response(null, { status: 503 })),
    signOutRequests,
    openAnotherPage: async () => {
      await act(() => shell.router.navigate({ to: '/~/account' }));
      await shell.shownAt('/~/account');
    },
    openWorkspace: async () => {
      await act(() => shell.router.navigate({ to: '/$workspace', params: { workspace: 'acme' } }));
      await shell.shownAt('/acme');
    },
  };
}

test('a refused sign-out is gone once another settings page opens, and signing out from the account menu asks', async () => {
  const { refuse, signOutRequests, openAnotherPage, openWorkspace } = await signOutOnProfile();
  refuse();
  await screen.findByRole('button', { name: 'Try again' });
  await leaveUnfinishedComment(SETTINGS_API_ACCOUNT.id);
  onTestFinished(() => purgeSignedOutCommentDrafts(SETTINGS_API_ACCOUNT.id));

  await openAnotherPage();

  await waitFor(() => expect(screen.queryByText(REFUSED)).toBeNull());
  await openWorkspace();
  await userEvent.click(await screen.findByRole('button', { name: /^Account menu for / }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  await expect.element(unsentCommentsQuestion()).toBeVisible();
  expect(signOutRequests).toHaveBeenCalledOnce();
});

test('a sign-out refused after its page is gone says so without a Try again', async () => {
  const { refuse, openAnotherPage } = await signOutOnProfile();
  await openAnotherPage();

  refuse();

  const notice = (await screen.findByText(REFUSED)).closest<HTMLElement>(
    '[data-slot="notice-card"]',
  );
  assert(notice, 'the refusal is shown in a notice');
  expect(within(notice).queryByRole('button', { name: 'Try again' })).toBeNull();
});
