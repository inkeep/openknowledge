import {
  CLOUD_AUTH_ERROR,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import type { BrainKey } from '@inkeep/openknowledge-core/names';
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  cleanupCloudWeb,
  renderCloudWebAt,
  type UnroutedAnswer,
} from '@/cloud-web/cloud-web-shell.test-helper';
import { shellQueries } from '@/cloud-web/shell-data';
import {
  openCommentDraftSession,
  purgeCommentDraftsForAccount,
  queueCommentAwaitingDocument,
} from '@/comments/comment-draft-repository';
import { leaveUnfinishedComment } from '@/comments/stored-comment-draft.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import {
  type AccountDeletionPreview,
  accountDeletionPreviewOptions,
} from '@/lib/data/account-deletion';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake, SettingsApiOptions } from '@/lib/data/settings-api.test-helper';
import { readLastWorkspace, rememberLastWorkspace } from '@/lib/last-open-brain';
import { hasAccountSessionEnded } from '@/lib/page-account';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { cloudAccountRef } from '@/lib/storage-scope';
import { toast } from '@/lib/toast';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { expectDialogSays } from '../kit/dialog-answer.test-helper';

reduceMotionInThisFile();

const JANE = {
  id: 'user_jane_doe_000000000000000000000',
  name: 'Jane Doe',
  email: 'jane@example.com',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
} as const;

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const LEDGER = { workspaceId: 'ws_ledger', name: 'Ledger', alias: 'ledger' };
const SHELL: SettingsApiOptions = {
  account: JANE,
  workspaces: [ACME, LEDGER],
  brains: [
    {
      brainId: 'b0000022-0000-4000-8000-000000000000',
      workspaceId: ACME.workspaceId,
      name: 'Solo',
      alias: 'solo',
    },
    {
      brainId: 'b0000015-0000-4000-8000-000000000000',
      workspaceId: LEDGER.workspaceId,
      name: 'Books',
      alias: 'books',
    },
  ],
};

const DELETE_AFTER = new Date(2026, 11, 14, 12).toISOString();
const CODE_LIFETIME_MS = 10 * 60_000;

const JANE_PERSONAL = {
  workspaceId: 'ws_jane',
  name: 'Jane Doe',
  brains: [
    { brainId: 'b000001c-0000-4000-8000-000000000000', name: 'Notes' },
    { brainId: 'b0000016-0000-4000-8000-000000000000', name: 'Drafts' },
  ],
  subscription: { planId: 'max', planName: 'Max', status: 'active' },
};

const FULL_PREVIEW: AccountDeletionPreview = {
  digest: 'digest-full',
  email: 'jane@example.com',
  deleteAfter: DELETE_AFTER,
  blockers: [],
  personalWorkspaces: [
    JANE_PERSONAL,
    {
      workspaceId: 'ws_jane_two',
      name: 'Jane Doe Archive',
      brains: [{ brainId: 'b000001b-0000-4000-8000-000000000000', name: 'Journal' }],
      subscription: null,
    },
  ],
  soleOwnedWorkspaces: [],
  workspaceMembers: [],
  deletedBrains: [
    {
      brainId: 'b0000022-0000-4000-8000-000000000000',
      name: 'Solo',
      workspaceId: ACME.workspaceId,
      workspaceName: 'Acme',
      people: [],
    },
  ],
  leavingWorkspaces: [
    { workspaceId: ACME.workspaceId, name: 'Acme', role: 'member' },
    { workspaceId: LEDGER.workspaceId, name: 'Ledger', role: 'admin' },
  ],
  billingContactWorkspaces: [],
};

const PLAIN_PREVIEW: AccountDeletionPreview = {
  ...FULL_PREVIEW,
  digest: 'digest-plain',
  personalWorkspaces: [{ ...JANE_PERSONAL, subscription: null }],
  deletedBrains: [],
  leavingWorkspaces: [],
};

const LABS = { workspaceId: 'ws_labs', name: 'Labs' };
const PRIYA = {
  userId: 'user_priya',
  name: 'Priya Shah',
  email: 'priya@example.com',
  image: null,
};
const JORDAN = {
  userId: 'user_jordan',
  name: 'Jordan Lee',
  email: 'jordan@example.com',
  image: null,
};
const SAM = { userId: 'user_sam', name: 'Sam Rivera', email: 'sam@example.com', image: null };

const OWNER_PREVIEW: AccountDeletionPreview = {
  ...PLAIN_PREVIEW,
  digest: 'digest-owner',
  soleOwnedWorkspaces: [
    { ...LABS, subscription: null, brainCount: 2, deletionBlocker: null },
    {
      workspaceId: 'ws_alone',
      name: 'Alone',
      subscription: null,
      brainCount: 0,
      deletionBlocker: null,
    },
  ],
  workspaceMembers: [
    {
      workspaceId: LABS.workspaceId,
      members: [
        { ...JORDAN, role: 'member' },
        { ...PRIYA, role: 'admin' },
        { ...SAM, role: 'member' },
      ],
    },
    { workspaceId: 'ws_alone', members: [] },
  ],
  deletedBrains: [
    {
      brainId: 'b000001f-0000-4000-8000-000000000000',
      name: 'Roadmap',
      workspaceId: LABS.workspaceId,
      workspaceName: 'Labs',
      people: [
        { userId: JORDAN.userId, role: 'viewer' },
        { userId: PRIYA.userId, role: 'editor' },
      ],
    },
    {
      brainId: 'b0000020-0000-4000-8000-000000000000',
      name: 'Scratch',
      workspaceId: LABS.workspaceId,
      workspaceName: 'Labs',
      people: [],
    },
  ],
  leavingWorkspaces: [{ ...LABS, role: 'owner' }],
};

interface DeletionRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly principal: string | null;
}

type Answer = (init: RequestInit) => Response | Promise<Response>;

const unreachable: Answer = () => Promise.reject(new TypeError('Failed to fetch'));

function stalled() {
  const held: { signal?: AbortSignal } = {};
  const answer: Answer = (init) =>
    new Promise<Response>((_, reject) => {
      held.signal = init.signal ?? undefined;
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  return { held, answer };
}

function holdRequestDeadlines() {
  const deadlines = new Map<AbortSignal, AbortController>();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    deadlines.set(controller.signal, controller);
    return controller.signal;
  });
  onTestFinished(() => timeout.mockRestore());
  return {
    expireAll() {
      for (const deadline of deadlines.values())
        deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    },
    expire(signal: AbortSignal | undefined) {
      const deadline = signal === undefined ? undefined : deadlines.get(signal);
      if (deadline === undefined) throw new Error('The request carries no held deadline');
      deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    },
  };
}

function shortTime(at: string) {
  return new Intl.DateTimeFormat('en', { timeStyle: 'short' }).format(Date.parse(at));
}

function refusal(status: number, code: string, extra: Record<string, unknown> = {}) {
  return () =>
    Response.json(
      { code, message: 'Not shown to people', requestId: 'req_test', retryable: false, ...extra },
      { status },
    );
}

function deletionServer(preview: AccountDeletionPreview) {
  const state = {
    preview,
    requests: [] as DeletionRequest[],
    previewAnswers: [] as Answer[],
    codeAnswers: [] as Answer[],
    deletionAnswers: [] as Answer[],
    signOutAnswer: (() => Response.json({ code: 'unauthorized' }, { status: 401 })) as Answer,
    signOuts: 0,
  };
  const record = (url: URL, init: RequestInit) => {
    state.requests.push({
      method: init.method ?? 'GET',
      path: url.pathname,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      principal: new Headers(init.headers).get('openknowledge-expected-principal-id'),
    });
  };
  const accepted = () =>
    Response.json(
      { deletionId: 'del_test', requestedAt: DELETE_AFTER, deleteAfter: DELETE_AFTER },
      { status: 202 },
    );
  const codeSent = () =>
    Response.json({ expiresAt: new Date(Date.now() + CODE_LIFETIME_MS).toISOString() });
  const answer: UnroutedAnswer = (url, init) => {
    switch (url.pathname) {
      case '/v1/me/deletion/preview':
        record(url, init);
        return Promise.resolve(
          (state.previewAnswers.shift() ?? (() => Response.json(state.preview)))(init),
        );
      case '/v1/me/deletion/code':
        record(url, init);
        return Promise.resolve((state.codeAnswers.shift() ?? codeSent)(init));
      case '/v1/me/deletion':
        record(url, init);
        return Promise.resolve((state.deletionAnswers.shift() ?? accepted)(init));
      case '/auth/sign-out':
        state.signOuts += 1;
        return Promise.resolve(state.signOutAnswer(init));
      default:
        return undefined;
    }
  };
  const posts = (path: string) =>
    state.requests.filter((request) => request.method === 'POST' && request.path === path);
  const previewReads = () =>
    state.requests.filter((request) => request.path === '/v1/me/deletion/preview').length;
  const previewRead = (times: number) =>
    waitFor(() => expect([previewReads(), queryClient.isFetching()]).toEqual([times, 0]));
  return { state, answer, posts, previewRead };
}

