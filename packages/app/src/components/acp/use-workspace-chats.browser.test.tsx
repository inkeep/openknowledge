import type { OkAgentChat } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type BrainRef,
  type PlaceRef,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, assert, beforeAll, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { signedInSessionQueryOptions } from '@/cloud-web/shell-data';
import { localBrain } from '@/cloud-web/this-mac-home.test-helper';
import { HeaderHomePaneButtons, HeaderPaneButtons } from '@/components/HeaderPaneButtons';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { chooseChatScope, DEFAULT_CHAT_SCOPE } from '@/lib/acp/chat-history-filter';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import type { SessionAnswer } from '@/lib/data/clients/clients';
import { configuredClients, installClients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import {
  __resetPaneVisibilityStoreForTests,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ThreadHistoryPanel, ThreadHistorySearchProvider } from './ThreadHistoryPanel';
import { useWorkspaceChats } from './use-workspace-chats';

type ChatList = readonly OkAgentChat[] | null;

const main = { held: null as ChatList, hear: (_chats: ChatList) => {} };

function mainReports(chats: ChatList): void {
  main.held = chats;
  act(() => main.hear(chats));
}

beforeAll(() => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: 'darwin',
      config: { cloudServer: window.location.origin },
      agents: {
        endpoint: async () => ({ brainId: null, endpoint: null }),
        catalog: async () => null,
        chatList: {
          read: async () => main.held,
          onChange(listener: (chats: ChatList) => void) {
            main.hear = listener;
            return () => {};
          },
        },
      },
    },
  });
  return () => Reflect.deleteProperty(window, 'okDesktop');
});

const ACME = { workspaceId: 'wsp_acme', alias: 'acme', name: 'Acme' };
const DESIGN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const ENGINEERING = '3f2504e0-4f89-41d3-9a0c-0305e82c3302';
const ELSEWHERE = '3f2504e0-4f89-41d3-9a0c-0305e82c3303';

function defined<T>(value: T | undefined): T {
  assert.isDefined(value);
  return value;
}

const account = {
  server: defined(parseCloudServer(window.location.origin)),
  accountId: SETTINGS_API_ACCOUNT.id,
};
const acme: Extract<PlaceRef, { readonly host: 'cloud' }> = {
  host: 'cloud',
  account,
  workspaceId: ACME.workspaceId,
};
const design: BrainRef = { ...acme, brainId: defined(parseCloudBrainId(DESIGN)) };

function chat(
  title: string,
  brain: OkAgentChat['brain'],
  status: OkAgentChat['status'],
): OkAgentChat {
  return {
    threadId: title,
    title,
    agent: { source: 'registry', id: 'claude-acp', name: 'Claude' },
    status,
    archived: status === 'exited',
    lastActivityAt: 1,
    brain,
  };
}

const inBrain = (brainId: string) => ({ kind: 'cloud', brainId }) as const;

function History() {
  const workspace = useWorkspaceChats();
  return (
    <ThreadHistorySearchProvider scope="workspace-chats">
      <ThreadHistoryPanel
        sections={workspace?.sections ?? []}
        otherBrains={workspace?.otherBrains}
        scope={workspace?.scope}
        scopes={workspace?.scopes}
        listStatus={workspace === null ? 'loading' : 'loaded'}
        openThreadIds={new Set()}
        activeThreadId={null}
        onSelectChat={() => {}}
        mode="docked"
        panelId="workspace-chats"
        onDismiss={() => {}}
      />
    </ThreadHistorySearchProvider>
  );
}

const HIDDEN = { open: false, onScreen: false };

function renderWindow(header: ReactNode) {
  paneVisibilityStore.publish({ editor: null, agents: HIDDEN, terminal: null });
  renderWithI18n(
    <TooltipProvider>
      {header}
      <History />
    </TooltipProvider>,
  );
}

const agentsButton = (name: string) => page.getByRole('button', { name, exact: true });

async function expectListed(brains: readonly string[], needYou: number) {
  await expect
    .poll(() =>
      page
        .getByRole('heading', { level: 2 })
        .elements()
        .map((heading) => heading.textContent),
    )
    .toEqual(brains);
  expect(document.querySelectorAll('aside [data-thread-state="needs-you"]')).toHaveLength(needYou);
}

