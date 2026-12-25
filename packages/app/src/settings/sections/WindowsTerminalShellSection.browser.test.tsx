import type {
  OkDesktopBridge,
  OkWindowsTerminalShellsResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { createSettingsService, DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { terminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  pageNamed,
  resultsSettled,
  searchFor,
  shownPages,
} from '@/cloud-web/settings-search.test-helper';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { resetPageAccountForTests } from '@/lib/page-account';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { memorySettingsStore } from '../../../../server/src/public-api/settings-store-contract.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { WindowsTerminalShellSection } from './WindowsTerminalShellSection';

const AGENT_CONNECTIONS = '/~/account/agent-connections';

const EVERY_SHELL_FOUND: OkWindowsTerminalShellsResult = {
  shells: [
    { shell: 'pwsh', status: 'found' },
    { shell: 'windows_powershell', status: 'found' },
    { shell: 'cmd', status: 'found' },
    { shell: 'git_bash', status: 'found' },
  ],
};

const ONLY_BUILT_IN_SHELLS: OkWindowsTerminalShellsResult = {
  shells: [
    { shell: 'pwsh', status: 'not-found' },
    { shell: 'windows_powershell', status: 'found' },
    { shell: 'cmd', status: 'found' },
    { shell: 'git_bash', status: 'not-found' },
  ],
};

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanupCloudWeb();
  resetPageAccountForTests();
});

function savedOnThisComputer(
  endpoint: LocalEndpointStandIn,
  stored: Readonly<Record<string, unknown>>,
  canChange: boolean,
  changes: unknown[],
): void {
  const device = createSettingsService({
    settings: DEVICE_SETTINGS,
    store: memorySettingsStore(stored),
  });
  endpoint.answerLocal('device.settings.get', () =>
    device.read(
      canChange ? undefined : () => ({ change: { allowed: false, reasons: ['future_policy'] } }),
    ),
  );
  endpoint.answerLocal('device.settings.update', async (request) => {
    const change: unknown = await request.json();
    changes.push(change);
    const result = await device.change(change);
    if (result.kind === 'stored' || result.kind === 'unchanged') return result.answer;
    const error = publicApiErrorEnvelope('BAD_REQUEST', 'Invalid device settings change');
    return new Response(error.body, { status: error.status, headers: error.headers });
  });
}

interface ShellsOnThisComputer {
  readonly windowsShells?: () => Promise<OkWindowsTerminalShellsResult>;
  readonly stored?: Readonly<Record<string, unknown>>;
  readonly canChange?: boolean;
}

async function openAgentConnections({
  platform = 'win32',
  windowsShells = async () => EVERY_SHELL_FOUND,
}: Pick<ShellsOnThisComputer, 'windowsShells'> & {
  readonly platform?: OkDesktopBridge['platform'];
} = {}) {
  const changes: unknown[] = [];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: AGENT_CONNECTIONS,
    members: { platform },
    terminal: { ...terminalPaneAnswers(), windowsShells },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      savedOnThisComputer(endpoint, {}, true, changes);
    },
  });
  await opened.shownAt(AGENT_CONNECTIONS);
  await screen.findByRole('heading', { level: 1, name: 'Agent connections' });
  return { ...opened, changes };
}

function mountShellSection({
  windowsShells = async () => EVERY_SHELL_FOUND,
  stored = {},
  canChange = true,
}: ShellsOnThisComputer): unknown[] {
  const changes: unknown[] = [];
  const device = createDeviceSettingsFixture();
  savedOnThisComputer(device.endpoint, stored, canChange, changes);
  renderWithI18n(
    <TooltipProvider>
      <device.Wrapper>
        <WindowsTerminalShellSection
          windowsShells={windowsShells}
          location="Agent connections"
          open={() => {}}
        />
      </device.Wrapper>
    </TooltipProvider>,
  );
  return changes;
}

function shellPicker(): Promise<HTMLElement> {
  return screen.findByRole('combobox', { name: 'Terminal shell' });
}

async function offeredShells(): Promise<string[]> {
  await userEvent.click(await shellPicker());
  const list = await screen.findByRole('listbox');
  return within(list)
    .getAllByRole('option')
    .map((option) => option.textContent ?? '');
}

