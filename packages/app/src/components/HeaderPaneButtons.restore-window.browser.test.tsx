import type { OkTerminalDockState } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { LazySessionsHost } from './AgentsPanel';
import { observePaneFrames, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

async function openWindowReadingItsDock(
  saved: OkTerminalDockState,
  viewport?: { width: number; height: number },
) {
  const read = Promise.withResolvers<OkTerminalDockState>();
  onTestFinished(() => read.resolve(saved));
  const { terminal, requests } = trackedTerminalPaneAnswers({ dockState: () => read.promise });
  await openPaneWindow({ terminal, ...(viewport === undefined ? {} : { viewport }) });
  expect(requests.dockReads).toBeGreaterThan(0);
  for (const pane of ['Agents', 'Terminal'] as const) {
    await expect.element(paneButton(pane)).toHaveAttribute('aria-pressed', 'false');
    await expect.element(paneButton(pane)).toBeEnabled();
  }
  await expect.element(paneUnit('agents')).not.toBeVisible();
  await expect.element(paneUnit('terminal')).not.toBeVisible();
  return { requests, finishRead: () => read.resolve(saved) };
}

test('both restored panes agree with their buttons from the first visible frame', async () => {
  const { finishRead } = await openWindowReadingItsDock({
    agentPanelVisible: true,
    terminalVisible: true,
  });
  const frames = observePaneFrames(['agents', 'terminal']);
  await frames.ready;
  finishRead();
  await expect.element(paneUnit('agents')).toBeVisible();
  await expect.element(paneUnit('terminal')).toBeVisible();
  await frames.assertAgreement();
});

test('a late dock restore preserves a pane choice and keeps both buttons in step', async () => {
  const { finishRead } = await openWindowReadingItsDock({
    agentPanelVisible: false,
    terminalVisible: true,
  });
  const frames = observePaneFrames(['agents', 'terminal']);
  await frames.ready;
  await paneButton('Agents').click();
  await expect.element(paneUnit('agents')).toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  finishRead();
  await expect.element(paneUnit('terminal')).toBeVisible();
  await expect.element(paneUnit('agents')).toBeVisible();
  for (const pane of ['Agents', 'Terminal'] as const)
    await expect.element(paneButton(pane)).toHaveAttribute('aria-pressed', 'true');
  await frames.assertAgreement();
});

test('a narrow selection survives a late dock restore and widening reveals the saved layout', async () => {
  await LazySessionsHost.preload();
  const { requests, finishRead } = await openWindowReadingItsDock(
    { agentPanelVisible: false, terminalVisible: true },
    { width: 720, height: 800 },
  );
  await paneButton('Agents').click();
  const agents = paneUnit('agents');
  await expect.element(agents).toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  finishRead();
  await expect
    .poll(() => requests.dockState.some((write) => write.surface === 'terminal'))
    .toBe(true);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(agents).toBeVisible();
  await page.viewport(1600, 900);
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneUnit('terminal')).toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(agents).not.toBeVisible();
});