afterEach(() => {
  cleanup();
  mainReports(null);
  _resetAppliedWindowView();
  __resetPaneVisibilityStoreForTests();
  queryClient.clear();
  chooseChatScope(DEFAULT_CHAT_SCOPE);
});

test("a chat asking for approval in a brain this window never opened is listed and counted, and another workspace's is neither", async () => {
  installSettingsApi({
    workspaces: [ACME],
    brains: [
      { brainId: DESIGN, workspaceId: ACME.workspaceId, name: 'Design system', alias: 'design' },
      { brainId: ENGINEERING, workspaceId: ACME.workspaceId, name: 'Engineering', alias: 'eng' },
    ],
  });
  main.held = [
    chat('Audit buttons', inBrain(DESIGN), 'running'),
    chat('Draft the sync design', inBrain(ENGINEERING), 'running'),
    chat('Someone else', inBrain(ELSEWHERE), 'awaiting_permission'),
    chat('Start here', { kind: 'home', place: acme }, 'exited'),
    chat('Other Home', { kind: 'home', place: { host: 'device' } }, 'awaiting_permission'),
  ];
  noteAppliedReport({ kind: 'brain', brain: design, name: 'Design system' });
  renderWindow(<HeaderPaneButtons />);

  await expectListed(['Home', 'Design system', 'Engineering'], 0);
  await expect.element(agentsButton('Agents')).toBeVisible();

  mainReports([
    chat('Audit buttons', inBrain(DESIGN), 'auth_required'),
    chat('Draft the sync design', inBrain(ENGINEERING), 'awaiting_permission'),
    chat('Someone else', inBrain(ELSEWHERE), 'awaiting_permission'),
  ]);
  await expect.element(agentsButton('Agents, 2 chats need you')).toMatchTextContent('2');
  await expectListed(['Design system', 'Engineering'], 2);

  mainReports([chat('Draft the sync design', inBrain(ENGINEERING), 'awaiting_permission')]);
  await expect.element(agentsButton('Agents, 1 chat needs you')).toBeVisible();

  mainReports(null);
  await expect.element(agentsButton('Agents')).toBeVisible();
  await expectListed([], 0);
});

test('Home on this computer counts the chats of its folder brains, and the count follows the window to another place', async () => {
  queryClient.setQueryData(thisComputerBrainsReadOptions().queryKey, [
    localBrain('notes', 'Notes'),
    localBrain('recipes', 'Recipes'),
  ]);
  main.held = [
    chat('Plan', { kind: 'folder', projectId: 'recipes' }, 'awaiting_permission'),
    chat('In the shown brain', inBrain(DESIGN), 'awaiting_permission'),
  ];
  mainReports(main.held);
  noteAppliedReport({ kind: 'home', place: { host: 'device' } });
  renderWindow(
    <HeaderHomePaneButtons
      agents={{ pressed: false, onPress: () => {}, shortcutId: 'toggle-agent-panel' }}
      terminal={null}
      compact
    />,
  );
  await expect.element(agentsButton('Agents, 1 chat needs you')).toBeVisible();
  await expectListed(['Recipes'], 1);

  act(() => noteAppliedReport({ kind: 'brain', brain: design, name: 'Design system' }));
  await expectListed(['Design system'], 1);

  act(() => noteAppliedReport({ kind: 'other', place: null }));
  await expect.element(agentsButton('Agents')).toBeVisible();
});