afterEach(() => {
  cleanupCloudWeb();
  startPageSessionAfresh();
});

async function askToDelete() {
  const zone = await screen.findByRole('region', { name: 'Danger zone' });
  await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
  return screen.findByRole('alertdialog', { name: 'Delete account?' });
}

async function openDialog(preview: AccountDeletionPreview) {
  const server = deletionServer(preview);
  const shell = renderCloudWebAt('/~/account/profile', SHELL, server.answer);
  const dialog = await askToDelete();
  await within(dialog).findByRole('link', { name: 'How account deletion works' });
  return { ...server, ...shell, dialog };
}

async function cancel(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
}

function contactLine(dialog: HTMLElement) {
  return within(dialog).queryByText(
    (_, element) =>
      element?.tagName === 'P' &&
      element.textContent ===
        'If this keeps happening, email cancel@inkeep.com from the email address you sign in with.',
  );
}

const CODE_SENT = 'We sent a code to jane@example.com.';

async function readWorkspacesFresh(fake: SettingsApiFake) {
  const listReads = () =>
    fake.requests.filter((request) => request.operation === 'workspaces.list').length;
  const before = listReads();
  const read = await queryClient
    .fetchQuery({ ...shellQueries(JANE.id).workspaces(), staleTime: 0 })
    .then(
      () => 'answered',
      () => 'refused',
    );
  return { read, sent: listReads() - before };
}

async function shellStaysQuietAbout(fake: SettingsApiFake) {
  const { queryKey } = shellQueries(JANE.id).workspaces();
  await waitFor(() => expect(queryClient.isFetching({ queryKey, exact: true })).toBe(0));
  fake.failNext('workspaces.list', { status: 401 });
  expect(await readWorkspacesFresh(fake)).toEqual({ read: 'refused', sent: 1 });
  expect(hasAccountSessionEnded()).toBe(false);
  expect(screen.queryByText("You're signed out")).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign in again' })).toBeNull();
}

function lines(dialog: HTMLElement) {
  return within(dialog)
    .getAllByRole('paragraph')
    .map((item) => item.textContent);
}

function blockerLines(dialog: HTMLElement) {
  return within(within(dialog).getByRole('list', { name: "Your account can't be deleted yet." }))
    .getAllByRole('listitem')
    .map((item) => item.textContent);
}

async function openBrains(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole('button', { name: /^Brains only you own/ }));
  return within(dialog).getByRole('list', { name: /^Brains only you own/ });
}

async function toCodeStep(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole('button', { name: 'Email me a code' }));
  await within(dialog).findByRole('textbox', { name: 'Code' });
}

async function submitCode(dialog: HTMLElement, code: string) {
  await userEvent.fill(within(dialog).getByRole('textbox', { name: 'Code' }), code);
  await userEvent.keyboard('{Enter}');
}

