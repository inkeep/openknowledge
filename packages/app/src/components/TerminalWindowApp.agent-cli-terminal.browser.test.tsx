import { afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  answerDesktopAccount,
  openTerminalWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { terminalEnabledKey } from '@/lib/acp/enabled-agents';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';

beforeAll(async () => {
  await import('./TerminalPanel');
});

afterEach(() => {
  queryClient.clear();
  localStorage.clear();
});

test('a terminal window starts the agent CLI picked last, offers the installed ones for a new tab, and closes with its last tab', async () => {
  const closeWindow = vi.spyOn(window, 'close').mockImplementation(() => {});
  onTestFinished(() => closeWindow.mockRestore());
  saveStickyAgent(terminalCliId('claude'));
  const { terminal, requests } = trackedTerminalPaneAnswers({ clis: true });
  openTerminalWindow({ terminal });
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeInTheDocument();
  await expect.poll(() => requests.create.map(({ launchCli }) => launchCli)).toEqual(['claude']);

  await page.getByRole('button', { name: 'Choose what a new tab starts' }).click();
  await expect.element(page.getByRole('menuitem', { name: 'Claude CLI' })).toBeVisible();
  await expect.element(page.getByRole('menuitem', { name: 'Terminal', exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');

  expect(closeWindow).not.toHaveBeenCalled();
  await page.getByRole('button', { name: 'Close Terminal 1' }).click();
  await expect.poll(() => closeWindow.mock.calls).toHaveLength(1);
});

function answerClaudeCliOffInAgentMenus(endpoint: LocalEndpointStandIn) {
  answerDesktopAccount(endpoint, () => false);
  endpoint.answerLocal('device.settings.get', () => ({
    settings: {
      'agents.inMenus': {
        value: { [terminalEnabledKey('claude')]: false },
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  }));
}

test('a terminal window neither starts nor offers an agent CLI switched off under Agent menus', async () => {
  saveStickyAgent(terminalCliId('claude'));
  const { terminal, requests } = trackedTerminalPaneAnswers({ clis: true });
  openTerminalWindow({ terminal, prepare: answerClaudeCliOffInAgentMenus });

  await expect.poll(() => requests.create.length).toBe(1);
  expect(requests.create[0]?.launchCli).toBeUndefined();

  await page.getByRole('button', { name: 'Choose what a new tab starts' }).click();
  const menu = page.getByRole('menu');
  await expect.element(menu.getByTestId('terminal-new-chat-terminal')).toBeVisible();
  expect(menu.getByRole('menuitem', { name: 'Claude CLI' }).query()).toBeNull();
});