test('on a Windows PC the page shows while its shells are being found, then offers each one found, and keeps the one picked', async () => {
  const listed = Promise.withResolvers<OkWindowsTerminalShellsResult>();
  const opened = await openAgentConnections({ windowsShells: () => listed.promise });
  expect(await screen.findByText('Finding the shells on this computer')).toBeVisible();
  expect(screen.getByText('Automatic')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Copy Cloud MCP address' })).toBeVisible();
  expect(screen.queryByRole('combobox', { name: 'Terminal shell' })).toBeNull();

  listed.resolve(EVERY_SHELL_FOUND);
  expect(await shellPicker()).toHaveTextContent('Automatic');
  expect(await offeredShells()).toEqual([
    'Automatic',
    'PowerShell 7',
    'Windows PowerShell',
    'Command Prompt',
    'Git Bash',
  ]);
  await userEvent.click(screen.getByRole('option', { name: 'Git Bash' }));
  await expect
    .poll(() => opened.changes)
    .toEqual([{ set: { 'terminal.windowsShell': 'git_bash' } }]);
  expect(await screen.findByText('Terminal shell set to Git Bash')).toBeVisible();

  await opened.router.navigate({ to: '/~/account/hotkeys' });
  await opened.shownAt('/~/account/hotkeys');
  await opened.router.navigate({ to: AGENT_CONNECTIONS });
  await opened.shownAt(AGENT_CONNECTIONS);
  expect(await shellPicker()).toHaveTextContent('Git Bash');
});

test('on a Windows PC Settings search for the name of a shell finds the terminal shell control', async () => {
  await openAgentConnections();
  await shellPicker();

  await searchFor('PowerShell');

  const connections = pageNamed(await resultsSettled(), 'This PC › Agent connections');
  expect(
    await within(connections).findByRole('combobox', { name: 'Terminal shell' }),
  ).toBeVisible();
});

test('on a Mac the page has no terminal shell control and Settings search does not offer one', async () => {
  let asked = false;
  await openAgentConnections({
    platform: 'darwin',
    windowsShells: async () => {
      asked = true;
      return EVERY_SHELL_FOUND;
    },
  });
  expect(await screen.findByRole('button', { name: 'Copy Cloud MCP address' })).toBeVisible();
  expect(asked).toBe(false);

  await searchFor('PowerShell');

  const pane = await resultsSettled();
  expect(shownPages(pane)).not.toContain('This Mac › Agent connections');
  expect(within(pane).queryByRole('combobox', { name: 'Terminal shell' })).toBeNull();
});

test('a saved shell that is no longer found stays shown as the current value, marked as not found, and Automatic can be picked', async () => {
  const changes = mountShellSection({
    windowsShells: async () => ONLY_BUILT_IN_SHELLS,
    stored: { 'terminal.windowsShell': 'git-bash' },
  });

  const picker = await shellPicker();
  expect(picker).toHaveTextContent('Git Bash (not found)');
  expect(screen.getByText('New terminal tabs use Automatic instead')).toBeVisible();
  expect(await offeredShells()).toEqual(['Automatic', 'Windows PowerShell', 'Command Prompt']);

  await userEvent.click(screen.getByRole('option', { name: 'Automatic' }));
  await expect.poll(() => changes).toEqual([{ set: { 'terminal.windowsShell': 'automatic' } }]);
  await expect
    .element(page.getByRole('combobox', { name: 'Terminal shell' }))
    .toHaveTextContent('Automatic');
  expect(screen.queryByText('New terminal tabs use Automatic instead')).toBeNull();
});

test('a saved shell the PATH lookup could not check stays chosen as itself, with no not-found or fallback note', async () => {
  mountShellSection({
    windowsShells: async () => ({
      shells: [
        { shell: 'pwsh', status: 'unknown' },
        { shell: 'windows_powershell', status: 'found' },
        { shell: 'cmd', status: 'found' },
        { shell: 'git_bash', status: 'unknown' },
      ],
    }),
    stored: { 'terminal.windowsShell': 'git-bash' },
  });

  expect((await shellPicker()).textContent).toBe('Git Bash');
  expect(screen.queryByText('New terminal tabs use Automatic instead')).toBeNull();
  expect(await offeredShells()).toEqual([
    'Automatic',
    'Windows PowerShell',
    'Command Prompt',
    'Git Bash',
  ]);
});

test('when the shells cannot be listed, the saved shell stays in view with the reason and cannot be changed', async () => {
  mountShellSection({
    windowsShells: () => Promise.reject(new Error('the shell list could not be found')),
    stored: { 'terminal.windowsShell': 'pwsh' },
  });

  expect(await screen.findByText("Couldn't list the shells on this computer")).toBeVisible();
  expect(screen.getByText('PowerShell 7')).toBeVisible();
  expect(screen.queryByRole('combobox')).toBeNull();
});

test('a device whose settings cannot be changed shows the saved shell and offers no other', async () => {
  mountShellSection({ stored: { 'terminal.windowsShell': 'cmd' }, canChange: false });

  expect(await screen.findByText('Command Prompt')).toBeVisible();
  await vi.waitFor(() =>
    expect(screen.queryByText('Finding the shells on this computer')).toBeNull(),
  );
  expect(screen.getByText('Command Prompt')).toBeVisible();
  expect(screen.queryByRole('combobox')).toBeNull();
});

test('a hand-written program path in the settings file shows Automatic with the note that the saved value is not in use', async () => {
  mountShellSection({ stored: { 'terminal.windowsShell': 'C:\\Tools\\fish.exe' } });

  const picker = await shellPicker();
  expect(picker).toHaveTextContent('Automatic');
  expect(picker).toHaveAccessibleDescription(
    /The saved value can't be used, so the default is in effect\./,
  );
});
