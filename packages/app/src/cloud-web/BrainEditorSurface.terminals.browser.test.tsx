import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, waitFor } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openPaneDocument, openPaneWindow, paneButton } from '@/components/pane-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import {
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { liveTerminalPaneAnswers } from './desktop-window/terminal-pane-answers.test-helper';
import {
  expectTerminalTreeToContain,
  terminalTreeText,
} from './desktop-window/terminal-tui-screen.test-helper';

const SCREEN_READER = {
  accessibility: {
    isScreenReaderActive: (): boolean => true,
    onScreenReaderChanged: () => () => {},
  },
} satisfies Pick<OkDesktopBridge, 'accessibility'>;

async function runningTerminal() {
  await expect
    .poll(() => document.querySelector('[data-terminal-status="running"]'))
    .not.toBeNull();
}

async function typeIntoTerminal(text: string) {
  const input = document.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
  if (input === null) throw new Error('The terminal has no input');
  input.focus();
  await userEvent.keyboard(text);
}

function brainSettings() {
  return page.getByTestId('brain-settings-dialog');
}

async function openBrainSettingsAndTrash(firstSection: string) {
  await page.getByRole('link', { name: 'Brain settings' }).click();
  await expect
    .element(brainSettings().getByRole('heading', { name: firstSection, level: 2 }))
    .toBeVisible();
  await brainSettings().getByRole('link', { name: 'Trash' }).click();
  await expect
    .element(brainSettings().getByRole('heading', { name: 'Trash', level: 2 }))
    .toBeVisible();
}

test('opening and closing the terminal keeps the new-tab composer and its draft', async () => {
  const shells = liveTerminalPaneAnswers({ clis: true });
  await openPaneWindow({ terminal: shells.terminal });
  await page.getByTestId('editor-new-tab-button').click();
  const ask = page.getByRole('textbox', { name: 'Ask an agent' });
  await ask.fill('Summarize the project notes');
  const composer = ask.element();

  await paneButton('Terminal').click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();
  await expect.element(ask).toBeVisible();
  await expect.element(ask).toHaveTextContent('Summarize the project notes');
  expect(ask.element()).toBe(composer);

  await paneButton('Terminal').click();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(ask).toBeVisible();
  await expect.element(ask).toHaveTextContent('Summarize the project notes');
  expect(ask.element()).toBe(composer);
});

async function expectShellToRunUnderBrainSettings(
  shells: ReturnType<typeof liveTerminalPaneAnswers>,
  firstSection: string,
) {
  shells.print('live-terminal-1', 'printed before settings\r\n');
  await expectTerminalTreeToContain('printed before settings');

  await openBrainSettingsAndTrash(firstSection);
  shells.print('live-terminal-1', 'printed under settings\r\n');
  await brainSettings().getByRole('button', { name: 'Close' }).click();
  await expect.element(brainSettings()).not.toBeInTheDocument();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');

  await expectTerminalTreeToContain('printed under settings');
  expect(terminalTreeText()).toContain('printed before settings');
  await runningTerminal();
  await typeIntoTerminal('a');
  await expect.poll(() => shells.requests.input).toEqual([['live-terminal-1', 'a']]);
  expect(shells.requests.create).toHaveLength(1);
  expect(shells.requests.adopt).toEqual([]);
  expect(shells.requests.kill).toEqual([]);
}

test('a local brain terminal keeps running under Brain settings, output and input included, until its tab is closed', async () => {
  const shells = liveTerminalPaneAnswers();
  await openPaneWindow({ terminal: shells.terminal, members: SCREEN_READER });
  await openPaneDocument();
  await paneButton('Terminal').click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();

  await expectShellToRunUnderBrainSettings(shells, 'Files and links');

  await page.getByRole('button', { name: 'Close Terminal 1' }).click();
  await expect.poll(() => shells.requests.kill).toEqual(['live-terminal-1']);
});

test('a local brain terminal keeps running at an address the app does not recognize and takes input on Back', async () => {
  const shells = liveTerminalPaneAnswers();
  const desktop = await openPaneWindow({
    terminal: {
      ...shells.terminal,
      getDockState: async () => ({
        terminalVisible: true,
        agentPanelVisible: false,
        placement: 'bottom',
      }),
    },
    members: SCREEN_READER,
  });
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();

  const brainAddress = desktop.router.state.location.pathname;
  const pageNotFound = page.getByRole('heading', { name: 'Page not found' });
  await desktop.router.navigate({ href: `${brainAddress}absent-address` });
  await expect.element(pageNotFound).toBeVisible();
  shells.print('live-terminal-1', 'printed while away\r\n');

  desktop.router.history.back();
  await expect.element(pageNotFound).not.toBeInTheDocument();
  await expect.poll(() => shells.requests.adopt).toEqual(['live-terminal-1']);
  await expectTerminalTreeToContain('printed while away');
  await runningTerminal();
  await typeIntoTerminal('a');
  await expect.poll(() => shells.requests.input).toEqual([['live-terminal-1', 'a']]);
  expect(shells.requests.create).toHaveLength(1);
  expect(shells.requests.kill).toEqual([]);
});