test("while a workspace's brains load, and when they cannot be loaded, the list says so, keeps what it can name, and counts no chat it cannot place", async () => {
  const api = installSettingsApi({
    workspaces: [ACME],
    brains: [
      { brainId: DESIGN, workspaceId: ACME.workspaceId, name: 'Design system', alias: 'design' },
      { brainId: ENGINEERING, workspaceId: ACME.workspaceId, name: 'Engineering', alias: 'eng' },
    ],
  });
  const brainList = api.hold('brains.list', { phase: 'request' });
  api.failNext('brains.list', { status: 403 });
  main.held = [
    chat('Audit buttons', inBrain(DESIGN), 'running'),
    chat('Draft the sync design', inBrain(ENGINEERING), 'awaiting_permission'),
  ];
  mainReports(main.held);
  noteAppliedReport({ kind: 'brain', brain: design, name: 'Design system' });
  renderWindow(<HeaderPaneButtons />);

  const history = page.getByTestId('agent-thread-history-panel');
  await expect
    .element(history.getByRole('status').getByText('Loading chats from other brains…'))
    .toBeVisible();
  await expectListed(['Design system'], 0);
  await expect.element(agentsButton('Agents')).toBeVisible();

  brainList.release();
  await expect.element(history.getByText("Some brains' chats couldn't be loaded.")).toBeVisible();
  await expectListed(['Design system'], 0);
  await expect.element(agentsButton('Agents')).toBeVisible();

  await history.getByRole('button', { name: 'Try again' }).click();
  await expectListed(['Design system', 'Engineering'], 1);
  await expect.element(agentsButton('Agents, 1 chat needs you')).toBeVisible();
  await expect
    .element(history.getByText("Some brains' chats couldn't be loaded."))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole('searchbox')).toHaveFocus();
});

