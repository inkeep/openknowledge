import type { OkIntegrationsStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { DEVICE_AGENT_CONNECTIONS_SECTION } from '@/cloud-web/settings-sections';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import { inSettingsSearch } from '@/settings/search/settings-search-scope.test-helper';
import { AgentToolsSection, type AgentToolsSectionProps } from './AgentToolsSection';
import { connectionAnswer, connectionSnapshot } from './agent-connections.test-helper';
import { TerminalCommandSection, type TerminalCommandSectionProps } from './TerminalCommandSection';

const BASE_PATH = {
  shellDetected: true,
  rcFilesToTouch: ['~/.zshrc'],
  commandName: 'openknowledge-cloud',
};
function status(
  path: OkIntegrationsStatus['path'] = { ...BASE_PATH, state: 'not-installed' },
): OkIntegrationsStatus {
  return { available: true, detectedEditorIds: [], editors: [], path };
}

beforeEach(() => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  return () => vi.unstubAllGlobals();
});

test('a rejected desktop status read logs the cause and leaves the terminal command hidden', async ({
  onTestFinished,
}) => {
  const failure = new Error('desktop bridge closed');
  const pending = Promise.withResolvers<OkIntegrationsStatus>();
  const readStatus = vi.fn(() => pending.promise);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  vi.stubGlobal('okDesktop', {
    ...window.okDesktop,
    integrations: { status: readStatus },
  });

  mountSettingsSection(() => <TerminalCommandSection />);
  expect(readStatus).toHaveBeenCalled();
  pending.reject(failure);

  await expect
    .poll(() => warn.mock.calls)
    .toContainEqual([expect.stringMatching(/terminal command status/i), failure]);
  expect(screen.queryByRole('region', { name: 'Terminal command' })).toBeNull();
});

async function chooseRemoveFromMenu(h: ReturnType<typeof mountSettingsSection>) {
  await h.user.click(
    await screen.findByRole('button', { name: 'Actions for openknowledge-cloud' }),
  );
  await h.user.click(
    await screen.findByRole('menuitem', { name: 'Remove openknowledge-cloud from PATH' }),
  );
}

type SetEnabled = NonNullable<TerminalCommandSectionProps['setEnabled']>;

test('adding the command says which file it will change, reads Added, and moves focus to the actions that replace Add', async () => {
  const writes: boolean[] = [];
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status()}
      setEnabled={async (enabled) => {
        writes.push(enabled);
        return { ok: true, status: status({ ...BASE_PATH, state: 'installed' }) };
      }}
    />
  ));
  const section = await screen.findByRole('region', { name: 'Terminal command' });
  expect(within(section).getByText('openknowledge-cloud')).toBeVisible();
  const add = within(section).getByRole('button', { name: 'Add openknowledge-cloud to PATH' });
  expect(add).toHaveAccessibleDescription(/^Not added.*Adds a managed block to ~\/\.zshrc$/);
  await h.user.click(add);
  expect(writes).toEqual([true]);
  expect(await within(section).findByText('Added')).toBeVisible();
  const actions = within(section).getByRole('button', { name: 'Actions for openknowledge-cloud' });
  await vi.waitFor(() => expect(document.activeElement).toBe(actions));
});

test('an added command can be removed once, even where no shell is found any more, and focus stays on its button until Add takes its place', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<SetEnabled>>>();
  const writes: boolean[] = [];
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status({ ...BASE_PATH, shellDetected: false, state: 'installed' })}
      setEnabled={(enabled) => {
        writes.push(enabled);
        return pending.promise;
      }}
    />
  ));
  expect(await screen.findByText('Added')).toBeVisible();
  const actions = screen.getByRole('button', { name: 'Actions for openknowledge-cloud' });
  await chooseRemoveFromMenu(h);
  await vi.waitFor(() => expect(document.activeElement).toBe(actions));
  expect(actions).toBeDisabled();
  await h.user.keyboard('{Enter}{Enter}');
  expect(writes).toEqual([false]);
  expect(document.activeElement).toBe(actions);
  pending.resolve({ ok: true, status: status() });
  await screen.findByText('Not added');
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: 'Add openknowledge-cloud to PATH' }),
  );
});

test('while the app runs from its disk image, an added command says when it will work and offers no Update', async () => {
  vi.stubGlobal('okDesktop', {
    config: { mcpLauncher: 'cloud' },
    cliCommandName: 'openknowledge',
  });
  mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () =>
        status({ ...BASE_PATH, state: 'installed', waitsForInstalledApp: true })
      }
    />
  ));
  expect(
    await screen.findByText(
      'The terminal command will work once you quit OpenKnowledge and open it from your Applications folder.',
    ),
  ).toBeVisible();
  expect(screen.queryByText('Outdated')).toBeNull();
  expect(screen.queryByRole('button', { name: /^Update/ })).toBeNull();
});