describe('deleting the account from Profile', () => {
  test('opens on the dialog itself and lists every consequence the preview names, with several Personal workspaces', async () => {
    const { dialog, state } = await openDialog(FULL_PREVIEW);

    await waitFor(() => expect(dialog).toHaveFocus());
    expect(lines(dialog)).toEqual([
      'You will be signed out everywhere: web, desktop app, CLI and connected agents. Pick who takes over what only you own.',
      'You leave Acme and Ledger. Their members can invite you back.',
      'Your Personal workspaces, Jane Doe and Jane Doe Archive, and their 3 brains close today and are deleted on December 14, 2026. Their published pages go offline today.',
      "Your Max subscription ends today and won't renew. Any refund follows §7 of the Self-Serve Terms.",
      'Pages and comments you wrote in other brains stay, with your name.',
      'You can come back by signing in with jane@example.com. Before December 14, 2026, that also brings back your Personal workspaces.',
      'Only want to leave a workspace? Go to Workspaces. How account deletion works',
    ]);
    expect(
      within(dialog).getByRole('link', { name: 'How account deletion works' }).getAttribute('href'),
    ).toBe('https://openknowledge.com/docs/features/account-deletion');
    expect(within(dialog).getByRole('button', { name: 'Email me a code' })).toBeTruthy();
    expect(dialog).toHaveAccessibleDescription(
      expect.stringContaining('You will be signed out everywhere'),
    );
    expect(state.requests).toEqual([
      { method: 'GET', path: '/v1/me/deletion/preview', body: null, principal: JANE.id },
    ]);
  });

  test('the Spanish summary joins workspace names as spoken, including repeated names', async () => {
    const { dialog } = await openDialog({
      ...PLAIN_PREVIEW,
      leavingWorkspaces: [
        { workspaceId: 'ws_first', name: 'Atlas', role: 'member' },
        { workspaceId: 'ws_second', name: 'Atlas', role: 'member' },
        { workspaceId: 'ws_third', name: 'Ideas', role: 'member' },
      ],
    });
    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('es'));
    expect(lines(dialog)).toContain(
      'Sales de Atlas, Atlas e Ideas. Sus miembros pueden volver a invitarte.',
    );
  });

  test('leaves out the lines whose lists are empty', async () => {
    const { dialog } = await openDialog(PLAIN_PREVIEW);

    expect(lines(dialog)).toEqual([
      'You will be signed out everywhere: web, desktop app, CLI and connected agents.',
      'Your Personal workspace and its 2 brains close today and are deleted on December 14, 2026. Its published pages go offline today.',
      'You can come back by signing in with jane@example.com. Before December 14, 2026, that also brings back your Personal workspace.',
      'How account deletion works',
    ]);
  });

  test('a workspace the person was only a guest of says which files they lose, not that they leave it or that their writing stays', async () => {
    const { dialog } = await openDialog({
      ...PLAIN_PREVIEW,
      leavingWorkspaces: [{ workspaceId: ACME.workspaceId, name: 'Acme', role: 'guest' }],
    });

    expect(lines(dialog)).toContain('You lose the brains and files shared with you in Acme.');
    expect(lines(dialog).some((line) => line?.startsWith('You leave'))).toBe(false);
    expect(lines(dialog).some((line) => line?.startsWith('Pages and comments'))).toBe(false);
  });

  test('a brain that would be deleted opens its sharing settings', async () => {
    const { dialog, router, shownAt } = await openDialog(FULL_PREVIEW);
    const brains = await openBrains(dialog);

    await userEvent.click(within(brains).getByRole('button', { name: 'Solo' }));

    await shownAt('/acme/solo/');
    expect(router.state.location.searchStr).toBe('?settings=people');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test('Go to Workspaces opens the workspaces you can leave one at a time', async () => {
    const { dialog, shownAt } = await openDialog(FULL_PREVIEW);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Go to Workspaces' }));

    await shownAt('/~/account/workspaces');
    const heading = await screen.findByRole('heading', { name: 'Workspaces', level: 1 });
    await waitFor(() => expect(heading).toHaveFocus());
  });

  test('limit and billing blockers name their remedies and where to write', async () => {
    const { dialog } = await openDialog({
      ...FULL_PREVIEW,
      blockers: [
        {
          reason: 'workspace_deletion_limit',
          maximum: 32,
          scope: 'personal_workspace',
          workspace: { workspaceId: LEDGER.workspaceId, name: 'Ledger' },
        },
        {
          reason: 'billing_unreadable',
          workspace: { workspaceId: ACME.workspaceId, name: 'Acme' },
        },
        {
          reason: 'billing_not_configured',
          workspace: { workspaceId: LEDGER.workspaceId, name: 'Ledger' },
        },
      ],
    });

    expect(blockerLines(dialog)).toEqual([
      "Ledger has more than 32 brains. Delete some of them from each brain's settings first, or email cancel@inkeep.com from the email address you sign in with.",
      "Couldn't check the subscription of Acme. Try again later, or contact support@openknowledge.com.",
      "The subscription of Ledger can't be cancelled here. Contact support@openknowledge.com.",
    ]);
    const mailTo = (address: string) =>
      within(dialog)
        .getAllByRole('link', { name: address })
        .map((link) => link.getAttribute('href'));
    expect(mailTo('cancel@inkeep.com')).toEqual(['mailto:cancel@inkeep.com']);
    expect(mailTo('support@openknowledge.com')).toEqual([
      'mailto:support@openknowledge.com',
      'mailto:support@openknowledge.com',
    ]);
    expect(within(dialog).queryByRole('button', { name: 'Email me a code' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Brains settings' })).toBeNull();
  });

  test.each([
    {
      brain: { brainId: 'b0000018-0000-4000-8000-000000000000', name: 'Gone' },
      unreadable: false,
      when: 'is no longer listed',
    },
    {
      brain: { brainId: 'b0000022-0000-4000-8000-000000000000', name: 'Solo' },
      unreadable: true,
      when: 'cannot be looked up',
    },
  ])(
    'a brain that $when opens the Storage settings of its workspace, which lists its brains',
    async ({ brain, unreadable }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      onTestFinished(() => warn.mockRestore());
      const { dialog, fake, shownAt } = await openDialog({
        ...FULL_PREVIEW,
        deletedBrains: [
          { ...brain, workspaceId: ACME.workspaceId, workspaceName: 'Acme', people: [] },
        ],
      });
      if (unreadable) {
        await queryClient.invalidateQueries({
          queryKey: shellQueries(JANE.id).brains(ACME.workspaceId).queryKey,
          refetchType: 'none',
        });
        fake.failNext('brains.list', { status: 403 });
      }

      const brains = await openBrains(dialog);
      await userEvent.click(within(brains).getByRole('button', { name: brain.name }));

      await shownAt('/acme/~/settings/storage');
      expect(screen.queryByRole('alertdialog')).toBeNull();
      const heading = await screen.findByRole('heading', { name: 'Storage', level: 1 });
      await waitFor(() => expect(heading).toHaveFocus());
      const lookups = warn.mock.calls.filter(
        ([message]) => message === '[account-deletion] brain lookup failed',
      );
      expect(lookups.map(([, detail]) => detail)).toEqual(
        unreadable
          ? [{ workspaceId: ACME.workspaceId, brainId: brain.brainId, error: expect.anything() }]
          : [],
      );
    },
  );

  test('Email me a code moves to the code step, which says where the code went, and Delete account waits for six digits', async () => {
    const { dialog, posts } = await openDialog(FULL_PREVIEW);

    await toCodeStep(dialog);

    expect(posts('/v1/me/deletion/code')).toEqual([
      { method: 'POST', path: '/v1/me/deletion/code', body: {}, principal: JANE.id },
    ]);
    const field = within(dialog).getByRole('textbox', { name: 'Code' });
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAccessibleDescription(CODE_SENT);
    expect(within(dialog).getByText(exactTextContent(CODE_SENT))).toBeVisible();
    const remove = within(dialog).getByRole('button', { name: 'Delete account' });
    expect(remove).toBeDisabled();
    await userEvent.type(field, '12a345');
    expect(field).toHaveValue('12345');
    expect(remove).toBeDisabled();
    await userEvent.fill(field, '123 456');
    expect(field).toHaveValue('123456');
    expect(remove).toBeEnabled();
    expect(posts('/v1/me/deletion')).toEqual([]);
  });

  test('each Resend code says when the new code was sent and that earlier codes stop working, until a code is refused', async () => {
    const { dialog, posts, state } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);
    const first = new Date(2026, 10, 14, 15, 4, 5).getTime();
    const second = new Date(2026, 10, 14, 15, 4, 50).getTime();
    const now = vi.spyOn(Date, 'now').mockReturnValue(first);
    onTestFinished(() => now.mockRestore());
    const sentAt = (at: number) =>
      `We sent a new code at ${new Intl.DateTimeFormat('en', { timeStyle: 'medium' }).format(at)}. Codes from earlier emails no longer work.`;

    const resendStatus = () =>
      within(dialog)
        .getAllByRole('status')
        .map((status) => status.textContent)
        .filter((text) => text !== '');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Resend code' }));
    await waitFor(() => expect(resendStatus()).toEqual([sentAt(first)]));
    now.mockReturnValue(second);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resend code' }));

    await waitFor(() => expect(resendStatus()).toEqual([sentAt(second)]));
    expect(posts('/v1/me/deletion/code')).toHaveLength(3);

    state.deletionAnswers.push(refusal(400, 'invalid_code'));
    await submitCode(dialog, '123456');
    await within(dialog).findByRole('alert');
    expect(resendStatus()).toEqual([]);
  });

  test('reopening the dialog after the code expired starts from the consequences again', async () => {
    const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
    state.codeAnswers.push(() =>
      Response.json({ expiresAt: new Date(Date.now() - 1).toISOString() }),
    );
    await toCodeStep(dialog);
    await cancel(dialog);

    const reopened = await askToDelete();

    expect(await within(reopened).findByRole('button', { name: 'Email me a code' })).toBeTruthy();
    expect(within(reopened).queryByRole('textbox', { name: 'Code' })).toBeNull();
    expect(posts('/v1/me/deletion/code')).toHaveLength(1);
  });

  test('a preview that changed since the code was sent is reviewed first, and the same code then deletes against it, also after closing and reopening the dialog', async () => {
    const { dialog, state, posts, previewRead } = await openDialog(PLAIN_PREVIEW);
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);
    const fresh: AccountDeletionPreview = {
      ...PLAIN_PREVIEW,
      digest: 'digest-fresh',
      leavingWorkspaces: [{ workspaceId: LEDGER.workspaceId, name: 'Ledger', role: 'member' }],
    };
    state.preview = fresh;
    await queryClient.invalidateQueries({
      queryKey: accountDeletionPreviewOptions({
        accountId: JANE.id,
        handlesAccountAnswer: () => false,
      }).queryKey,
    });
    await previewRead(2);
    state.deletionAnswers.push(
      refusal(409, 'preview_changed', { preview: fresh }),
      refusal(400, 'invalid_code'),
    );

    await submitCode(dialog, '123456');

    const note = await within(dialog).findByText(
      'What deleting your account changes is different now. Review it, then continue.',
    );
    await waitFor(() => expect(note).toHaveFocus());
    expect(lines(dialog)).toContain('You leave Ledger. Its members can invite you back.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Delete account' }));
    await within(dialog).findByRole('alert');
    expect(navigations).toEqual([]);

    await cancel(dialog);
    const reopened = await askToDelete();
    const field = await within(reopened).findByRole('textbox', { name: 'Code' });
    await waitFor(() => expect(field).toHaveFocus());
    await submitCode(reopened, '654321');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(posts('/v1/me/deletion/code')).toHaveLength(1);
    expect(posts('/v1/me/deletion').map((request) => request.body)).toEqual([
      { code: '123456', digest: 'digest-plain', workspaces: [], brains: [] },
      { code: '123456', digest: 'digest-fresh', workspaces: [], brains: [] },
      { code: '654321', digest: 'digest-fresh', workspaces: [], brains: [] },
    ]);
  });

  test('an answer that is not a deletion says why, marks the code when the code was wrong, and deletes nothing, also while the browser reports itself offline', async () => {
    const stall = stalled();
    const answers: readonly {
      readonly name: string;
      readonly answer: Answer;
      readonly message: string;
      readonly shown: 'on the field' | 'under the field' | 'below the form';
      readonly contact?: true;
    }[] = [
      {
        name: 'a wrong code',
        answer: refusal(400, 'invalid_code'),
        message: 'That code is not correct. Check the email and try again.',
        shown: 'on the field',
      },
      {
        name: 'an unavailable service',
        answer: refusal(503, 'unavailable', { retryable: true }),
        message: "Couldn't delete your account. Try again.",
        shown: 'below the form',
        contact: true,
      },
      {
        name: 'too many tries',
        answer: refusal(400, 'too_many_attempts'),
        message: 'Too many attempts. Resend a new code.',
        shown: 'on the field',
      },
      {
        name: 'a change still being applied',
        answer: refusal(409, 'busy', { retryable: true }),
        message: 'A workspace or brain change is still being applied. Try again in a moment.',
        shown: 'below the form',
      },
      {
        name: 'an expired code',
        answer: refusal(400, 'code_expired'),
        message: 'That code has expired. Resend a new code.',
        shown: 'on the field',
      },
      {
        name: 'an answer that never says',
        answer: () => new Response('upstream error', { status: 502 }),
        message: "It isn't clear whether your account was deleted. Reload the page to check.",
        shown: 'below the form',
      },
      {
        name: 'a rate limit',
        answer: refusal(429, 'rate_limited', { retryAt: '2026-11-14T15:29:20.000Z' }),
        message: `Too many wrong codes. Try again at ${shortTime('2026-11-14T15:30:00.000Z')}.`,
        shown: 'under the field',
      },
      {
        name: 'no answer by the deadline',
        answer: stall.answer,
        message: "It isn't clear whether your account was deleted. Reload the page to check.",
        shown: 'below the form',
      },
    ];
    renderWithI18n(<BaseToaster />);
    const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
    const navigations = catchPageNavigations();
    const deadlines = holdRequestDeadlines();
    onlineManager.setOnline(false);
    onTestFinished(() => onlineManager.setOnline(true));
    await toCodeStep(dialog);
    const field = within(dialog).getByRole('textbox', { name: 'Code' });

    for (const [index, { name, answer, message, shown, contact = false }] of answers.entries()) {
      act(() => toast.clearAll());
      state.deletionAnswers.push(answer);
      await userEvent.fill(field, '123456');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }));
      await waitFor(() => expect(posts('/v1/me/deletion'), name).toHaveLength(index + 1));
      if (answer === stall.answer) {
        expect(within(dialog).queryByRole('alert')).toBeNull();
        deadlines.expire(stall.held.signal);
      }

      await expectDialogSays(dialog, message, name);
      expect.soft(contactLine(dialog) !== null, name).toBe(contact);
      expect
        .soft(field, name)
        .toHaveAccessibleDescription(
          shown === 'below the form' ? CODE_SENT : `${CODE_SENT} ${message}`,
        );
      expect
        .soft(field.getAttribute('aria-invalid'), name)
        .toBe(shown === 'on the field' ? 'true' : null);
      if (shown === 'on the field') await waitFor(() => expect(field, name).toHaveFocus());
      await userEvent.type(field, '1');
      expect(field.getAttribute('aria-invalid'), name).toBeNull();
      if (shown === 'on the field') expect(field, name).toHaveValue('1');
      await waitFor(() =>
        expect(
          shownNotices().map(({ title }) => title),
          name,
        ).toEqual(shown === 'below the form' ? [message] : []),
      );
    }

    expect(posts('/v1/me/deletion')).toEqual(
      answers.map(() => ({
        method: 'POST',
        path: '/v1/me/deletion',
        body: { code: '123456', digest: 'digest-full', workspaces: [], brains: [] },
        principal: JANE.id,
      })),
    );
    expect(state.signOuts).toBe(0);
    expect(navigations).toEqual([]);
    expect(screen.getByRole('alertdialog', { name: 'Delete account?' })).toBe(dialog);
  });

  test('a blocker that appears when the code is asked for shows instead of the code step', async () => {
    const { dialog, state } = await openDialog(FULL_PREVIEW);
    state.codeAnswers.push(
      refusal(409, 'account_deletion_blocked', {
        preview: { ...FULL_PREVIEW, blockers: [{ reason: 'busy' }] },
      }),
    );

    await userEvent.click(within(dialog).getByRole('button', { name: 'Email me a code' }));

    expect(
      await within(dialog).findByText(
        "A brain you created is still being set up. Try again once it's ready.",
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByRole('textbox', { name: 'Code' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Email me a code' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeTruthy();
    await waitFor(() =>
      expect(within(dialog).getByText("Your account can't be deleted yet.")).toHaveFocus(),
    );
  });

  test('a code that could not be sent says so, names the email route unless it only has to wait, and stays on the consequences', async () => {
    const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
    const deadlines = holdRequestDeadlines();
    const stall = stalled();
    const notSent = "We couldn't send a code. Try again.";
    const answers: readonly [string, Answer, string][] = [
      ['the mailer could not send it', refusal(503, 'email_unavailable'), notSent],
      [
        'too many codes, told the next whole minute',
        refusal(429, 'rate_limited', { retryAt: '2026-11-14T15:29:20.000Z' }),
        `Too many codes. Try again at ${shortTime('2026-11-14T15:30:00.000Z')}.`,
      ],
      ['the request never reaches Cloud', unreachable, notSent],
      ['no answer by the deadline', stall.answer, notSent],
    ];

    for (const [index, [name, answer, message]] of answers.entries()) {
      state.codeAnswers.push(answer);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Email me a code' }));
      await waitFor(() => expect(posts('/v1/me/deletion/code'), name).toHaveLength(index + 1));
      if (answer === stall.answer) {
        expect(within(dialog).queryByRole('alert')).toBeNull();
        deadlines.expire(stall.held.signal);
      }

      await waitFor(() =>
        expect(within(dialog).getByRole('alert').textContent, name).toBe(message),
      );
      expect(contactLine(dialog) !== null, name).toBe(message === notSent);
      expect(within(dialog).queryByRole('textbox', { name: 'Code' }), name).toBeNull();
    }
    expect(
      within(dialog).getByRole('link', { name: 'cancel@inkeep.com' }).getAttribute('href'),
    ).toBe('mailto:cancel@inkeep.com');
  });

  test('a check that fails says so and names the email route, logs which fields it could not read but not their values, and Try again checks again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    const notUnderstood = () =>
      warn.mock.calls.filter(
        ([message]) => message === '[account-deletion] preview not understood',
      );
    const { state, answer, previewRead } = deletionServer(FULL_PREVIEW);
    const stall = stalled();
    state.previewAnswers.push(
      stall.answer,
      () => new Response('upstream error', { status: 500 }),
      () =>
        Response.json(
          { ...FULL_PREVIEW, email: 7, leavingWorkspaces: [{ workspaceId: 'ws_acme' }] },
          { headers: { 'x-request-id': 'req_unreadable' } },
        ),
    );
    renderCloudWebAt('/~/account/profile', SHELL, answer);
    await screen.findByRole('region', { name: 'Danger zone' });
    const deadlines = holdRequestDeadlines();
    const dialog = await askToDelete();
    await waitFor(() => expect(stall.held.signal).toBeDefined());
    expect(within(dialog).queryByRole('alert')).toBeNull();
    deadlines.expireAll();

    for (const [index, name] of ['no answer', 'a server error', 'an unreadable body'].entries()) {
      await previewRead(index + 1);
      expect((await within(dialog).findByRole('alert')).textContent, name).toBe(
        "Couldn't check what deleting your account changes.",
      );
      expect(contactLine(dialog), name).not.toBeNull();
      expect(within(dialog).queryByRole('button', { name: 'Email me a code' }), name).toBeNull();
      expect(notUnderstood(), name).toEqual(
        name === 'an unreadable body'
          ? [
              [
                '[account-deletion] preview not understood',
                {
                  path: '/v1/me/deletion/preview',
                  status: 200,
                  requestId: 'req_unreadable',
                  fields: ['email', 'leavingWorkspaces.0.name', 'leavingWorkspaces.0.role'],
                },
              ],
            ]
          : [],
      );
      await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    }

    expect(await within(dialog).findByRole('button', { name: 'Email me a code' })).toBeTruthy();
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(lines(dialog)[0]).toBe(
      'You will be signed out everywhere: web, desktop app, CLI and connected agents. Pick who takes over what only you own.',
    );
  });

  test('a blocker this app does not know still blocks, as one entry that names the email route as the remedy', async () => {
    const { state, answer } = deletionServer(FULL_PREVIEW);
    state.previewAnswers.push(() =>
      Response.json({
        ...FULL_PREVIEW,
        blockers: [{ reason: 'held_for_review', since: '2026-11-14' }, { reason: 'held_again' }],
      }),
    );
    renderCloudWebAt('/~/account/profile', SHELL, answer);
    const blocked = await askToDelete();

    expect(await within(blocked).findByText("Your account can't be deleted yet.")).toBeTruthy();
    expect(blockerLines(blocked)).toEqual([
      'Something else has to change before your account can be deleted. Email cancel@inkeep.com from the email address you sign in with.',
    ]);
    expect(
      within(blocked).getByRole('link', { name: 'cancel@inkeep.com' }).getAttribute('href'),
    ).toBe('mailto:cancel@inkeep.com');
    expect(within(blocked).queryByRole('button', { name: 'Email me a code' })).toBeNull();
    expect(lines(blocked)).toContain(
      'You will be signed out everywhere: web, desktop app, CLI and connected agents. Pick who takes over what only you own.',
    );
  });

  test('a blocker shows its remedy instead of the code button, and a failed Try again shows that the check failed, not the old blocker', async () => {
    const { dialog, state } = await openDialog({ ...FULL_PREVIEW, blockers: [{ reason: 'busy' }] });
    state.previewAnswers.push(() => new Response('upstream error', { status: 500 }));
    expect(blockerLines(dialog)).toEqual([
      "A brain you created is still being set up. Try again once it's ready.",
    ]);
    expect(within(dialog).queryByRole('button', { name: 'Email me a code' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Continue' })).toBeNull();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't check what deleting your account changes.",
    );
    expect(contactLine(dialog)).not.toBeNull();
    expect(within(dialog).queryByText("Your account can't be deleted yet.")).toBeNull();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Try again' })).toHaveFocus(),
    );
  });

  test('a deleted account signs this browser out quietly, keeps saying it is deleting until the next page, and opens sign-in saying the account was deleted', async () => {
    const { dialog, state, posts, fake } = await openDialog(FULL_PREVIEW);
    const signOut = Promise.withResolvers<Response>();
    state.signOutAnswer = () => signOut.promise;
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);

    await submitCode(dialog, '654321');

    await waitFor(() => expect(state.signOuts).toBe(1));
    expect(posts('/v1/me/deletion').map((request) => request.body)).toEqual([
      { code: '654321', digest: 'digest-full', workspaces: [], brains: [] },
    ]);
    await shellStaysQuietAbout(fake);
    expect(navigations).toEqual([]);

    signOut.resolve(Response.json({ code: 'unauthorized' }, { status: 401 }));
    await waitFor(() => expect(navigations).toHaveLength(1));
    const landed = new URL(navigations[0]?.url ?? '');
    expect(`${landed.pathname}${landed.search}`).toBe('/welcome?notice=account-deleted');
    expect(state.signOuts).toBe(1);
    const remove = within(dialog).getByRole('button', { name: 'Deleting' });
    expect(remove).toHaveAttribute('aria-busy', 'true');
    expect(remove).toHaveAttribute('aria-disabled', 'true');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(
      within(dialog)
        .getAllByRole('status')
        .map((status) => status.textContent),
    ).toContain('Deleting');
  });

  test('a deleted account clears what this browser kept for it and leaves quietly even when signing out fails', async () => {
    const { dialog, state, fake } = await openDialog(FULL_PREVIEW);
    rememberLastWorkspace(JANE.id, 'acme');
    expect(readLastWorkspace(JANE.id)).toBe('acme');
    state.signOutAnswer = () => new Response('unavailable', { status: 503 });
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);

    await submitCode(dialog, '654321');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(state.signOuts).toBe(1);
    expect(readLastWorkspace(JANE.id)).toBeNull();
    await shellStaysQuietAbout(fake);
    expect(navigations).toHaveLength(1);
  });

  test('each change of the dialog state is traced with its trigger and the answer it got', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.disable();
    trace.setGlobalTracerProvider(provider);
    onTestFinished(async () => {
      await provider.shutdown();
      trace.disable();
    });
    const { dialog } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);

    const traced = async () => {
      await provider.forceFlush();
      return exporter
        .getFinishedSpans()
        .filter((span) => span.name === 'ok.account_deletion.transition')
        .map(({ attributes: { trigger, from, to, outcome } }) =>
          [trigger, from, to, outcome].filter((part) => part !== undefined).join(' '),
        );
    };
    await waitFor(async () =>
      expect(await traced()).toContain('code-answered reviewing:sending-code entering sent'),
    );
    expect(await traced()).toEqual([
      'opened closed reviewing',
      'code-requested reviewing reviewing:sending-code',
      'code-answered reviewing:sending-code entering sent',
    ]);
  });

  test('a code request answered as signed out ends the session instead of offering a retry', async () => {
    const { dialog, state, posts } = await openDialog(PLAIN_PREVIEW);
    const navigations = catchPageNavigations();
    state.codeAnswers.push(() => Response.json({ code: 'unauthorized' }, { status: 401 }));

    await userEvent.click(within(dialog).getByRole('button', { name: 'Email me a code' }));

    expect(await screen.findAllByText("You're signed out")).not.toHaveLength(0);
    expect(screen.queryByText("We couldn't send a code. Try again.")).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(posts('/v1/me/deletion/code')).toHaveLength(1);
    expect(navigations).toEqual([]);
  });

  test('a deletion answered as signed out ends the session instead of offering a retry', async () => {
    const { dialog, state, posts } = await openDialog(PLAIN_PREVIEW);
    const navigations = catchPageNavigations();
    state.deletionAnswers.push(() => Response.json({ code: 'unauthorized' }, { status: 401 }));
    await toCodeStep(dialog);

    await submitCode(dialog, '123456');

    expect(await screen.findAllByText("You're signed out")).not.toHaveLength(0);
    expect(screen.getAllByRole('button', { name: 'Sign in again' })).not.toHaveLength(0);
    expect(screen.queryByText("Couldn't delete your account. Try again.")).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(posts('/v1/me/deletion')).toHaveLength(1);
    expect(navigations).toEqual([]);
  });

  test('a deletion answered for an account deleted in another tab shows the deleted-account screen instead of signing out', async () => {
    const { dialog, state, posts, fake } = await openDialog(PLAIN_PREVIEW);
    const navigations = catchPageNavigations();
    state.deletionAnswers.push(() => {
      fake.account = { ...JANE, deactivatedAt: new Date(2026, 10, 13, 12).toISOString() };
      return Response.json(
        {
          code: 'FORBIDDEN',
          message: 'This account was deleted.',
          data: { reason: CLOUD_AUTH_ERROR.accountDeactivated },
        },
        {
          status: 403,
          headers: { [CLOUD_RESPONSE_HEADER.authError]: CLOUD_AUTH_ERROR.accountDeactivated },
        },
      );
    });
    await toCodeStep(dialog);

    await submitCode(dialog, '123456');

    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'This account was deleted on November 13, 2026',
      }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reactivate account' })).toBeTruthy();
    expect(screen.queryByText("You're signed out")).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(posts('/v1/me/deletion')).toHaveLength(1);
    expect(navigations).toEqual([]);
  });
});