const CLOUD_BRAIN = {
  brainId: '0195ca00-0000-7000-8000-0000000000c1',
  name: 'Plans',
  alias: 'plans',
};
const WORKSPACE = { workspaceId: 'wsp_acme', name: 'Acme', alias: 'acme' };

async function openCloudBrainTerminal() {
  await page.viewport(1600, 900);
  const brainId = parseCloudBrainId(CLOUD_BRAIN.brainId);
  if (brainId === undefined) throw new Error('The fixture Cloud brain ID must be valid');
  const socket = window.WebSocket;
  window.WebSocket = brainDocumentSocket('A note in the Cloud brain.');
  onTestFinished(() => {
    cleanup();
    window.WebSocket = socket;
    queryClient.clear();
  });
  installNotificationsApi();
  const browserFetch = window.fetch;
  window.fetch = (input, init) => {
    const address = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (address.pathname === `/v1/brains/${CLOUD_BRAIN.brainId}/skills`)
      return Promise.resolve(Response.json({ skills: [], truncated: false }));
    if (address.pathname === `/v1/brains/${CLOUD_BRAIN.brainId}/server`)
      return Promise.resolve(
        Response.json({
          serverInstanceId: 'terminal-brain',
          runtimeVersion: '0.0.0-unknown',
          protocolVersion: 1,
          serves: {
            history: true,
            comments: true,
            search: true,
            uploads: true,
            trash: true,
            deleteUndo: true,
            linkGraph: true,
            agentThreads: false,
            skillMoves: false,
          },
          uploadLimits: null,
          trashRetentionDays: null,
          collaborationKeepAlive: null,
          editorOpenByteLimit: null,
        }),
      );
    return browserFetch(input, init);
  };
  onTestFinished(() => {
    window.fetch = browserFetch;
  });
  const settings = installSettingsApi({
    workspaces: [WORKSPACE],
    brains: [{ ...CLOUD_BRAIN, workspaceId: WORKSPACE.workspaceId, role: 'editor' }],
  });
  onTestFinished(settings.uninstall);
  const answerSettings = (request: Request) =>
    window.fetch(request.url, { method: request.method, headers: request.headers });
  const shells = liveTerminalPaneAnswers();
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId },
    },
    beforeStart: () => {
      Object.defineProperty(window.okDesktop?.config, 'mcpLauncher', { value: 'cloud' });
    },
    terminal: shells.terminal,
    cloudFolder: { getFolderState: async () => null, onFolderState: () => () => {} },
    answers: { recentBrains: () => [] },
    members: {
      ...SCREEN_READER,
      menu: {
        dispatch: async (request) => {
          if (request.kind !== 'query') return undefined;
          return {
            canChangeSpellCheck: true,
            spellCheckEnabled: true,
            showDevToolsMenu: false,
            canCheckForUpdates: false,
            canReconfigureMcpWiring: false,
            canOpenTerminalWindow: false,
            activeTarget: { kind: null },
            viewMenuState: {
              editorMenuEnabled: true,
              showHiddenFiles: false,
              canChangeShowHiddenFiles: true,
              canExpandAll: false,
              canCollapseAll: false,
              sidebarVisible: true,
            },
            localFs: false,
            terminalCapable: true,
          };
        },
      },
    },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_in',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
        accountId: SETTINGS_API_ACCOUNT.id,
        email: null,
        saved: true,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
      for (const operation of [
        'me.get',
        'me.settings.get',
        'me.settings.themes.list',
        'workspaces.list',
        'workspaces.brains.list',
        'workspaces.brains.get',
        'brains.get',
        'me.sharedDocuments.list',
        'me.invitations.list',
        'me.joinableWorkspaces.list',
        'me.notifications.list',
      ] as const)
        endpoint.answerCloud(operation, answerSettings);
    },
  });
  const terminalButton = paneButton('Terminal');
  await expect.element(terminalButton).toBeVisible();
  await opened.shownAt(`/${WORKSPACE.alias}/${CLOUD_BRAIN.alias}/`);
  if (terminalButton.element().getAttribute('aria-pressed') !== 'true')
    await terminalButton.click();
  await waitFor(() => expect(shells.requests.start).toEqual(['live-terminal-1']));
  await runningTerminal();
  return shells;
}

test('a Cloud brain terminal keeps running under Brain settings, output and input included', async () => {
  await expectShellToRunUnderBrainSettings(await openCloudBrainTerminal(), 'General');
});
