import {
  LAUNCHER_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { reportPageAccountChanged } from '@/lib/brain-session-ended';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { OFFERED_PLANS, SIGN_UP_TRIALS } from '@/lib/plan-offers.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentHostRoot } from './desktop-root-app';

const TOKEN = 't'.repeat(43);
const ADA = {
  id: 'user_ada_lovelace_000000000000000000',
  name: 'Ada',
  email: 'ada@example.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
};
const DELETED_ADA = { ...ADA, deactivatedAt: new Date(2026, 10, 13, 12).toISOString() };
const SIGNED_OUT = () => publicApiError(401, 'UNAUTHORIZED', 'Signed out');
const ADAS_SETUP = {
  '/v1/me': ADA,
  '/v1/me/settings': { settings: {} },
  '/v1/plans': { items: OFFERED_PLANS, nextCursor: null },
  '/v1/trial-offers': { items: SIGN_UP_TRIALS, nextCursor: null },
};
const EMPTY_LIST = () => Response.json({ items: [], nextCursor: null });

function openLauncher(
  pathname: string,
  search: string,
  answers: Readonly<Record<string, unknown>>,
  otherwise: () => Response,
): URL[] {
  const requests: URL[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    requests.push(url);
    return url.pathname in answers ? Response.json(answers[url.pathname]) : otherwise();
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <DocumentHostRoot launcherShell pathname={pathname} search={search} />
    </QueryClientProvider>,
  );
  return requests;
}

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('a signed-out person at the Cloud web launcher sees the welcome page at once, before any client is installed', async () => {
  openLauncher(
    '/',
    '',
    { '/auth/sign-in-methods': { socialProviders: ['google'], emailCode: false } },
    SIGNED_OUT,
  );

  expect(screen.getByRole('heading', { name: 'Continue to OpenKnowledge' })).toBeVisible();
  expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBeVisible();
  expect(() => clients()).toThrow();
});

test('an emailed brain invitation opened at the Cloud web launcher shows what it invites to, read with its token', async () => {
  const preview = '/v1/invitations/inv_brain_1';
  const requests = openLauncher(
    '/invitations/inv_brain_1',
    `?token=${TOKEN}`,
    {
      [preview]: {
        kind: 'brain',
        id: 'inv_brain_1',
        email: 'guest@example.test',
        workspaceName: 'Acme',
        brainName: 'Launch Notes',
        inviterName: 'Ada',
        role: 'editor',
        status: 'pending',
        expiresAt: '2099-01-01T00:00:00.000Z',
        viewer: 'signed_out',
      },
    },
    SIGNED_OUT,
  );

  expect(await screen.findByRole('heading', { level: 1, name: 'Launch Notes' })).toBeVisible();
  expect(
    requests.filter(({ pathname }) => pathname === preview).map(({ search }) => search),
  ).toEqual([`?token=${TOKEN}`]);
});

test('a person whose account was deleted who opens a workspace invitation at the Cloud web launcher is told so', async () => {
  openLauncher('/invitations/inv_1', '', { '/v1/me': DELETED_ADA }, () =>
    publicApiError(404, 'NOT_FOUND', 'Not found'),
  );

  expect(
    await screen.findByRole('heading', {
      level: 1,
      name: 'This account was deleted on November 13, 2026',
    }),
  ).toBeVisible();
});

test('a signed-in person at the Cloud web launcher reaches the create control on the setup page', async () => {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = LAUNCHER_SHELL_META_CONTENT;
  document.head.prepend(meta);
  const runnerUrl = location.href;
  history.replaceState(history.state, '', '/setup');
  onTestFinished(() => {
    history.replaceState(history.state, '', runnerUrl);
    meta.remove();
  });
  openLauncher('/setup', '', ADAS_SETUP, EMPTY_LIST);

  expect(await screen.findByTestId('setup-continue')).toBeVisible();
  expect(screen.queryByText(/could not be reached/)).toBeNull();
});

test('a page at the Cloud web launcher says nothing of edits when another account is signed in', async () => {
  startPageSessionAfresh();
  onTestFinished(startPageSessionAfresh);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  openLauncher('/setup', '', ADAS_SETUP, EMPTY_LIST);
  await screen.findByTestId('setup-continue');

  act(() => reportPageAccountChanged());

  expect(
    await screen.findByRole('dialog', {
      name: 'Reload to check your account',
      description: 'Reload to continue with the signed-in account.',
    }),
  ).toBeVisible();
});