describe('handing over what only you own', () => {
  async function choose(dialog: HTMLElement, picker: string, option: RegExp) {
    await userEvent.click(within(dialog).getByRole('combobox', { name: picker }));
    await userEvent.click(await screen.findByRole('option', { name: option }));
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  }

  async function openSearch(trigger: HTMLElement) {
    await userEvent.click(trigger);
    const search = await screen.findByRole('combobox', { name: 'Search by name or email' });
    await waitFor(() => expect(search).toHaveFocus());
    return search;
  }

  function people() {
    return screen.getAllByRole('group').map((group) => ({
      label: document.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent,
      people: within(group)
        .getAllByRole('option')
        .map((option) => within(option).getByText(/@example\.com$/).textContent),
    }));
  }

  test('workspaces you own alone are open and must each get a choice before a code can be asked for', async () => {
    const { dialog, posts } = await openDialog(OWNER_PREVIEW);
    const workspaces = within(dialog).getByRole('list', { name: /^Workspaces only you own/ });
    const send = within(dialog).getByRole('button', { name: 'Email me a code' });

    expect(within(workspaces).getAllByRole('listitem')).toHaveLength(2);
    expect(within(dialog).getByText('2 need a new Owner')).toBeTruthy();
    expect(send).toBeDisabled();
    expect(lines(dialog)).toContain('Pick a new Owner for each workspace to continue.');

    await choose(dialog, 'What happens to Labs', /^Priya Shah/);
    expect(send).toBeDisabled();
    await choose(dialog, 'What happens to Alone', /^Delete with my account$/);

    expect(send).toBeEnabled();
    expect(lines(dialog)).not.toContain('Pick a new Owner for each workspace to continue.');
    expect(within(dialog).getByText('1 handed over · 1 deleted')).toBeTruthy();
    expect(lines(dialog)).toContain(
      'New Owners take over when your account is deleted. Until then nothing changes.',
    );
    expect(lines(dialog)).toContain(
      'Alone is deleted for everyone when your account is deleted, with its brains. Its published pages go offline.',
    );
    expect(lines(dialog)).toContain(
      'Pages and comments you wrote in other brains stay, with your name.',
    );
    expect(lines(dialog)).toContain(
      "You can come back by signing in with jane@example.com. Before December 14, 2026, that also brings back your Personal workspace. It doesn't bring back Alone.",
    );
    expect(lines(dialog)).toContain('You leave Labs. Its members can invite you back.');
    expect(lines(dialog).some((line) => line?.includes('Alone. Its members'))).toBe(false);
    expect(posts('/v1/me/deletion/code')).toEqual([]);
  });

  test('the Owner picker searches names and emails, groups Admins before Members, keeps Delete with my account below the list, and offers only that when no one else is there', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);

    const search = await openSearch(
      within(dialog).getByRole('combobox', { name: 'What happens to Labs' }),
    );
    const pinned = screen.getByRole('option', { name: 'Delete with my account' });
    expect(people()).toEqual([
      { label: 'Admins', people: ['priya@example.com'] },
      { label: 'Members', people: ['jordan@example.com', 'sam@example.com'] },
    ]);
    expect(pinned.closest('[role="group"]')).toBeNull();

    await userEvent.fill(search, 'PRI');
    expect(people()).toEqual([{ label: 'Admins', people: ['priya@example.com'] }]);

    await userEvent.fill(search, 'sam@example');
    expect(people()).toEqual([{ label: 'Members', people: ['sam@example.com'] }]);

    await userEvent.fill(search, 'zed');
    for (const shown of [
      search,
      screen.getByText(exactTextContent('No one in Labs matches “zed”'), { selector: 'span' }),
    ])
      expect(
        shown.closest('[data-bug-report-draft]'),
        'a report’s screenshot leaves out the words somebody searches for',
      ).not.toBeNull();
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Delete with my account',
    ]);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());

    await openSearch(within(dialog).getByRole('combobox', { name: 'What happens to Alone' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Delete with my account',
    ]);
  });

  test('the Owner picker works from the keyboard, shows the pick on its trigger, and Escape returns to the trigger', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    const trigger = within(dialog).getByRole('combobox', { name: 'What happens to Labs' });

    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const search = await screen.findByRole('combobox', { name: 'Search by name or email' });
    await waitFor(() => expect(search).toHaveFocus());
    await userEvent.keyboard('pri{Enter}');

    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(trigger.textContent).toContain('Priya Shah');
    await waitFor(() => expect(trigger).toHaveFocus());

    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Search by name or email' })).toHaveFocus(),
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());

    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    onTestFinished(() => {
      if (vi.isFakeTimers()) vi.useRealTimers();
    });
    try {
      await userEvent.keyboard('{Enter}');
      expect(await screen.findByRole('option', { name: /^Priya Shah/ })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(trigger).toHaveFocus();
      await userEvent.keyboard('{Escape}');
    } finally {
      await act(() => vi.advanceTimersToNextFrame());
      vi.useRealTimers();
    }
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByRole('alertdialog', { name: 'Delete account?' })).toBeTruthy();

    await userEvent.keyboard('{Enter}');
    const reopened = await screen.findByRole('combobox', { name: 'Search by name or email' });
    await waitFor(() => expect(reopened).toHaveFocus());
    const highlighted = () =>
      screen.queryAllByRole('option').find((option) => option.hasAttribute('data-highlighted'))
        ?.textContent;
    const seen: (string | undefined)[] = [highlighted()];
    for (let step = 0; step < 3; step += 1) {
      await userEvent.keyboard('{ArrowDown}');
      seen.push(highlighted());
    }
    expect(seen).toEqual([
      'PPriya Shahpriya@example.comAdmin',
      'JJordan Leejordan@example.comMember',
      'SSam Riverasam@example.comMember',
      'Delete with my account',
    ]);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(trigger.textContent).toContain('Delete with my account');
    await waitFor(() => expect(trigger).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('alertdialog', { name: 'Delete account?' })).toBeNull(),
    );
  });

  test('typing in the Owner search never picks: Enter and Space only take a row reached with the mouse or the arrow keys', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    const trigger = within(dialog).getByRole('combobox', { name: 'What happens to Labs' });
    const closed = () => waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());

    for (const query of ['z', 'pz']) {
      await openSearch(trigger);
      await userEvent.keyboard(query);
      await screen.findByText(exactTextContent(`No one in Labs matches “${query}”`));
      await userEvent.keyboard('{Enter}');
      await closed();
      expect(trigger.textContent, query).toContain('Pick a new Owner');
    }
    for (const key of ['{Enter}', ' ']) {
      await openSearch(trigger);
      await userEvent.keyboard(`p{Backspace}${key}`);
      await closed();
      expect(trigger.textContent, key).toContain('Pick a new Owner');
    }
    expect(within(dialog).getByText('2 need a new Owner')).toBeTruthy();

    await openSearch(trigger);
    await userEvent.keyboard('p{Backspace}');
    await userEvent.hover(await screen.findByRole('option', { name: /^Priya Shah/ }));
    await userEvent.keyboard('{Enter}');
    await closed();
    expect(trigger.textContent).toContain('Priya Shah');

    await openSearch(trigger);
    await userEvent.keyboard('p{Backspace}{ArrowDown}{Enter}');
    await closed();
    expect(trigger.textContent).toContain('Jordan Lee');

    await openSearch(trigger);
    await userEvent.keyboard('z');
    await screen.findByText(exactTextContent('No one in Labs matches “z”'));
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(trigger.textContent).toContain('Delete with my account'));
  });

  test('a workspace with no one to hand it to and a blocker on deleting it is shown as waiting on that blocker, not as needing a new Owner', async () => {
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      soleOwnedWorkspaces: [
        { ...LABS, subscription: null, brainCount: 2, deletionBlocker: null },
        {
          workspaceId: 'ws_alone',
          name: 'Alone',
          subscription: null,
          brainCount: 1,
          deletionBlocker: { reason: 'setup_unfinished' },
        },
      ],
    });

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Labs' }));
    await userEvent.click(await screen.findByRole('option', { name: /^Priya Shah/ }));

    const card = within(dialog).getByRole('button', { name: /^Workspaces only you own/ });
    await waitFor(() => expect(card.textContent).toContain("1 can't be deleted yet"));
    expect(card.textContent).not.toContain('needs a new Owner');
    expect(lines(dialog)).not.toContain('Pick a new Owner for each workspace to continue.');
    expect(lines(dialog)).toContain(
      "A brain in it is still being set up, so it can't be deleted right now. Try again once it's ready.",
    );
    expect(within(dialog).getByRole('button', { name: 'Email me a code' })).toBeDisabled();
  });

  test('a brain row says where the brain is, and its picker starts with no pick checked and lists its people with their role before the rest of its workspace', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    const brains = await openBrains(dialog);
    expect(
      within(brains)
        .getAllByRole('listitem')
        .map(
          (row) =>
            within(row).getByText(
              (_, element) =>
                element?.tagName === 'SPAN' && (element.textContent ?? '').startsWith('in Labs'),
            ).textContent,
        ),
    ).toEqual(['in Labs · 2 people', 'in Labs']);

    await openSearch(within(brains).getByRole('combobox', { name: 'What happens to Roadmap' }));

    const options = screen.getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      'PPriya Shahpriya@example.comEditor',
      'JJordan Leejordan@example.comViewer',
      'SSam Riverasam@example.comMember',
      'Delete with my account',
    ]);
    expect(options.filter((option) => option.getAttribute('aria-selected') === 'true')).toEqual([]);
    expect(people()).toEqual([
      { label: 'In Roadmap', people: ['priya@example.com', 'jordan@example.com'] },
      { label: 'Others in Labs', people: ['sam@example.com'] },
    ]);
  });

  test('the pages note says only other brains keep your writing once a brain is deleted, and drops the qualifier when it is handed over; with no Personal workspace only the email is named to come back', async () => {
    const { dialog } = await openDialog({
      ...PLAIN_PREVIEW,
      personalWorkspaces: [],
      workspaceMembers: [
        { workspaceId: ACME.workspaceId, members: [{ ...PRIYA, role: 'member' }] },
      ],
      deletedBrains: [
        {
          brainId: 'b0000022-0000-4000-8000-000000000000',
          name: 'Solo',
          workspaceId: ACME.workspaceId,
          workspaceName: 'Acme',
          people: [],
        },
      ],
      leavingWorkspaces: [{ workspaceId: ACME.workspaceId, name: 'Acme', role: 'member' }],
    });
    expect(lines(dialog)).toContain(
      'Pages and comments you wrote in other brains stay, with your name.',
    );

    await openBrains(dialog);
    await choose(dialog, 'What happens to Solo', /^Priya Shah/);

    expect(lines(dialog)).toEqual([
      'You will be signed out everywhere: web, desktop app, CLI and connected agents. Pick who takes over what only you own.',
      'New Owners take over when your account is deleted. Until then nothing changes.',
      'You leave Acme. Its members can invite you back.',
      'Pages and comments you wrote stay, with your name.',
      'You can come back by signing in with jane@example.com.',
      'Only want to leave a workspace? Go to Workspaces. How account deletion works',
    ]);
  });

  const UNSENT_GO =
    "Comments, replies and comment edits that haven't been sent are deleted from this device.";
  const TRIED_STAY = 'Any that OpenKnowledge has already tried to send stay on this device.';

  async function seesLine(line: string) {
    const { dialog } = await openDialog(PLAIN_PREVIEW);
    await waitFor(() => expect(lines(dialog)).toContain(line), { timeout: 5_000 });
  }

  test('a comment that has not been sent is named among what goes, with its page', async () => {
    const session = await openCommentDraftSession({
      backendId: window.location.origin,
      brainKey: ACME.workspaceId as BrainKey,
      principalId: JANE.id,
      branch: 'main',
    });
    onTestFinished(() => purgeCommentDraftsForAccount(cloudAccountRef(JANE.id)));
    await queueCommentAwaitingDocument(session, {
      documentPath: 'notes/launch-plan.md',
      draftId: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      clientCreatedAt: Date.now(),
      displayDraft: { body: 'Half a thought', mentions: [], visibility: 'private' },
    });

    await seesLine(`${UNSENT_GO} This includes comments on launch-plan. ${TRIED_STAY}`);
  });

  test('an unfinished comment on a page that the app does not know is among what goes', async () => {
    onTestFinished(() => purgeCommentDraftsForAccount(cloudAccountRef(JANE.id)));
    await leaveUnfinishedComment(JANE.id);

    await seesLine(`${UNSENT_GO} ${TRIED_STAY}`);
  });

  test('says that unsent comments go when it cannot check for them', async () => {
    const opens = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('Storage is blocked', 'SecurityError');
    });
    onTestFinished(() => opens.mockRestore());

    await seesLine(
      `OpenKnowledge couldn't check for comments, replies and comment edits that haven't been sent. Deleting your account deletes any it can reach. ${TRIED_STAY}`,
    );
  });

  test('a workspace deleted with the account takes its brains off the list, promises nothing about writing there, and names each subscription that ends', async () => {
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      personalWorkspaces: [JANE_PERSONAL],
      soleOwnedWorkspaces: OWNER_PREVIEW.soleOwnedWorkspaces.map((workspace) =>
        workspace.workspaceId === LABS.workspaceId
          ? { ...workspace, subscription: { planId: 'team', planName: 'Team', status: 'active' } }
          : workspace,
      ),
    });
    expect(within(dialog).getByRole('button', { name: /^Brains only you own · 2/ })).toBeTruthy();
    expect(lines(dialog)).toContain(
      "Your Max subscription ends today and won't renew. Any refund follows §7 of the Self-Serve Terms.",
    );

    await choose(dialog, 'What happens to Labs', /^Delete with my account$/);

    expect(within(dialog).queryByRole('button', { name: /^Brains only you own/ })).toBeNull();
    const shown = lines(dialog);
    expect(shown.some((line) => line?.startsWith('Pages and comments you wrote'))).toBe(false);
    expect(shown.filter((line) => line?.includes('subscription'))).toEqual([
      "The Max subscription of Jane Doe ends today and won't renew. Any refund follows §7 of the Self-Serve Terms.",
      "The Team subscription of Labs ends today and won't renew. Any refund follows §7 of the Self-Serve Terms.",
    ]);
  });

  test('Delete account sends each choice, and a new Owner who left since the preview is dropped until another is picked, for a workspace and for a brain', async () => {
    const { dialog, state, posts } = await openDialog(OWNER_PREVIEW);
    const navigations = catchPageNavigations();
    const brainsCard = within(dialog).getByRole('button', { name: /^Brains only you own/ });
    await choose(dialog, 'What happens to Labs', /^Priya Shah/);
    await choose(dialog, 'What happens to Alone', /^Delete with my account$/);
    await openBrains(dialog);
    expect(brainsCard.textContent).toContain('2 deleted');
    await choose(dialog, 'What happens to Roadmap', /^Priya Shah/);
    expect(brainsCard.textContent).toContain('1 handed over · 1 deleted');
    await toCodeStep(dialog);
    const fresh: AccountDeletionPreview = {
      ...OWNER_PREVIEW,
      digest: 'digest-fresh',
      workspaceMembers: [
        {
          workspaceId: LABS.workspaceId,
          members: [
            { ...JORDAN, role: 'member' },
            { ...SAM, role: 'member' },
          ],
        },
        { workspaceId: 'ws_alone', members: [] },
      ],
      deletedBrains: OWNER_PREVIEW.deletedBrains.map((brain) => ({
        ...brain,
        people: brain.people.filter((person) => person.userId !== PRIYA.userId),
      })),
    };
    state.deletionAnswers.push(refusal(409, 'preview_changed', { preview: fresh }));

    await submitCode(dialog, '123456');

    await within(dialog).findByText(
      'What deleting your account changes is different now. Review it, then continue.',
    );
    for (const card of [/^Workspaces only you own/, /^Brains only you own/])
      expect(within(dialog).getByRole('button', { name: card }).textContent).toContain(
        '1 needs a new Owner',
      );
    const roadmap = within(dialog).getByRole('combobox', { name: 'What happens to Roadmap' });
    expect(roadmap).toBeVisible();
    expect(roadmap.textContent).toBe('Pick a new Owner');
    expect(roadmap).toHaveAccessibleDescription(
      "The new Owner you picked can't take it over anymore. Pick another, or delete it with your account.",
    );
    const next = within(dialog).getByRole('button', { name: 'Continue' });
    await choose(dialog, 'What happens to Labs', /^Jordan Lee/);
    expect(next).toBeDisabled();
    await choose(dialog, 'What happens to Roadmap', /^Delete with my account$/);
    expect(next).toBeEnabled();
    await choose(dialog, 'What happens to Roadmap', /^Sam Rivera/);
    await userEvent.click(next);
    await submitCode(dialog, '123456');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(posts('/v1/me/deletion/code').map((request) => request.body)).toEqual([{}]);
    const roadmapId = OWNER_PREVIEW.deletedBrains[0]?.brainId;
    expect(posts('/v1/me/deletion').map((request) => request.body)).toEqual([
      {
        code: '123456',
        digest: 'digest-owner',
        workspaces: [
          { workspaceId: LABS.workspaceId, action: 'hand_over', newOwnerId: PRIYA.userId },
          { workspaceId: 'ws_alone', action: 'delete' },
        ],
        brains: [{ brainId: roadmapId, newOwnerId: PRIYA.userId }],
      },
      {
        code: '123456',
        digest: 'digest-fresh',
        workspaces: [
          { workspaceId: LABS.workspaceId, action: 'hand_over', newOwnerId: JORDAN.userId },
          { workspaceId: 'ws_alone', action: 'delete' },
        ],
        brains: [{ brainId: roadmapId, newOwnerId: SAM.userId }],
      },
    ]);
  });

  test('Cancel after picking sends nothing, and reopening starts with no picks', async () => {
    const { dialog, state } = await openDialog(OWNER_PREVIEW);
    await choose(dialog, 'What happens to Labs', /^Priya Shah/);

    await cancel(dialog);
    const reopened = await askToDelete();
    await within(reopened).findByText('2 need a new Owner');

    expect(state.requests.filter((request) => request.method !== 'GET')).toEqual([]);
    expect(within(reopened).getByRole('button', { name: 'Email me a code' })).toBeDisabled();
  });

  test('returns to the Owner choices when a handover would exceed the ownership limit', async () => {
    const { dialog, state, posts } = await openDialog(OWNER_PREVIEW);
    const navigations = catchPageNavigations();
    await choose(dialog, 'What happens to Labs', /^Priya Shah/);
    await choose(dialog, 'What happens to Alone', /^Delete with my account$/);
    await toCodeStep(dialog);
    state.deletionAnswers.push(refusal(409, 'OWNED_WORKSPACE_LIMIT', { newOwnerId: PRIYA.userId }));

    await submitCode(dialog, '123456');

    const review = within(dialog);
    await waitFor(() =>
      expect(lines(dialog)).toContain(
        'Priya Shah would own too many workspaces. Choose another Owner.',
      ),
    );
    await waitFor(() =>
      expect(document.activeElement?.textContent).toBe(
        'Priya Shah would own too many workspaces. Choose another Owner.',
      ),
    );
    expect(review.queryByRole('textbox', { name: 'Code' })).toBeNull();
    expect(review.getByRole('combobox', { name: 'What happens to Labs' })).toBeVisible();
    expect(navigations).toHaveLength(0);

    await choose(dialog, 'What happens to Labs', /^Jordan Lee/);
    await userEvent.click(review.getByRole('button', { name: 'Continue' }));
    expect(await review.findByRole('textbox', { name: 'Code' })).toHaveValue('123456');
    await userEvent.click(review.getByRole('button', { name: 'Delete account' }));
    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(posts('/v1/me/deletion/code')).toHaveLength(1);
    expect(posts('/v1/me/deletion').at(-1)?.body).toMatchObject({
      code: '123456',
      workspaces: [
        { workspaceId: LABS.workspaceId, action: 'hand_over', newOwnerId: JORDAN.userId },
        { workspaceId: 'ws_alone', action: 'delete' },
      ],
    });
  });

  test('an ownership limit is no longer shown once the workspace picked for that person leaves the list', async () => {
    const limit = 'Priya Shah would own too many workspaces. Choose another Owner.';
    const preview: AccountDeletionPreview = {
      ...OWNER_PREVIEW,
      workspaceMembers: [
        { workspaceId: LABS.workspaceId, members: [{ ...PRIYA, role: 'admin' }] },
        { workspaceId: 'ws_alone', members: [{ ...PRIYA, role: 'member' }] },
      ],
    };
    const { dialog, state } = await openDialog(preview);
    await choose(dialog, 'What happens to Labs', /^Priya Shah/);
    await choose(dialog, 'What happens to Alone', /^Delete with my account$/);
    await toCodeStep(dialog);
    state.deletionAnswers.push(refusal(409, 'OWNED_WORKSPACE_LIMIT', { newOwnerId: PRIYA.userId }));
    await submitCode(dialog, '123456');
    await waitFor(() => expect(lines(dialog)).toContain(limit));

    state.preview = {
      ...preview,
      digest: 'digest-fresh',
      soleOwnedWorkspaces: preview.soleOwnedWorkspaces.filter(
        ({ workspaceId }) => workspaceId !== LABS.workspaceId,
      ),
      deletedBrains: [],
    };
    await cancel(dialog);
    const reopened = await askToDelete();
    await within(reopened).findByRole('button', { name: /^Workspaces only you own · 1/ });
    expect(lines(reopened)).not.toContain(limit);
    expect(within(reopened).getByRole('button', { name: 'Continue' })).toBeEnabled();
  });

  test('a workspace that cannot be deleted here says why, whatever the reason, and offers only a new Owner', async () => {
    const blocked = [
      {
        name: 'Large',
        deletionBlocker: { reason: 'workspace_deletion_limit', maximum: 32 },
        note: "It has more than 32 brains, so it can't be deleted here. Contact support@openknowledge.com.",
      },
      {
        name: 'Changing',
        deletionBlocker: { reason: 'changes_pending' },
        note: "Access changes in it are still being applied, so it can't be deleted right now. Try again in a few minutes.",
      },
      {
        name: 'New',
        deletionBlocker: { reason: 'setup_unfinished' },
        note: "A brain in it is still being set up, so it can't be deleted right now. Try again once it's ready.",
      },
      {
        name: 'Stuck',
        deletionBlocker: { reason: 'brain_access_blocked' },
        note: "An earlier access change to a brain in it needs a fix first, so it can't be deleted here. Contact support@openknowledge.com.",
      },
    ] as const;
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      soleOwnedWorkspaces: blocked.map(({ name, deletionBlocker }) => ({
        workspaceId: `ws_${name}`,
        name,
        subscription: null,
        brainCount: 2,
        deletionBlocker,
      })),
      workspaceMembers: blocked.map(({ name }) => ({
        workspaceId: `ws_${name}`,
        members: [{ ...PRIYA, role: 'admin' }],
      })),
      deletedBrains: [],
    });

    for (const { name, note } of blocked) {
      const picker = within(dialog).getByRole('combobox', { name: `What happens to ${name}` });
      expect(picker, name).toHaveAccessibleDescription(note);
      expect(within(dialog).getByText(exactTextContent(note)), name).toBeVisible();
    }
    await openSearch(within(dialog).getByRole('combobox', { name: 'What happens to Large' }));
    expect(screen.getByRole('option', { name: 'Delete with my account' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(people()).toEqual([{ label: 'Admins', people: ['priya@example.com'] }]);
  });

  test('workspaces chosen for deletion with more brains together than one deletion takes keep the code back and say to hand some over', async () => {
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      soleOwnedWorkspaces: [
        { ...LABS, subscription: null, brainCount: 20, deletionBlocker: null },
        {
          workspaceId: 'ws_alone',
          name: 'Alone',
          subscription: null,
          brainCount: 13,
          deletionBlocker: null,
        },
      ],
    });
    const send = within(dialog).getByRole('button', { name: 'Email me a code' });
    const note =
      'The workspaces you chose to delete have more than 32 brains together. Pick a new Owner for some of them, or email cancel@inkeep.com from the email address you sign in with.';
    await choose(dialog, 'What happens to Labs', /^Delete with my account$/);
    await choose(dialog, 'What happens to Alone', /^Delete with my account$/);

    expect(lines(dialog)).toContain(note);
    expect(send).toBeDisabled();
  });

  test('more brains of one workspace left to be deleted than the limit keep the code back, open the list and say to hand some over', async () => {
    const many = Array.from({ length: 33 }, (_, index) => ({
      brainId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `Brain ${index}`,
      workspaceId: LABS.workspaceId,
      workspaceName: 'Labs',
      people: [],
    }));
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      soleOwnedWorkspaces: [],
      deletedBrains: many,
    });
    const send = within(dialog).getByRole('button', { name: 'Email me a code' });
    const note =
      'More than 32 brains of Labs would be deleted with your account. Pick a new Owner for some of them, or email cancel@inkeep.com from the email address you sign in with.';

    expect(send).toBeDisabled();
    expect(lines(dialog)).toContain(note);
    expect(within(dialog).getByRole('list', { name: /^Brains only you own/ })).toBeVisible();
  });
});