test('a brain list that cannot be loaded goes unmentioned when every chat is already listed', async () => {
  const api = installSettingsApi({ workspaces: [ACME] });
  api.failNext('brains.list', { status: 403 });
  main.held = [chat('Audit buttons', inBrain(DESIGN), 'running')];
  mainReports(main.held);
  noteAppliedReport({ kind: 'brain', brain: design, name: 'Design system' });
  renderWindow(<HeaderPaneButtons />);

  await expectListed(['Design system'], 0);
  await expect
    .poll(() =>
      queryClient
        .getQueryCache()
        .getAll()
        .map(({ state }) => state.status),
    )
    .toContain('error');
  await expect.element(page.getByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
});

const GLOBEX = { workspaceId: 'wsp_globex', alias: 'globex', name: 'Globex' };
const MINUTE = 60_000;

const scopeChoice = (name: string) =>
  page.getByRole('group', { name: 'Chats from' }).getByRole('menuitemradio', { name, exact: true });

async function openFilter() {
  await page.getByRole('button', { name: /^Filter chats/ }).click();
  await expect.element(scopeChoice('This workspace')).toBeVisible();
}

async function closeFilter() {
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
}

async function showChatsFrom(name: string) {
  await openFilter();
  await scopeChoice(name).click();
  await closeFilter();
}

function twoWorkspacesAndThisComputer() {
  queryClient.setQueryData(thisComputerBrainsReadOptions().queryKey, [
    localBrain('notes', 'Notes'),
  ]);
  mainReports([
    chat('Audit buttons', inBrain(DESIGN), 'running'),
    {
      ...chat('Someone else', inBrain(ELSEWHERE), 'awaiting_permission'),
      lastActivityAt: 9 * MINUTE,
    },
    {
      ...chat('Plan', { kind: 'folder', projectId: 'notes' }, 'awaiting_permission'),
      lastActivityAt: 5 * MINUTE,
    },
    {
      ...chat('Kick-off', { kind: 'home', place: { ...acme, workspaceId: 'wsp_globex' } }, 'ready'),
      lastActivityAt: 7 * MINUTE,
    },
    chat('In a brain nobody lists', inBrain(ENGINEERING), 'awaiting_permission'),
  ]);
  noteAppliedReport({ kind: 'brain', brain: design, name: 'Design system' });
  return installSettingsApi({
    workspaces: [ACME, GLOBEX],
    brains: [
      { brainId: DESIGN, workspaceId: ACME.workspaceId, name: 'Design system', alias: 'design' },
      { brainId: ELSEWHERE, workspaceId: GLOBEX.workspaceId, name: 'Launch', alias: 'launch' },
    ],
  });
}

test('showing all workspaces lists every brain with chats, newest first, each beside its workspace, and counts them all until the workspace is chosen again', async () => {
  twoWorkspacesAndThisComputer();
  renderWindow(<HeaderPaneButtons />);
  await expectListed(['Design system'], 0);
  await openFilter();
  await expect.element(scopeChoice('This workspace')).toBeChecked();
  await closeFilter();

  await showChatsFrom('All');
  await expectListed(
    ['Launch · Globex', 'Home · Globex', 'Notes · This Mac', 'Design system · Acme'],
    2,
  );
  await expect.element(agentsButton('Agents, 2 chats need you')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Try again' })).not.toBeInTheDocument();

  await showChatsFrom('This workspace');
  await expectListed(['Design system'], 0);
  await expect.element(agentsButton('Agents')).toBeVisible();
});

test("while all workspaces are shown, one workspace's brains that cannot be loaded are said to be missing and can be asked for again", async () => {
  const api = twoWorkspacesAndThisComputer();
  renderWindow(<HeaderPaneButtons />);
  await expectListed(['Design system'], 0);
  api.failNext('brains.list', { status: 403 });
  await showChatsFrom('All');

  const history = page.getByTestId('agent-thread-history-panel');
  await expect.element(history.getByText("Some brains' chats couldn't be loaded.")).toBeVisible();
  await expectListed(['Home · Globex', 'Notes · This Mac', 'Design system · Acme'], 1);

  await history.getByRole('button', { name: 'Try again' }).click();
  await expectListed(
    ['Launch · Globex', 'Home · Globex', 'Notes · This Mac', 'Design system · Acme'],
    2,
  );
});

test('a window on this computer offers all workspaces while an account is signed in, and only this computer once it is not', async () => {
  twoWorkspacesAndThisComputer();
  const session = signedInSessionQueryOptions().queryKey;
  queryClient.setQueryData(session, { status: 'signed-in', account });
  noteAppliedReport({ kind: 'home', place: { host: 'device' } });
  renderWindow(<HeaderPaneButtons />);
  await expectListed(['Notes'], 1);

  await showChatsFrom('All');
  await expectListed(
    ['Launch · Globex', 'Home · Globex', 'Notes · This Mac', 'Design system · Acme'],
    2,
  );

  act(() => queryClient.setQueryData(session, { status: 'signed-out' }));
  await expectListed(['Notes'], 1);
  await openFilter();
  await expect.element(scopeChoice('This workspace')).toBeChecked();
  await expect.element(scopeChoice('All')).not.toBeInTheDocument();
});

test('when the signed-in account cannot be read, a window on this computer set to All says chats are missing and can ask again', async () => {
  twoWorkspacesAndThisComputer();
  const installed = configuredClients();
  const read = vi.fn(async (): Promise<SessionAnswer> => {
    throw new Error('Unrecognized account state.');
  });
  installClients({ ...installed, session: { read } });
  noteAppliedReport({ kind: 'home', place: { host: 'device' } });
  chooseChatScope('all');
  renderWindow(<HeaderPaneButtons />);

  const history = page.getByTestId('agent-thread-history-panel');
  await expect.element(history.getByText("Some brains' chats couldn't be loaded.")).toBeVisible();
  await expectListed(['Notes'], 1);

  read.mockResolvedValue({ status: 'signed-in', account });
  await history.getByRole('button', { name: 'Try again' }).click();
  await expectListed(
    ['Launch · Globex', 'Home · Globex', 'Notes · This Mac', 'Design system · Acme'],
    2,
  );
});

test('a brain that two workspaces both list, as while it moves between them, is listed and counted once', async () => {
  mainReports([chat('Audit buttons', inBrain(DESIGN), 'awaiting_permission')]);
  noteAppliedReport({ kind: 'brain', brain: design, name: 'Design system' });
  chooseChatScope('all');
  installSettingsApi({
    workspaces: [ACME, GLOBEX],
    brains: [ACME, GLOBEX].map(({ workspaceId }) => ({
      brainId: DESIGN,
      workspaceId,
      name: 'Design system',
      alias: 'design',
    })),
  });
  renderWindow(<HeaderPaneButtons />);
  await expectListed(['Design system · Acme'], 1);
  await expect.element(agentsButton('Agents, 1 chat needs you')).toBeVisible();
});