const OUTDATED = [
  {
    name: 'pending',
    shows: 'reports the affected file',
    path: { ...BASE_PATH, state: 'pending', pendingRcFiles: ['~/.bashrc'] },
    affected: ['~/.bashrc'],
  },
  {
    name: 'outdated',
    shows: 'reports the affected file',
    path: { ...BASE_PATH, state: 'outdated', outdatedRcFiles: ['~/.bashrc'] },
    affected: ['~/.bashrc'],
  },
  {
    name: 'broken link',
    shows: 'names no file',
    path: { ...BASE_PATH, state: 'installed', needsFix: true },
    affected: [],
  },
] as const;

test.each(OUTDATED)('$name offers Update and $shows', async ({ path, affected }) => {
  const writes: boolean[] = [];
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status(path)}
      setEnabled={async (enabled) => {
        writes.push(enabled);
        return { ok: true, status: status({ ...BASE_PATH, state: 'installed' }) };
      }}
    />
  ));
  const section = await screen.findByRole('region', { name: 'Terminal command' });
  const update = await within(section).findByRole('button', {
    name: 'Update openknowledge-cloud on PATH',
  });
  const files = (update.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id))
    .flatMap((element) =>
      element === null ? [] : [...element.querySelectorAll('code')].map((code) => code.textContent),
    );
  expect(within(section).getByText('Outdated')).toBeVisible();
  expect(files).toEqual(affected);
  await h.user.click(update);
  expect(writes).toEqual([true]);
  expect(await within(section).findByText('Added')).toBeVisible();
  expect(within(section).queryByText('Outdated')).toBeNull();
});

test('an outdated command can be removed instead, and focus moves to Add', async () => {
  const writes: boolean[] = [];
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status({ ...BASE_PATH, state: 'installed', needsFix: true })}
      setEnabled={async (enabled) => {
        writes.push(enabled);
        return { ok: true, status: status() };
      }}
    />
  ));
  await screen.findByText('Outdated');
  await h.user.click(screen.getByRole('button', { name: 'Remove openknowledge-cloud from PATH' }));
  expect(writes).toEqual([false]);
  expect(await screen.findByText('Not added')).toBeVisible();
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: 'Add openknowledge-cloud to PATH' }),
  );
});

test('a removal that fails says so with its cause and leaves the command available to try again', async () => {
  const outdated = status({ ...BASE_PATH, state: 'pending', pendingRcFiles: ['~/.zshrc'] });
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => outdated}
      setEnabled={async () => ({ ok: false, error: 'Cannot write ~/.zshrc', status: outdated })}
    />
  ));
  const remove = await screen.findByRole('button', {
    name: 'Remove openknowledge-cloud from PATH',
  });
  await h.user.click(remove);
  const section = screen.getByRole('region', { name: 'Terminal command' });
  await expectFailureFeedback(h, section, 'Cannot write ~/.zshrc');
  expect(remove).toBeEnabled();
});

async function expectFailureFeedback(
  h: ReturnType<typeof mountSettingsSection>,
  section: HTMLElement,
  cause: string,
) {
  const alert = await within(section).findByRole('alert');
  expect(alert.textContent).toBe("Couldn't change the terminal command.");
  expect(within(section).getAllByRole('alert')).toHaveLength(1);
  expect(within(section).queryByText(cause)).toBeNull();
  const toasts = screen.getByRole('region', { name: /Notifications/ });
  expect(await within(toasts).findByText("Couldn't change the terminal command.")).toBeVisible();
  await h.user.click(within(section).getByRole('button', { name: 'Show details' }));
  expect(within(section).getByText(cause)).toBeVisible();
}

test('a rejected change reports its cause and leaves Add usable', async () => {
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status()}
      setEnabled={async () => {
        throw new Error('access denied');
      }}
    />
  ));
  await h.user.click(
    await screen.findByRole('button', { name: 'Add openknowledge-cloud to PATH' }),
  );
  const section = screen.getByRole('region', { name: 'Terminal command' });
  await expectFailureFeedback(h, section, 'access denied');
  expect(
    within(section).getByRole('button', { name: 'Add openknowledge-cloud to PATH' }),
  ).toBeEnabled();
});

