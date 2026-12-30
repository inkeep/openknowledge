import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { LazySessionsHost } from './AgentsPanel';
import { openPaneDocument, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

beforeAll(async () => {
  await Promise.all([LazySessionsHost.preload(), import('./TerminalPanel')]);
});

test('Open with AI opens a file in an app found on this computer, then reveals Terminal, and a narrow launch preserves the wide layout', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers({ clis: true });
  await openPaneWindow({
    terminal,
    members: {
      shell: {
        detectProtocol: async (scheme: string) => ({
          installed: scheme === 'claude' || scheme === 'cursor',
        }),
      } as unknown as OkDesktopBridge['shell'],
    },
  });
  const handedOff: unknown[] = [];
  const { fetch } = globalThis;
  const answered = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname !== '/v1/local/agents/hand-off') return fetch(input, init);
    handedOff.push(await request.json());
    return Response.json({});
  });
  onTestFinished(() => answered.mockRestore());
  await openPaneDocument();
  const note = page.getByRole('treeitem', { name: 'note.md', exact: true });
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  const launch = async (count: number) => {
    await note.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open with AI', exact: true }).click();
    await expect
      .element(page.getByRole('menuitem', { name: 'Open with AI Claude Desktop' }))
      .toBeVisible();
    await page.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
    await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(() => requests.create.filter((call) => call.launchCli === 'claude').length)
      .toBe(count);
    expect(
      JSON.stringify(
        requests.create.filter((call) => call.launchCli === 'claude').at(-1)?.launchCommand,
      ),
    ).toContain('note.md');
    await expect.element(input).toHaveFocus();
  };

  await note.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open with AI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Open with AI Cursor Desktop', exact: true }).click();
  await expect.element(page.getByText('Opened in Cursor.')).toBeVisible();
  expect(handedOff).toEqual([
    { target: 'cursor', url: expect.stringContaining('note.md'), workspacePath: '/brain' },
  ]);

  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await launch(1);
  await launch(2);
  await paneButton('Terminal').click();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: /^Hide Files \(/ }).click();
  await expect.element(page.getByRole('button', { name: /^Show Files \(/ })).toBeVisible();
  await page.viewport(720, 800);
  const editor = paneUnit('editor');
  await expect.element(editor).toBeVisible();
  await page.getByRole('button', { name: /^Show Files \(/ }).click();
  await launch(3);
  await expect.element(editor).not.toBeVisible();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await userEvent.keyboard('{Shift>}{F6}{/Shift}');
  await expect.element(input).not.toHaveFocus();
  await page.viewport(1600, 900);
  await expect.element(editor).toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneUnit('terminal')).not.toBeVisible();
});
