import { startupInjectionFor } from '@inkeep/openknowledge-core/handoff';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { Messages } from '@lingui/core';
import { act } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { i18n } from '@/lib/i18n';
import spanishCatalog from '@/locales/es/messages.json';
import {
  dropFiles,
  openTerminal,
  survivingShell,
  terminalHost,
} from './terminal-panel.test-helper';

const SHELL = 'live-terminal-1';
const chosenShell = page.getByTestId('terminal-chosen-shell-notice-banner');
const supportFile = page.getByTestId('terminal-support-file-notice-banner');
const pathDrop = page.getByTestId('terminal-path-drop-notice-banner');
const manualSubmit = page.getByTestId('terminal-manual-submit-notice-banner');

test('a notice sent before the shell is known is shown once it is, and one for another terminal never is', async () => {
  const host = terminalHost();
  const create = host.terminal.create;
  host.terminal.create = async (request) => {
    host.notify({
      ptyId: SHELL,
      notice: 'support-file-degraded',
      reason: 'containment-refused',
    });
    return create(request);
  };
  const terminal = openTerminal({ host, platform: 'win32' });
  await expect
    .element(supportFile)
    .toMatchTextContent(/not safely contained.*approve OpenKnowledge/);

  await supportFile.getByRole('button', { name: 'Dismiss' }).click();
  terminal.notify({
    ptyId: 'live-terminal-2',
    notice: 'chosen-shell-unavailable',
    chosenShell: 'git_bash',
  });
  terminal.notify({ ptyId: SHELL, notice: 'support-file-degraded', reason: 'write-failed' });
  await expect.element(supportFile).toMatchTextContent(/folder is writable.*approve OpenKnowledge/);
  await supportFile.getByRole('button', { name: 'Dismiss' }).click();
  await expect.element(supportFile).not.toBeInTheDocument();
  await expect.element(chosenShell).not.toBeInTheDocument();
});

test.for([
  { missing: 'pwsh', name: 'PowerShell 7' },
  { missing: 'windows_powershell', name: 'Windows PowerShell' },
] as const)(
  'a terminal kept through a reload says $name is missing when it was told so before it was taken back',
  async ({ missing, name }) => {
    const host = terminalHost();
    const adoptPtyId = await survivingShell(host, '');
    const { adopt } = host.terminal;
    host.terminal.adopt = async (ptyId) => {
      host.notify({ ptyId, notice: 'chosen-shell-unavailable', chosenShell: missing });
      return adopt(ptyId);
    };
    openTerminal({ host, platform: 'win32', adoptPtyId });
    await expect.element(chosenShell).toMatchTextContent(`${name} wasn't found`);
  },
);

test('notices show one at a time, what went wrong first, and a new launch starts without them', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const launch = { prompt: 'review this', cli: 'codex', nonce: 1 } as const;
  const terminal = openTerminal({ platform: 'win32', launch });
  await terminal.running();
  terminal.notify({ ptyId: SHELL, notice: 'chosen-shell-unavailable', chosenShell: 'git_bash' });
  await expect
    .element(chosenShell)
    .toMatchTextContent(
      "Git Bash wasn't found in Program Files, the Windows folder or your user folder",
    );
  terminal.print(SHELL, 'Codex');
  await vi.advanceTimersByTimeAsync(startupInjectionFor('codex', 'win32')?.capMs ?? 0);
  await expect.element(manualSubmit).toBeVisible();
  terminal.notify({ ptyId: SHELL, notice: 'support-file-degraded', reason: 'write-failed' });
  await expect.element(supportFile).toBeVisible();
  dropFiles(terminal.box, ['a\nb.md']);

  for (const shown of [pathDrop, supportFile, manualSubmit, chosenShell]) {
    await expect.element(shown).toBeVisible();
    expect(terminal.box.querySelectorAll('[data-testid$="-notice-banner"]')).toHaveLength(1);
    if (shown !== chosenShell) await shown.getByRole('button', { name: 'Dismiss' }).click();
  }

  dropFiles(terminal.box, ['a\nb.md']);
  terminal.notify({ ptyId: SHELL, notice: 'support-file-degraded', reason: 'write-failed' });
  await expect.element(pathDrop).toBeVisible();
  terminal.rerender({ launch: { ...launch, nonce: 2 } });
  await expect.poll(() => terminal.requests.start).toEqual([SHELL, 'live-terminal-2']);
  await terminal.running();
  expect(terminal.box.querySelectorAll('[data-testid$="-notice-banner"]')).toHaveLength(0);
});

test('a missing shell is named the way a Spanish reader knows it', async () => {
  i18n.load('es', spanishCatalog.messages as unknown as Messages);
  act(() => i18n.activate('es'));
  onTestFinished(() => act(() => i18n.activate(FALLBACK_LOCALE)));
  const terminal = openTerminal({ platform: 'win32' });
  await terminal.running();
  terminal.notify({ ptyId: SHELL, notice: 'chosen-shell-unavailable', chosenShell: 'cmd' });
  await expect
    .element(chosenShell)
    .toMatchTextContent('No se encontró Símbolo del sistema en Program Files');
});