function CommandAndTools({
  readStatus,
  setEnabled,
  readConnections,
}: {
  readonly readStatus: NonNullable<TerminalCommandSectionProps['readStatus']>;
  readonly setEnabled: SetEnabled;
  readonly readConnections: NonNullable<AgentToolsSectionProps['applyConnections']>;
}) {
  const [refreshKey, setRefreshKey] = useState(0);
  return (
    <SettingsSectionStack>
      <TerminalCommandSection
        readStatus={readStatus}
        setEnabled={setEnabled}
        onChanged={() => setRefreshKey((key) => key + 1)}
      />
      <AgentToolsSection
        refreshKey={refreshKey}
        applyConnections={readConnections}
        installed={{ apps: {}, clis: {} }}
      />
    </SettingsSectionStack>
  );
}

test('adding the command rechecks the tools and enables their existing Skill route', async () => {
  let enabled = false;
  let reads = 0;
  const readConnections: NonNullable<AgentToolsSectionProps['applyConnections']> = async () => {
    reads++;
    return connectionAnswer(
      connectionSnapshot(['codex'], {
        'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
        'codex/cli/user/cli-route': enabled
          ? { state: 'satisfied', strictness: ['command_functional'] }
          : { state: 'absent' },
      }),
    );
  };
  const readStatus = async () => status();
  const setEnabled: SetEnabled = async (next) => {
    enabled = next;
    return { ok: true, status: status({ ...BASE_PATH, state: 'installed' }) };
  };
  const h = mountSettingsSection(() => (
    <CommandAndTools
      readStatus={readStatus}
      setEnabled={setEnabled}
      readConnections={readConnections}
    />
  ));
  const codex = await screen.findByRole('group', { name: 'Codex' });
  expect(within(codex).getByText('Not connected')).toBeVisible();
  await h.user.click(screen.getByRole('button', { name: 'Add openknowledge-cloud to PATH' }));
  expect(await within(codex).findByText('Connected')).toBeVisible();
  expect(reads).toBe(2);
  await h.user.click(within(codex).getByRole('button', { name: 'Manage Codex' }));
  const dialog = await screen.findByRole('dialog', { name: 'Codex' });
  expect(within(dialog).getByText('CLI + Skill')).toBeVisible();
});

test('searching settings for the terminal command finds it while it sits in the Connect outside apps list', async () => {
  mountSettingsSection(() =>
    inSettingsSearch(
      'terminal command',
      DEVICE_AGENT_CONNECTIONS_SECTION,
      <AgentToolsSection
        installed={{ apps: {}, clis: {} }}
        applyConnections={async () => connectionAnswer(connectionSnapshot(['codex']))}
        lastRow={
          <TerminalCommandSection
            inGroup
            readStatus={async () => status({ ...BASE_PATH, state: 'installed' })}
            setEnabled={async () => ({ ok: true, status: status() })}
          />
        }
      />,
    ),
  );
  expect(
    await screen.findByRole('button', { name: 'Actions for openknowledge-cloud' }),
  ).toBeVisible();
  expect(screen.getByText('openknowledge-cloud')).toBeVisible();
});

test('a finished Remove leaves focus where the user moved it', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<SetEnabled>>>();
  const h = mountSettingsSection(() => (
    <>
      <TerminalCommandSection
        readStatus={async () => status({ ...BASE_PATH, state: 'installed' })}
        setEnabled={() => pending.promise}
      />
      <button type="button">Elsewhere</button>
    </>
  ));
  await chooseRemoveFromMenu(h);
  const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
  elsewhere.focus();
  pending.resolve({ ok: true, status: status() });
  await screen.findByRole('button', { name: 'Add openknowledge-cloud to PATH' });
  expect(document.activeElement).toBe(elsewhere);
});

test('the command row sits in the Connect outside apps list and keeps its state when the app list arrives', async () => {
  const tools = Promise.withResolvers<ReturnType<typeof connectionAnswer>>();
  let statusReads = 0;
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={{ apps: {}, clis: {} }}
      applyConnections={() => tools.promise}
      lastRow={
        <TerminalCommandSection
          inGroup
          readStatus={async () => {
            statusReads++;
            return status({ ...BASE_PATH, state: 'installed' });
          }}
          setEnabled={async () => ({ ok: true, status: status() })}
        />
      }
    />
  ));
  const list = await screen.findByRole('region', { name: 'Connect outside apps' });
  const actions = await within(list).findByRole('button', {
    name: 'Actions for openknowledge-cloud',
  });
  tools.resolve(connectionAnswer(connectionSnapshot(['codex'])));
  await screen.findByRole('group', { name: 'Codex' });
  expect(actions.isConnected).toBe(true);
  expect(statusReads).toBe(1);
});
