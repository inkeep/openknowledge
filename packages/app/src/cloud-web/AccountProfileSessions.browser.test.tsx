import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { registerCommentDraftFlush } from '@/comments/comment-draft-lifecycle';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import {
  leaveUnfinishedComment,
  unfinishedComments,
} from '@/comments/stored-comment-draft.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { requestArrivalFocus } from './brain-switch';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  answerUnsentCommentsQuestion,
  unsentCommentsQuestion,
} from './sign-out-question.test-helper';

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

async function startSignOutOnProfile() {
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
  const button = await screen.findByRole('button', { name: 'Sign out Browser, this session' });
  await userEvent.click(button);
  return {
    asked: asked.promise,
    refuse: () => answer.resolve(new Response(null, { status: 503 })),
    signOutRequests,
    openAnotherPage: async () => {
      await act(() => shell.router.navigate({ to: '/~/account/appearance' }));
      await shell.shownAt('/~/account/appearance');
    },
    openWorkspace: async () => {
      await act(() => shell.router.navigate({ to: '/$workspace', params: { workspace: 'acme' } }));
      await shell.shownAt('/acme');
    },
  };
}

async function signOutOnProfile() {
  const attempt = await startSignOutOnProfile();
  await attempt.asked;
  return attempt;
}

function holdDraftCheck() {
  const schedule = globalThis.setTimeout;
  const deadline = Promise.withResolvers<() => void>();
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    handler: TimerHandler,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms !== 1500 || typeof handler !== 'function') return schedule(handler, ms, ...args);
    deadline.resolve(() => handler(...args));
    return schedule(() => {}, 0);
  }) as typeof setTimeout);
  onTestFinished(() => timer.mockRestore());
  const flush = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  onTestFinished(
    registerCommentDraftFlush(() => {
      checking.resolve();
      return flush.promise;
    }),
  );
  onTestFinished(() => flush.resolve());
  return { checking: checking.promise, finish: flush.resolve, expire: deadline.promise };
}

test.each(['draft', 'empty', 'timeout'])(
  'leaving Profile during the draft check still handles a %s result',
  async (result) => {
    if (result === 'draft') {
      await leaveUnfinishedComment(SETTINGS_API_ACCOUNT.id);
      onTestFinished(() => purgeSignedOutCommentDrafts(SETTINGS_API_ACCOUNT.id));
    }

    const check = holdDraftCheck();
    const attempt = await startSignOutOnProfile();
    await check.checking;
    await attempt.openAnotherPage();
    expect(screen.queryByRole('heading', { name: 'Sessions' })).toBeNull();
    if (result === 'timeout') (await check.expire)();
    else check.finish();

    if (result === 'empty') {
      await attempt.asked;
      attempt.refuse();
      expect(await screen.findByText(REFUSED)).toBeVisible();
      return;
    }
    await expect
      .element(unsentCommentsQuestion())
      .toHaveAccessibleDescription(
        result === 'timeout' ? /couldn't check/ : /are deleted from this device when you sign out/,
      );
    expect(attempt.signOutRequests).not.toHaveBeenCalled();
    if (result === 'draft') {
      await answerUnsentCommentsQuestion('Stay signed in');
      expect(await unfinishedComments(SETTINGS_API_ACCOUNT.id)).toHaveLength(1);
      expect(attempt.signOutRequests).not.toHaveBeenCalled();
    } else {
      await answerUnsentCommentsQuestion('Sign out');
      await attempt.asked;
      await attempt.openWorkspace();
      await page.getByRole('button', { name: /^Account menu for / }).click();
      const signOut = page.getByRole('menuitem', { name: 'Sign out' });
      await expect.element(signOut).toHaveAttribute('aria-disabled', 'true');
      attempt.refuse();
      await expect.element(signOut).not.toHaveAttribute('aria-disabled', 'true');
      await expect.element(page.getByText(REFUSED)).toBeVisible();
    }
  },
);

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

test.each(['draft', 'empty'])(
  'a sign-out from Profile waits for a save on the page opened since, stops when it fails and lets the work go on after a %s check',
  async (result) => {
    if (result === 'draft') {
      await leaveUnfinishedComment(SETTINGS_API_ACCOUNT.id);
      onTestFinished(() => purgeSignedOutCommentDrafts(SETTINGS_API_ACCOUNT.id));
    }
    const check = holdDraftCheck();
    const attempt = await startSignOutOnProfile();
    await check.checking;
    await attempt.openWorkspace();
    const save = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    const resume = vi.fn();
    onTestFinished(
      registerBrainSessionRecovery({
        save: () => {
          saving.resolve();
          return save.promise;
        },
        resume,
      }),
    );
    check.finish();
    if (result === 'draft') await answerUnsentCommentsQuestion('Sign out');
    await Promise.race([saving.promise, attempt.asked]);
    expect(attempt.signOutRequests).not.toHaveBeenCalled();
    save.reject(new Error('disk full'));
    await expect
      .element(page.getByText(/Your edits could not be saved on this device/))
      .toBeVisible();
    await expect.poll(() => resume.mock.calls.length).toBe(1);
    expect(attempt.signOutRequests).not.toHaveBeenCalled();
  },
);

test('a page that opens behind the sign-out question leaves the focus in the question', async () => {
  await leaveUnfinishedComment(SETTINGS_API_ACCOUNT.id);
  onTestFinished(() => purgeSignedOutCommentDrafts(SETTINGS_API_ACCOUNT.id));
  const attempt = await startSignOutOnProfile();
  const stay = unsentCommentsQuestion().getByRole('button', { name: 'Stay signed in' });
  await expect.element(stay).toHaveFocus();

  requestArrivalFocus('/acme');
  await attempt.openWorkspace();

  await expect.poll(() => document.querySelector('[data-slot="arrival-heading"]')).not.toBeNull();
  await expect.element(stay).toHaveFocus();
});

test('Switch account still asks after leaving the unavailable page', async () => {
  await leaveUnfinishedComment(SETTINGS_API_ACCOUNT.id);
  onTestFinished(() => purgeSignedOutCommentDrafts(SETTINGS_API_ACCOUNT.id));
  const shell = renderCloudWebAt('/~/workspaces/ws_elsewhere', {});
  const button = await screen.findByRole('button', { name: 'Switch account' });
  const check = holdDraftCheck();
  await userEvent.click(button);
  await check.checking;
  await act(() => shell.router.navigate({ to: '/~/account/appearance' }));
  await shell.shownAt('/~/account/appearance');
  expect(button).not.toBeInTheDocument();
  check.finish();
  await answerUnsentCommentsQuestion('Stay signed in');
  expect(await unfinishedComments(SETTINGS_API_ACCOUNT.id)).toHaveLength(1);
});
