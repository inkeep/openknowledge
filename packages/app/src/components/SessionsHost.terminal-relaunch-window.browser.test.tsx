import type { OkTerminalDockState } from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { LazySessionsHost } from './AgentsPanel';
import { openPaneWindow } from './pane-window.test-helper';

beforeAll(async () => {
  await Promise.all([LazySessionsHost.preload(), import('./TerminalPanel')]);
});

const CLAUDE = { kind: 'cli', cli: 'claude' } as const;
const SAVED_AT_QUIT: OkTerminalDockState = {
  terminalVisible: true,
  agentPanelVisible: false,
  terminalSnapshot: {
    restoreId: 'shared-tabs',
    tabs: [
      { ordinal: 1, customLabel: null, cwd: '/brain/drafts', launch: CLAUDE },
      { ordinal: 2, customLabel: 'Shell', cwd: '/brain/notes' },
    ],
    activeOrdinal: 1,
  },
};

test('after a relaunch each tab reopens as a shell in its folder at the size of the window, an agent tab offers to run again, and switching tabs shows one terminal at a time', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({
    dockState: async () => SAVED_AT_QUIT,
    clis: true,
  });
  await openPaneWindow({ terminal });

  const notice = page.getByRole('status').filter({
    hasText: 'This tab ran Claude before it closed.',
  });
  await expect.element(notice).toBeVisible();
  await expect.poll(() => requests.create).toHaveLength(2);
  const reopened = (cwd: string) => requests.create.find((call) => call.cwd === cwd);
  expect(reopened('/brain/drafts')?.cols).toBeGreaterThan(80);
  expect(reopened('/brain/notes')).toBeDefined();
  expect(requests.create.every((call) => call.launchCommand === undefined)).toBe(true);
  await expect
    .poll(() => requests.meta.map(([, update]) => update).filter((update) => 'launch' in update))
    .toEqual([expect.objectContaining({ launch: CLAUDE, rerunOffered: true })]);
  const savedTabs = () =>
    requests.dockState.findLast((write) => write.surface === 'terminal')?.terminalSnapshot.tabs;
  await expect.poll(savedTabs).toEqual(SAVED_AT_QUIT.terminalSnapshot?.tabs);
  expect(
    requests.dockState.findLast((write) => write.surface === 'terminal')?.terminalSnapshot
      .restoreId,
  ).toBe('shared-tabs');

  await notice.getByRole('button', { name: 'Run again', exact: true }).click();
  await expect
    .poll(() => requests.create.slice(2))
    .toEqual([expect.objectContaining({ cwd: '/brain/drafts', launchCli: 'claude' })]);
  await expect.element(notice).not.toBeInTheDocument();
  await expect.poll(savedTabs).toEqual(SAVED_AT_QUIT.terminalSnapshot?.tabs);

  const displayed = () =>
    [...document.querySelectorAll<HTMLElement>('[data-terminal-session]')]
      .filter((panel) => getComputedStyle(panel).display !== 'none')
      .map((panel) => panel.dataset.terminalSession);
  const [claudeTab] = displayed();
  const observed: (string | undefined)[][] = [];
  const observer = new MutationObserver(() => observed.push(displayed()));
  observer.observe(document.body, { attributes: true, subtree: true });
  await userEvent.click(page.getByRole('tab', { name: 'Shell' }));
  await expect.poll(displayed).not.toContain(claudeTab);
  observer.disconnect();
  expect(displayed()).toHaveLength(1);
  const interactive = [...document.querySelectorAll<HTMLElement>('[data-terminal-session]')]
    .filter((panel) => !panel.hasAttribute('inert'))
    .map((panel) => panel.dataset.terminalSession);
  expect(interactive).toEqual(displayed());
  expect(observed.filter((ids) => ids.length !== 1)).toEqual([]);
});
