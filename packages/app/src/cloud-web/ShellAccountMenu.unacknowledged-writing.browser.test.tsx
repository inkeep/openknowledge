import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import type { BrainKey } from '@inkeep/openknowledge-core/names';
import type { Messages } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as browserUser, page } from 'vitest/browser';
import { installShellClients } from '@/cloud-web/shell-data';
import { registerCommentDraftFlush } from '@/comments/comment-draft-lifecycle';
import { openCommentDraftSession, saveCommentDraft } from '@/comments/comment-draft-repository';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import {
  leaveUnfinishedComment,
  stopAnsweringStorage,
  unfinishedComments,
} from '@/comments/stored-comment-draft.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { invalidatePageListCache, setPageListCache } from '@/editor/page-list-cache';
import { switchBrainScope } from '@/lib/brain-scope';
import { createQueryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { i18n } from '@/lib/i18n';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { catchPageNavigations, nextPageNavigation } from '@/lib/page-navigation.test-helper';
import {
  notePendingWriting,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
} from '@/lib/pending-brain-record';
import { toast } from '@/lib/toast';
import chineseCatalog from '@/locales/zh-Hans/messages.json';
import { preferMotion } from '../../tests/foundation/preferred-motion.test-helper';
import { ShellAccountMenu } from './ShellAccountMenu';
import {
  answerUnsentCommentsQuestion,
  unsentCommentsQuestion,
} from './sign-out-question.test-helper';
import { ShellSignOutQuestions } from './use-shell-sign-out';

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

beforeAll(() => {
  installShellClients();
});

afterEach(async () => {
  try {
    await waitForToastRemovals();
  } finally {
    cleanup();
    switchBrainScope({ brainPath: null });
    toast.clearAll();
    vi.unstubAllGlobals();
    client?.clear();
    client = undefined;
    installed?.uninstall();
    installed = undefined;
  }
});

const ACCOUNT = SETTINGS_API_ACCOUNT.id;

async function openMenu(accountId = ACCOUNT) {
  installed = installSettingsApi();
  client = createQueryClient();
  const root = createRootRoute({
    component: () => (
      <ShellSignOutQuestions>
        <ShellSidebarProvider>
          <ShellAccountMenu
            accountId={accountId}
            account={{ name: 'Ada Lovelace', email: 'ada@example.com', image: null }}
          />
        </ShellSidebarProvider>
      </ShellSignOutQuestions>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
        <BaseToaster />
      </QueryClientProvider>
    </I18nProvider>,
  );
  await userEvent.click(
    await screen.findByRole('button', { name: 'Account menu for Ada Lovelace' }),
  );
  await screen.findByRole('menuitem', { name: 'Settings' });
}

function holdUnacknowledgedWriting(accountId: string) {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  resetPageAccountForTests();
  bindPageAccount(accountId);
  recordAcceptedBrain(accountId, {
    brainId: 'brain-field-notes',
    workspaceId: 'w1',
    workspaceAlias: 'acme',
    alias: 'field-notes',
    name: 'Field notes',
    description: '',
    createdAt: 1_000,
    audience: 'team',
  });
  notePendingWriting(accountId, 'brain-field-notes');
  onTestFinished(() => {
    resetPendingBrainsForTests();
    resetPageAccountForTests();
    meta.remove();
    localStorage.clear();
  });
}

describe('signing out while writing in a brain being set up has not reached it', () => {
  test('asks first, and Stay signed in keeps the account signed in', async () => {
    holdUnacknowledgedWriting(ACCOUNT);
    const navigations = catchPageNavigations();
    const signOutRequests = vi.fn(async () => Response.json({ success: true }));
    await openMenu();
    const routed = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/auth/sign-out') ? signOutRequests() : routed(input, init),
      ),
    );

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Sign out before your writing reaches Field notes?',
    });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Stay signed in' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(signOutRequests).not.toHaveBeenCalled();
    expect(navigations).toEqual([]);
  });

  test('signs out when confirmed', async () => {
    holdUnacknowledgedWriting(ACCOUNT);
    const navigations = catchPageNavigations();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true })),
    );
    await openMenu();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Sign out before your writing reaches Field notes?',
    });
    const leaving = nextPageNavigation();
    await userEvent.click(within(confirm).getByRole('button', { name: 'Sign out' }));

    await leaving;
    expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['push']);
  });

  test('signs out without asking when no writing is waiting', async () => {
    const navigations = catchPageNavigations();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true })),
    );
    await openMenu();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));

    await waitFor(() =>
      expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['push']),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('signing out with comments that have not been sent', () => {
  const DELETED =
    "Comments, replies and comment edits that haven't been sent are deleted from this device when you sign out.";
  const KEPT = 'Any that OpenKnowledge has already tried to send stay on this device.';

  function listPages(pagesByDocId: ReadonlyMap<string, string>) {
    setPageListCache({
      pages: new Set(pagesByDocId.values()),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      pagesByDocId,
    });
    onTestFinished(invalidatePageListCache);
  }

  function hushWarnings() {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    return warn;
  }

  test('says they are deleted, names the page it knows, and deletes them only once confirmed', async () => {
    listPages(new Map([['doc-roadmap', 'plans/Roadmap.md']]));
    await leaveUnfinishedComment(ACCOUNT, { docId: 'doc-roadmap' });
    await leaveUnfinishedComment(ACCOUNT, { docId: 'doc-unlisted' });
    const navigations = catchPageNavigations();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true })),
    );
    await openMenu();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await expect
      .element(unsentCommentsQuestion())
      .toHaveAccessibleDescription(`${DELETED} This includes comments on Roadmap. ${KEPT}`);
    await answerUnsentCommentsQuestion('Stay signed in');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(navigations).toEqual([]);
    expect(await unfinishedComments(ACCOUNT)).toHaveLength(2);

    await userEvent.click(screen.getByRole('button', { name: 'Account menu for Ada Lovelace' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    const leaving = nextPageNavigation();
    await answerUnsentCommentsQuestion('Sign out');
    await leaving;
    expect(await unfinishedComments(ACCOUNT)).toEqual([]);
  });

  test('asks before deleting a comment saved in another tab during the writing question', async () => {
    await preferMotion('no-preference');
    holdUnacknowledgedWriting(ACCOUNT);
    listPages(new Map([['doc-roadmap', 'plans/Roadmap.md']]));
    const navigations = catchPageNavigations();
    await openMenu();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true })),
    );
    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    const writing = await screen.findByRole('alertdialog', {
      name: 'Sign out before your writing reaches Field notes?',
    });

    await leaveUnfinishedComment(ACCOUNT, { docId: 'doc-roadmap' });
    onTestFinished(() => purgeSignedOutCommentDrafts(ACCOUNT));
    await userEvent.click(within(writing).getByRole('button', { name: 'Sign out' }));

    await expect
      .element(unsentCommentsQuestion())
      .toHaveAccessibleDescription(
        `${DELETED} This includes comments on Roadmap. ${KEPT} Page edits that haven't reached a brain yet stay on this device, and are added the next time you sign in here and open the brain you wrote them in.`,
      );
    await expect
      .element(unsentCommentsQuestion().getByRole('button', { name: 'Stay signed in' }))
      .toHaveFocus();
    expect(await unfinishedComments(ACCOUNT)).toHaveLength(1);
    await browserUser.keyboard('{Enter}');
    await expect.element(unsentCommentsQuestion()).not.toBeInTheDocument();
    expect(navigations).toEqual([]);
    expect(await unfinishedComments(ACCOUNT)).toHaveLength(1);
  });

  test('says in the same question that writing which has not reached a brain stays', async () => {
    holdUnacknowledgedWriting(ACCOUNT);
    await leaveUnfinishedComment(ACCOUNT);
    onTestFinished(() => purgeSignedOutCommentDrafts(ACCOUNT));
    await openMenu();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));

    await expect
      .element(unsentCommentsQuestion())
      .toHaveAccessibleDescription(
        `${DELETED} ${KEPT} Page edits that haven't reached a brain yet stay on this device, and are added the next time you sign in here and open the brain you wrote them in.`,
      );
  });

  test('names a few pages and counts the rest, with the separators of the language shown', async () => {
    const titles = ['Budget', 'Hiring', 'Launch', 'Pricing', 'Roadmap'];
    listPages(new Map(titles.map((title) => [`doc-${title}`, `plans/${title}.md`])));
    for (const title of titles) await leaveUnfinishedComment(ACCOUNT, { docId: `doc-${title}` });
    onTestFinished(() => purgeSignedOutCommentDrafts(ACCOUNT));
    await openMenu();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await expect
      .element(unsentCommentsQuestion())
      .toHaveAccessibleDescription(
        expect.stringMatching(/This includes comments on (\w+, ){2}\w+ and 2 more\./),
      );
    onTestFinished(() => act(() => i18n.activate('en')));
    i18n.load('zh-Hans', chineseCatalog.messages as unknown as Messages);
    act(() => i18n.activate('zh-Hans'));
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
      expect.stringMatching(/其中包括 (\w+、){2}\w+ 另外还有 2 个 上的评论。/),
    );
  });

  test.each([
    {
      failure: 'the stored comments cannot be read',
      breakStorage: async () => {
        const opens = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
          throw new DOMException('Storage is blocked', 'SecurityError');
        });
        return () => opens.mockRestore();
      },
    },
    { failure: 'the storage never answers', breakStorage: stopAnsweringStorage },
    {
      failure: 'an open draft cannot be saved',
      breakStorage: async () => {
        const session = await openCommentDraftSession({
          backendId: window.location.origin,
          brainKey: 'brain-of-open-draft' as BrainKey,
          principalId: ACCOUNT,
        });
        const closeDraft = registerCommentDraftFlush(async () => {
          await saveCommentDraft(
            session,
            {
              id: 'open-draft',
              kind: 'reply',
              docId: 'doc-id',
              threadId: 'thread',
              value: { body: 'Half a thought', mentions: [] },
            },
            null,
          );
        });
        const puts = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        });
        return () => {
          puts.mockRestore();
          closeDraft();
        };
      },
    },
  ])('asks all the same when $failure, and still signs out', async ({ breakStorage }) => {
    const warn = hushWarnings();
    const navigations = catchPageNavigations();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true })),
    );
    await openMenu();
    const mendStorage = await breakStorage();
    onTestFinished(async () => {
      mendStorage();
      await purgeSignedOutCommentDrafts(ACCOUNT);
    });

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));

    await expect
      .element(unsentCommentsQuestion())
      .toHaveAccessibleDescription(
        `OpenKnowledge couldn't check for comments, replies and comment edits that haven't been sent. Signing out deletes any it can reach. ${KEPT}`,
      );
    expect(warn.mock.calls.map(([line]) => line)).toContainEqual(
      expect.stringContaining('unsent comment check'),
    );
    expect(navigations).toEqual([]);
    const leaving = nextPageNavigation();
    await answerUnsentCommentsQuestion('Sign out');
    await leaving;
  });

  test('Try again after a failed sign-out asks about a comment begun in between', async () => {
    hushWarnings();
    catchPageNavigations();
    await openMenu();
    const routed = globalThis.fetch;
    const answers = [
      () => new Response(null, { status: 503 }),
      () => Response.json({ success: true }),
    ];
    const signOutRequests = vi.fn(async () => answers.shift()?.() ?? expect.unreachable());
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/auth/sign-out') ? signOutRequests() : routed(input, init),
      ),
    );

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    const tryAgain = page.getByRole('button', { name: 'Try again', exact: true });
    await expect.element(tryAgain).toBeVisible();
    await leaveUnfinishedComment(ACCOUNT);
    await tryAgain.click();

    await expect.element(unsentCommentsQuestion()).toBeVisible();
    expect(signOutRequests).toHaveBeenCalledOnce();
    expect(await unfinishedComments(ACCOUNT)).toHaveLength(1);
    const leaving = nextPageNavigation();
    await answerUnsentCommentsQuestion('Sign out');
    await leaving;
    expect(await unfinishedComments(ACCOUNT)).toEqual([]);
  });
});
