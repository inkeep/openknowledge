import { DESKTOP_CLIENT_ID } from '@inkeep/openknowledge-core/cloud-constants';
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ShellRouterContext } from '@/cloud-web/router-context';
import { ShellSignOutQuestions } from '@/cloud-web/use-shell-sign-out';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import type { AccountSession } from '@/lib/data/session-actions';
import { SETTINGS_API_ACCOUNT, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { SessionListIncomplete } from '@/lib/data/settings-reads';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { isolateBroadcastChannels } from '@/test-utils/broadcast-channels.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { AccountSessionsSection } from './AccountSessionsSection';

reduceMotionInThisFile();

type AppSession = Extract<AccountSession, { kind: 'app' }>;

const BROWSER: AccountSession = {
  kind: 'browser',
  id: 'browser-synthetic',
  current: false,
  createdAt: '2026-11-10T16:30:00.000Z',
  lastActiveAt: '2026-11-14T16:30:00.000Z',
  expiresAt: '2026-12-12T16:30:00.000Z',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0 Safari/537.36',
};

const APP: AppSession = {
  kind: 'app',
  id: 'app-synthetic',
  current: false,
  createdAt: '2026-11-12T16:30:00.000Z',
  lastActiveAt: '2026-11-12T16:30:00.000Z',
  expiresAt: '2026-12-12T16:30:00.000Z',
  clientId: 'synthetic-app',
  name: 'Notebook',
  icon: null,
  trust: 'unverified',
};

const SECOND_APP_SIGN_IN: AppSession = {
  ...APP,
  id: 'second-sign-in',
};

const THIS_DESKTOP_SESSION = {
  ...APP,
  current: true,
  clientId: DESKTOP_CLIENT_ID,
  name: 'OpenKnowledge Desktop',
  trust: 'first_party',
} satisfies AppSession;

type SessionRouteContext = Pick<ShellRouterContext, 'windowKind'>;

function mountSessions(items: AccountSession[] = [APP], context: SessionRouteContext = {}) {
  const routeTree = createRootRouteWithContext<SessionRouteContext>()({
    component: () => (
      <ShellSignOutQuestions>
        <AccountSessionsSection accountId={SETTINGS_API_ACCOUNT.id} />
      </ShellSignOutQuestions>
    ),
  });
  const router = createRouter({
    routeTree,
    context,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return mountSettingsSection(() => <RouterProvider router={router} />, {
    sessions: { items, nextCursor: null },
  });
}

async function askToSignOut(name: string) {
  await userEvent.click(await screen.findByRole('button', { name: `Sign out ${name}` }));
  return screen.findByRole('alertdialog', { name: `Sign out ${name}?` });
}

async function confirmSignOut(name: string) {
  const dialog = await askToSignOut(name);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
}

function requestsOf(fake: SettingsApiFake, operation: 'me.sessions.list' | 'me.sessions.end') {
  return fake.requests.filter((request) => request.operation === operation);
}

describe('account sessions', () => {
  function manyApps(count: number) {
    return Array.from({ length: count }, (_, index): AccountSession => {
      const number = String(index).padStart(3, '0');
      return {
        ...APP,
        id: `app-${number}`,
        clientId: `synthetic-app-${number}`,
        name: `App ${number}`,
      };
    });
  }

  function failLaterPages(times: () => boolean) {
    const laterPageRequests: string[] = [];
    routePublicApiRequests(window, async (_scope, url, init) => {
      const address = new URL(url, location.origin);
      if (address.pathname === '/v1/me/sessions' && address.searchParams.has('cursor')) {
        laterPageRequests.push(address.search);
        if (times())
          return Response.json(
            { code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' },
            { status: 503 },
          );
      }
      return fetch(url, init);
    });
    return laterPageRequests;
  }

  test('lists every session past the first page, also when reading a later page failed once', async () => {
    retryReadsAtOnce();
    let failures = 1;
    mountSessions(manyApps(130));
    const laterPageRequests = failLaterPages(() => failures-- > 0);

    await expect.element(page.getByRole('button', { name: 'Sign out App 129' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign out App 000' })).toBeVisible();
    expect(laterPageRequests).toHaveLength(2);
    expect(screen.queryByText(/Only some of your sessions loaded/)).toBeNull();
  });

  test('keeps the sessions it read when a later page keeps failing, records the failure, holds sign-out of other sessions, and Try again reads them all with focus on the list', async () => {
    retryReadsAtOnce();
    let failing = true;
    const { queries } = mountSessions(manyApps(130));
    failLaterPages(() => failing);

    await expect
      .element(
        page.getByText(
          'Only some of your sessions loaded. Load them all to sign out other sessions.',
        ),
      )
      .toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign out App 000' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Sign out App 129' })).toBeNull();
    expect(screen.queryByText("Couldn't load sessions.")).toBeNull();
    expect(
      queries.getQueryState(settingsKeys(SETTINGS_API_ACCOUNT.id).sessions())?.error,
    ).toBeInstanceOf(SessionListIncomplete);

    failing = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('button', { name: 'Sign out App 129' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Sign out App 000' })).toBeEnabled();
    expect(screen.queryByText(/Only some of your sessions loaded/)).toBeNull();
    await expect.poll(() => document.activeElement?.tagName).toMatch(/^H[1-6]$/);
  });

  test('signs out this session through the desktop bridge', async () => {
    const standIn = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: {
        signOutPending: () => ({ pending: 0, uploading: 0, online: true }),
        signOut: () => ({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false }),
      },
    });
    mountSessions([THIS_DESKTOP_SESSION], { windowKind: 'main' });
    isolateBroadcastChannels();
    const navigations = catchPageNavigations();
    const routed = globalThis.fetch;
    const browserSignOutRequests: string[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.pathname !== '/auth/sign-out') return routed(input, init);
      browserSignOutRequests.push(url.pathname);
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    await userEvent.click(
      await screen.findByRole('button', { name: 'Sign out OpenKnowledge Desktop, this session' }),
    );

    await waitFor(() => {
      expect(browserSignOutRequests).toEqual([]);
      expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']);
    });
    expect(standIn.requests.signOut).toEqual([{ pending: 'keep' }]);
  });

  test('Escape from the upload warning returns focus to Sign out on this session', async () => {
    const standIn = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: { signOutPending: () => ({ pending: 1, uploading: 1, online: true }) },
    });
    mountSessions([THIS_DESKTOP_SESSION], { windowKind: 'main' });
    const trigger = await screen.findByRole('button', {
      name: 'Sign out OpenKnowledge Desktop, this session',
    });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = await screen.findByRole('alertdialog', {
      name: "Some files haven't finished uploading",
    });
    const keep = within(dialog).getByRole('button', { name: 'Keep for next time' });
    await expect.poll(() => document.activeElement).toBe(keep);

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await expect.poll(() => document.activeElement).toBe(trigger);
    expect(standIn.requests.signOut).toEqual([]);
  });

  test('returns keyboard focus to the session action when cancelling, then signs the app out, removes its row and announces success', async () => {
    mountSessions();
    const trigger = await screen.findByRole('button', { name: 'Sign out Notebook' });
    await userEvent.tab();
    expect(trigger).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    const dialog = await screen.findByRole('alertdialog', { name: 'Sign out Notebook?' });
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus(),
    );
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(trigger).toHaveFocus();

    await confirmSignOut('Notebook');
    await waitFor(() =>
      expect(screen.getByText('Signed out').closest('[aria-live="polite"]')).not.toBeNull(),
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Sign out Notebook' })).toBeNull(),
    );
  });

  test('groups apps by client id and browsers by derived name, keeping this session first, and names an app that gave no name', async () => {
    mountSessions([
      { ...APP, id: 'app-one-a', clientId: 'app-one', name: 'Shared name' },
      { ...APP, id: 'app-one-b', clientId: 'app-one', name: 'Shared name' },
      { ...APP, id: 'app-two', clientId: 'app-two', name: 'Shared name' },
      { ...APP, id: 'app-unnamed', clientId: 'app-unnamed', name: null },
      BROWSER,
      {
        ...BROWSER,
        id: 'browser-second',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36',
      },
      { ...BROWSER, id: 'browser-current', current: true },
      { ...BROWSER, id: 'browser-unknown-a', userAgent: null },
      {
        ...BROWSER,
        id: 'browser-unknown-b',
        userAgent: 'synthetic unknown',
      },
    ]);
    await screen.findByRole('button', { name: 'Sign out Chrome on macOS, this session' });
    const region = screen.getByRole('region', { name: 'Sessions' });
    expect(within(region).getAllByRole('button')[0]).toHaveAccessibleName(
      'Sign out Chrome on macOS, this session',
    );
    expect(within(region).getByText('This session')).toBeVisible();
    expect(within(region).getAllByRole('button', { name: 'Sign out Shared name' })).toHaveLength(2);
    expect(
      within(region).getAllByRole('button', { name: 'Sign out Chrome on macOS' }),
    ).toHaveLength(1);
    expect(within(region).getAllByRole('button', { name: 'Sign out Browser' })).toHaveLength(1);
    expect(within(region).getByRole('button', { name: 'Sign out Unnamed app' })).toBeVisible();
    expect(within(region).getByText('Unnamed app').parentElement?.textContent).toBe(
      'Unnamed appUnverified',
    );
  });

  test.each([
    {
      signIns: 'one sign-in',
      count: 1,
      descriptions: {
        'Chrome on macOS': "You'll need to sign in again in that browser.",
        'CLI name': "You'll need to sign in again from the CLI.",
        'Desktop name': "You'll need to sign in again in OpenKnowledge Desktop.",
        'OpenKnowledge Desktop': 'That OpenKnowledge Desktop session will be signed out.',
      },
    },
    {
      signIns: 'several sign-ins',
      count: 2,
      descriptions: {
        'Chrome on macOS':
          'This signs out all 2 Chrome on macOS sign-ins. They may be on different devices.',
        'CLI name':
          "This signs out all 2 CLI name sign-ins. You'll need to sign in again from the CLI.",
        'Desktop name':
          "This signs out all 2 Desktop name sign-ins. You'll need to sign in again in OpenKnowledge Desktop.",
        'OpenKnowledge Desktop': 'This signs out all 2 OpenKnowledge Desktop sign-ins.',
      },
    },
  ])(
    'says what signing out $signIns of a browser, the CLI, the desktop app and any other app means, whatever an app calls itself',
    async ({ count, descriptions }) => {
      mountSessions(
        Array.from({ length: count }, (_, index): AccountSession[] => [
          { ...BROWSER, id: `browser-${index}` },
          { ...APP, id: `cli-${index}`, clientId: 'ok-cli', name: 'CLI name' },
          { ...APP, id: `desktop-${index}`, clientId: DESKTOP_CLIENT_ID, name: 'Desktop name' },
          { ...APP, id: `other-${index}`, name: 'OpenKnowledge Desktop' },
        ]).flat(),
      );
      for (const [name, description] of Object.entries(descriptions)) {
        const dialog = await askToSignOut(name);
        expect(dialog, name).toHaveAccessibleDescription(description);
        await userEvent.keyboard('{Escape}');
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      }
    },
  );

  test('marks the built-in apps as official and the listed apps by their site, and no lookalike', async () => {
    const verified = (id: string, clientId: string, name = 'Notebook'): AppSession => ({
      ...APP,
      id,
      clientId,
      name,
      trust: 'verified_domain',
    });
    mountSessions([
      { ...APP, id: 'cli', clientId: 'ok-cli', name: 'Built-in CLI', trust: 'first_party' },
      {
        ...APP,
        id: 'desktop',
        clientId: 'ok-desktop',
        name: 'Built-in desktop',
        trust: 'first_party',
      },
      verified('claude', 'https://claude.ai/oauth/claude-code-client-metadata', 'Claude Code'),
      verified('chatgpt', 'https://chatgpt.com/oauth/codex/client.json', 'Codex'),
      { ...BROWSER, lastActiveAt: APP.lastActiveAt },
      APP,
      {
        ...APP,
        id: 'unverified',
        clientId: 'https://notes.example/client.json',
        name: 'Note\u202es\u0007',
      },
      { ...APP, id: 'claims-claude', clientId: 'https://claude.ai/oauth/other-client-metadata' },
      { ...APP, id: 'claims-desktop', clientId: 'lookalike', name: 'OpenKnowledge Desktop' },
      verified('no-url', 'not a URL'),
      verified('data-url', 'data:application/json,{}'),
      verified('unlisted', 'https://notes.example/oauth/client.json'),
      verified('longer-host', 'https://claude.ai.example/client.json'),
      verified('subdomain', 'https://apps.chatgpt.com/client.json'),
      verified(
        'unlisted-desktop',
        'https://lookalike.example/client.json',
        'OpenKnowledge Desktop',
      ),
    ]);
    const action = await screen.findByRole('button', { name: 'Sign out Built-in CLI' });
    expect(screen.getAllByRole('button', { name: /^Sign out / })).toHaveLength(15);
    const unverified = screen.getAllByText('Unverified');
    expect(unverified.map((badge) => badge.parentElement?.textContent)).toEqual([
      'NotebookUnverified',
      'Note\\u202es\\u0007Unverified',
      'NotebookUnverified',
      'OpenKnowledge DesktopUnverified',
      'NotebookUnverified',
      'NotebookUnverified',
      'NotebookUnverified',
      'NotebookUnverified',
      'NotebookUnverified',
      'OpenKnowledge DesktopUnverified',
    ]);
    for (const badge of unverified) expect(badge).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign out Note\\u202es\\u0007' })).toBeVisible();
    const [mark, ...marks] = screen.getAllByRole('img');
    if (mark === undefined) throw new Error('no app is marked');
    expect(
      [mark, ...marks].map((each) => [
        each.parentElement?.textContent,
        each.getAttribute('aria-label'),
      ]),
    ).toEqual([
      ['Built-in CLI', 'Official OpenKnowledge app'],
      ['Built-in desktop', 'Official OpenKnowledge app'],
      ['Claude Code', 'By claude.ai'],
      ['Codex', 'By chatgpt.com'],
    ]);

    await userEvent.hover(mark);
    expect(await screen.findByText('Official OpenKnowledge app')).toBeVisible();
    await userEvent.unhover(mark);
    await waitFor(() => expect(screen.queryByText('Official OpenKnowledge app')).toBeNull());
    await userEvent.tab();
    expect(mark).toHaveFocus();
    expect(await screen.findByText('Official OpenKnowledge app')).toBeVisible();
    expect(mark).toHaveAccessibleName('Official OpenKnowledge app');
    expect(mark).not.toHaveAccessibleDescription();
    await userEvent.tab();
    expect(action).toHaveFocus();
  });

  test('gives the full name in the row and keeps the sign-out dialog readable and its buttons in reach for an app with a very long name and control characters', async () => {
    const words = `${'notes'.repeat(20)}${' notes'.repeat(800)}`;
    mountSessions([{ ...APP, name: `Note\u202es\u0007${words}` }]);
    const shown = `Note\\u202es\\u0007${words}`;
    await expect.element(page.getByText(shown, { exact: true })).toHaveAttribute('title', shown);
    const dialog = page.elementLocator(await askToSignOut(shown));

    await expect
      .element(dialog)
      .toHaveAccessibleDescription(`That ${shown} session will be signed out.`);
    await expect
      .element(dialog.getByRole('heading', { name: `Sign out ${shown}?` }))
      .toBeInViewport();
    const text = dialog.getByRole('group', { name: `Sign out ${shown}?` });
    await expect.element(text).toBeVisible();
    expect(text.element().scrollWidth).toBe(text.element().clientWidth);
    for (const name of ['Cancel', 'Sign out'])
      await expect
        .element(dialog.getByRole('button', { name, exact: true }))
        .toBeInViewport({ ratio: 1 });
  });

  test('a sign-out that fails, also when it is asked again after a lost answer, keeps the session and the dialog, and one that finds the session gone counts as signed out', async () => {
    const { fake } = mountSessions();
    const dialog = await askToSignOut('Notebook');
    const confirm = within(dialog).getByRole('button', { name: 'Sign out' });
    const lost = { answer: 'none', applied: false } as const;
    const refused = { status: 409 } as const;
    const attempts = [
      { failure: 'refused', answers: [refused] },
      {
        failure: 'answered by a server without the route',
        answers: [{ status: 404, message: 'Route not found' }],
      },
      { failure: 'lost, then refused', answers: [lost, refused] },
      { failure: 'lost twice', answers: [lost, lost] },
    ] as const;
    let sent = 0;
    for (const { failure, answers } of attempts) {
      for (const answer of answers) fake.failNext('me.sessions.end', answer);
      sent += answers.length;
      await userEvent.click(confirm);
      await waitFor(() => expect(requestsOf(fake, 'me.sessions.end'), failure).toHaveLength(sent));
      await waitFor(() =>
        expect(within(dialog).getByRole('alert'), failure).toHaveTextContent(
          "Couldn't sign out. Try again.",
        ),
      );
      await waitFor(() => expect(confirm).toBeEnabled());
      expect(fake.sessions.items, failure).toEqual([APP]);
      expect(screen.queryByText('Signed out'), failure).toBeNull();
    }
    expect(requestsOf(fake, 'me.sessions.end')).toHaveLength(sent);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Sign out Notebook' })).toBeVisible();

    fake.failNext('me.sessions.end', { status: 404, applied: true });
    const again = await askToSignOut('Notebook');
    expect(within(again).queryByRole('alert')).toBeNull();
    await userEvent.click(within(again).getByRole('button', { name: 'Sign out' }));
    await screen.findByText('Signed out');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Sign out Notebook' })).toBeNull();
    expect(requestsOf(fake, 'me.sessions.end')).toHaveLength(sent + 1);
  });

  test('orders groups by last use and describes activity without sign-in dates', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 19, 12));
    const at = (year: number, month: number, day: number) =>
      new Date(year, month - 1, day, 10).toISOString();
    mountSessions([
      { ...APP, id: 'older-in-group', lastActiveAt: at(2026, 10, 1) },
      {
        ...APP,
        id: 'last-year',
        clientId: 'last-year',
        name: 'Last year',
        lastActiveAt: at(2025, 12, 31),
      },
      { ...BROWSER, current: true, lastActiveAt: at(2025, 1, 1) },
      { ...APP, id: 'today', lastActiveAt: at(2026, 11, 19) },
      {
        ...APP,
        id: 'yesterday',
        clientId: 'yesterday',
        name: 'Yesterday app',
        lastActiveAt: at(2026, 11, 18),
      },
      {
        ...APP,
        id: 'this-year',
        clientId: 'this-year',
        name: 'This year',
        lastActiveAt: at(2026, 11, 7),
      },
    ]);
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    const region = screen.getByRole('region', { name: 'Sessions' });
    const actions = within(region).getAllByRole('button');
    expect(actions.map((action) => action.getAttribute('aria-label'))).toEqual([
      'Sign out Chrome on macOS, this session',
      'Sign out Notebook',
      'Sign out Yesterday app',
      'Sign out This year',
      'Sign out Last year',
    ]);
    const descriptions = [
      'Active now',
      'Last used today',
      'Last used yesterday',
      'Last used Nov 7',
      'Last used Dec 31, 2025',
    ];
    for (const [index, description] of descriptions.entries()) {
      expect(actions[index]).toHaveAccessibleDescription(description);
      expect(within(region).getByText(description)).toBeVisible();
    }
    expect(within(region).queryByText(/^Signed in /)).toBeNull();
    expect(within(region).queryByText(/sign-ins/)).toBeNull();
  });

  test('uses the refreshed list date after local midnight without remounting', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 19, 23, 50));
    const { fake, queries } = mountSessions([
      { ...APP, lastActiveAt: new Date(2026, 10, 19, 23, 40).toISOString() },
    ]);
    const action = await screen.findByRole('button', { name: 'Sign out Notebook' });
    expect(action).toHaveAccessibleDescription('Last used today');
    vi.setSystemTime(new Date(2026, 10, 20, 0, 10));
    fake.sessions.items.push({
      ...APP,
      id: 'after-midnight',
      clientId: 'after-midnight',
      name: 'New day app',
      lastActiveAt: new Date(2026, 10, 20, 0, 5).toISOString(),
    });
    await act(() =>
      queries.refetchQueries({ queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).sessions() }),
    );
    await waitFor(() => expect(action).toHaveAccessibleDescription('Last used yesterday'));
    expect(
      screen.getByRole('button', { name: 'Sign out New day app' }),
    ).toHaveAccessibleDescription('Last used today');
  });

  test('recognizes yesterday across a year boundary using local calendar days', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2027, 0, 1, 0, 10));
    mountSessions([{ ...APP, lastActiveAt: new Date(2026, 11, 31, 23, 50).toISOString() }]);
    expect(
      await screen.findByRole('button', { name: 'Sign out Notebook' }),
    ).toHaveAccessibleDescription('Last used yesterday');
  });

  test.each([
    { session: APP, name: 'Notebook', applied: true },
    { session: BROWSER, name: 'Chrome on macOS', applied: false },
  ])(
    'ends every $name sign-in, asks again for the one whose answer was lost (applied: $applied), and moves focus to the list',
    async ({ session, name, applied }) => {
      const { fake } = mountSessions([
        session,
        { ...session, id: 'second-sign-in' },
        { ...APP, id: 'untouched', clientId: 'untouched', name: 'Another app' },
      ]);
      await screen.findByRole('button', { name: `Sign out ${name}` });
      const reads = requestsOf(fake, 'me.sessions.list').length;
      fake.failNext('me.sessions.end', { answer: 'none', applied });
      await confirmSignOut(name);
      await screen.findByText('Signed out');
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(screen.queryByRole('button', { name: `Sign out ${name}` })).toBeNull();
      expect(screen.getByRole('button', { name: 'Sign out Another app' })).toBeVisible();
      expect(
        requestsOf(fake, 'me.sessions.end')
          .map(({ method, params }) => `${method} ${params.sessionId}`)
          .sort(),
      ).toEqual([`DELETE ${session.id}`, `DELETE ${session.id}`, 'DELETE second-sign-in'].sort());
      expect(fake.sessions.items).toEqual([expect.objectContaining({ id: 'untouched' })]);
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Sessions' })).toHaveFocus());
      await waitFor(() =>
        expect(requestsOf(fake, 'me.sessions.list').length).toBeGreaterThan(reads),
      );
    },
  );

  test('waits for every sign-out answer before refetching or showing a partial failure, which can then be retried', async () => {
    const { fake } = mountSessions([APP, SECOND_APP_SIGN_IN]);
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    const failed = fake.hold('me.sessions.end', { phase: 'answer' });
    const pending = fake.hold('me.sessions.end', { phase: 'answer' });
    onTestFinished(() => {
      failed.release();
      pending.release();
    });
    const failureAnswered = Promise.withResolvers<void>();
    routePublicApiRequests(window, async (_scope, url, init) => {
      const response = await fetch(url, init);
      if (init?.method === 'DELETE' && response.status === 409) {
        const body = await response.text();
        vi.spyOn(response, 'text').mockImplementation(async () => {
          failureAnswered.resolve();
          return body;
        });
      }
      return response;
    });
    fake.failNext('me.sessions.end', { status: 409 });
    const reads = requestsOf(fake, 'me.sessions.list').length;
    await confirmSignOut('Notebook');
    await Promise.all([failed.reached, pending.reached]);
    await act(async () => {
      failed.release();
      await failureAnswered.promise;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Signing out' })).toBeDisabled();
    expect(requestsOf(fake, 'me.sessions.list')).toHaveLength(reads);
    await act(async () => pending.release());
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent("Couldn't sign out. Try again."),
    );
    await waitFor(() =>
      expect(dialog).toHaveAccessibleDescription('That Notebook session will be signed out.'),
    );
    expect(requestsOf(fake, 'me.sessions.list').length).toBeGreaterThan(reads);
    expect(fake.sessions.items).toEqual([APP]);
    expect(screen.queryByText('Signed out')).toBeNull();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    await screen.findByText('Signed out');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Sign out Notebook' })).toBeNull();
  });

  test('confirms and ends the refreshed membership of the selected group', async () => {
    const { fake, queries } = mountSessions([APP, SECOND_APP_SIGN_IN]);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out Notebook' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Sign out Notebook?' });
    expect(dialog).toHaveAccessibleDescription('This signs out all 2 Notebook sign-ins.');
    fake.sessions.items.push(
      { ...APP, id: 'new-sign-in' },
      { ...APP, id: 'different-app', clientId: 'different-app' },
    );
    await act(() =>
      queries.refetchQueries({ queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).sessions() }),
    );
    await waitFor(() =>
      expect(dialog).toHaveAccessibleDescription('This signs out all 3 Notebook sign-ins.'),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    await screen.findByText('Signed out');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(fake.sessions.items).toEqual([expect.objectContaining({ id: 'different-app' })]);
    expect(screen.getByRole('button', { name: 'Sign out Notebook' })).toBeVisible();
  });

  test('keeps loaded sessions available after a background refresh fails', async () => {
    const { fake, queries } = mountSessions();
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    fake.failNext('me.sessions.list', { status: 403 });
    const queryKey = settingsKeys(SETTINGS_API_ACCOUNT.id).sessions();
    await act(() => queries.refetchQueries({ queryKey }));
    expect(queries.getQueryState(queryKey)?.status).toBe('error');
    expect(screen.queryByText("Couldn't load sessions.")).toBeNull();
    await confirmSignOut('Notebook');
    await screen.findByText('Signed out');
  });

  test('does not claim sign-out when the list hides an app connection that was not ended', async () => {
    const { fake, queries } = mountSessions();
    await screen.findByRole('button', { name: 'Sign out Notebook' });
    routePublicApiRequests(window, async (_scope, url, init) => {
      const response = await fetch(url, init);
      return new URL(url, location.origin).pathname === '/v1/me/sessions'
        ? Response.json({ items: [], nextCursor: null })
        : response;
    });
    fake.failNext('me.sessions.end', { answer: 'none', applied: false });
    fake.failNext('me.sessions.end', { status: 409 });
    await confirmSignOut('Notebook');
    const dialog = screen.getByRole('alertdialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent("Couldn't sign out. Try again."),
    );
    await waitFor(() =>
      expect(queries.getQueryData(settingsKeys(SETTINGS_API_ACCOUNT.id).sessions())).toEqual({
        items: [],
        nextCursor: null,
      }),
    );
    expect(fake.sessions.items).toEqual([APP]);
    expect(screen.queryByText('Signed out')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  });

  test('shows a failed load and lets Retry load the sessions', async () => {
    const { fake } = mountSessions();
    fake.failNext('me.sessions.list', { status: 403 });
    await screen.findByText("Couldn't load sessions.");
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Sign out Notebook' })).toBeVisible();
  });
});
