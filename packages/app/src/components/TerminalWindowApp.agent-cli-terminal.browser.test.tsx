import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, test } from 'vitest';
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
  cleanup();
  queryClient.clear();
  localStorage.clear();
});

test('a terminal window offers an installed agent CLI for a new tab', async () => {
  const { terminal } = trackedTerminalPaneAnswers({ clis: true });
  openTerminalWindow({ terminal });

  await userEvent.click(
    await screen.findByRole('button', { name: 'Choose what a new tab starts' }),
  );

  const menu = page.getByRole('menu');
  await expect.element(menu.getByTestId('terminal-new-chat-terminal')).toBeVisible();
  await expect.element(menu.getByRole('menuitem', { name: 'Claude CLI' })).toBeVisible();
});

test('a terminal window opened after an agent CLI was picked last starts that CLI', async () => {
  saveStickyAgent(terminalCliId('claude'));
  const { terminal, requests } = trackedTerminalPaneAnswers({ clis: true });
  openTerminalWindow({ terminal });

  await expect.poll(() => requests.create.length).toBe(1);
  expect(requests.create[0]?.launchCli).toBe('claude');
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

  await userEvent.click(
    await screen.findByRole('button', { name: 'Choose what a new tab starts' }),
  );
  const menu = page.getByRole('menu');
  await expect.element(menu.getByTestId('terminal-new-chat-terminal')).toBeVisible();
  expect(menu.getByRole('menuitem', { name: 'Claude CLI' }).query()).toBeNull();
});
