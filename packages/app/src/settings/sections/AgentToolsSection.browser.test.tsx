import {
  type ApplyIntent,
  buildConnectionsView,
  CONNECTION_ROW_AGENT_IDS,
  executePlan,
  planIntents,
} from '@inkeep/openknowledge-core/agent-registry';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { CONNECTIONS_READ_DEADLINE_MS } from '@/components/settings/agent-connections-read-state';
import { Button } from '@/components/ui/base-button';
import { type BrainEntry, enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { AgentToolsSection, type AgentToolsSectionProps } from './AgentToolsSection';
import { connectionAnswer, connectionSnapshot } from './agent-connections.test-helper';

const noInstalledTools = { apps: {}, clis: {} };

beforeEach(() => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  return () => vi.unstubAllGlobals();
});

function cloudBrain(brainId: string, name: string): BrainEntry {
  const server = parseCloudServer('https://cloud.example');
  const id = parseCloudBrainId(brainId);
  if (server === undefined || id === undefined) throw new Error('a fixture value was refused');
  return {
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'w',
      brainId: id,
    },
    name,
  };
}

const BRAIN_A = cloudBrain('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4', 'Brain A');
const BRAIN_B = cloudBrain('4f2c0e1a-7d3b-4c59-9a6e-2b8d1f0c3e57', 'Brain B');

test('tool statuses sit beside their actions and remain readable at phone width', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(900, 730);
  const snapshot = connectionSnapshot(
    ['claude', 'codex', 'copilot', 'cursor', 'opencode', 'lm-studio'],
    {
      'claude/mcp/user/config-entry': { state: 'satisfied' },
      'claude/skill/user/skill-bundle-copy': { state: 'satisfied' },
      'claude/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
      'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
      'codex/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
      'cursor/mcp/project/config-entry': { state: 'satisfied' },
      'opencode/mcp/user/config-entry': { state: 'drifted' },
    },
  );
  mountSettingsSection(() => (
    <div className="p-4">
      <AgentToolsSection
        applyConnections={async () => connectionAnswer(snapshot)}
        installed={noInstalledTools}
      />
    </div>
  ));
  const section = await screen.findByRole('region', { name: 'Connect outside apps' });
  expect(within(section).getByRole('heading', { name: 'Connect outside apps' })).toBeVisible();
  expect(
    within(section).getByText('Let Claude, Cursor and other apps work with OpenKnowledge.'),
  ).toBeVisible();
  expect(
    within(section).queryByText(
      'Connected tools can read the brains you can view and can edit only the brains you can edit.',
    ),
  ).toBeNull();

  const turnOnStep = 'Turn it on in Cursor › Customize › MCPs';
  const cases = [
    ['Claude', 'Manage', 'Connected', 'Connected MCP set up Skill set up'],
    ['Codex', 'Manage', 'Connected', 'Connected MCP not set up Skill set up'],
    [
      'Cursor',
      'Manage',
      'Not connected',
      `Not connected MCP not set up Skill not set up ${turnOnStep}`,
    ],
    ['GitHub Copilot', 'Set up', 'Not connected', 'Not connected MCP not set up Skill not set up'],
    ['OpenCode', 'Update', 'Outdated', 'Outdated'],
  ] as const;
  const rows = [];
  for (const [name, action, label, description] of cases) {
    const row = await within(section).findByRole('group', { name });
    const button = within(row).getByRole('button', { name: `${action} ${name}` });
    const status = within(row).getByText(label).closest<HTMLElement>('[aria-live="polite"]');
    if (status === null) throw new Error(`${name} has no live status`);
    expect(status).toBeVisible();
    expect(button).toHaveAccessibleDescription(description);
    expect(row).toHaveAccessibleDescription(description);
    if (label !== 'Outdated') {
      expect(within(row).getByText('MCP')).toBeVisible();
      expect(within(row).getByText('Skill')).toBeVisible();
    }
    const statusBox = status.getBoundingClientRect();
    const buttonBox = button.getBoundingClientRect();
    expect(statusBox.right, name).toBeLessThan(buttonBox.left);
    expect(statusBox.top, name).toBeLessThan(buttonBox.bottom);
    expect(statusBox.bottom, name).toBeGreaterThan(buttonBox.top);
    expect(within(row).queryByText('CLI + Skill')).toBeNull();
    rows.push({ row, button, status, name });
  }
  const cursor = within(section).getByRole('group', { name: 'Cursor' });
  expect(within(cursor).getByText(turnOnStep, { ignore: '.sr-only' })).toBeVisible();
  expect(within(cursor).queryByRole('button', { name: /Dismiss/ })).toBeNull();
  expect(
    within(section).queryByText('Managing agent connections is unavailable in this build.'),
  ).toBeNull();
  expect(within(section).getAllByRole('group')).toHaveLength(5);

  await page.viewport(320, 730);
  await vi.waitFor(() => expect(window.innerWidth).toBe(320));
  for (const { row, button, status, name } of rows) {
    const statusBox = status.getBoundingClientRect();
    const buttonBox = button.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    expect(status).toBeVisible();
    expect(button).toBeVisible();
    expect(rowBox.right, name).toBeLessThanOrEqual(window.innerWidth);
    for (const box of [statusBox, buttonBox]) {
      expect(box.left, name).toBeGreaterThanOrEqual(rowBox.left);
      expect(box.right, name).toBeLessThanOrEqual(rowBox.right);
    }
    expect(
      statusBox.right <= buttonBox.left ||
        statusBox.bottom <= buttonBox.top ||
        buttonBox.bottom <= statusBox.top,
      name,
    ).toBe(true);
  }
});

test.each([
  { mcp: true, cliSkill: true },
  { mcp: true, cliSkill: false },
  { mcp: false, cliSkill: true },
])(
  'Manage shows the connected routes (MCP: $mcp, CLI and Skill: $cliSkill)',
  async ({ mcp, cliSkill }) => {
    const snapshot = connectionSnapshot(['codex'], {
      ...(mcp ? { 'codex/mcp/user/config-entry': { state: 'satisfied' } } : {}),
      ...(cliSkill
        ? {
            'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
            'codex/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
          }
        : {}),
    });
    const h = mountSettingsSection(() => (
      <AgentToolsSection
        installed={noInstalledTools}
        applyConnections={async () => connectionAnswer(snapshot)}
      />
    ));
    const manage = await screen.findByRole('button', { name: 'Manage Codex' });
    await h.user.click(manage);
    const dialog = await screen.findByRole('dialog', { name: 'Codex' });
    const intro =
      'Choose what OpenKnowledge sets up for Codex in the terminal, IDE and ChatGPT app.';
    const routeNote =
      'Also connected through the openknowledge command and the Skill. Turning off Skill disconnects this route.';
    expect(dialog).toHaveAccessibleDescription(cliSkill ? `${intro} ${routeNote}` : intro);
    for (const [label, connected] of [
      ['MCP', mcp],
      ['CLI + Skill', cliSkill],
    ] as const) {
      if (connected) expect(within(dialog).getByText(label)).toBeVisible();
      else expect(within(dialog).queryByText(label)).toBeNull();
    }
    const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
    const globalMcp = within(dialog).getByRole('checkbox', { name: 'Global MCP server' });
    expect(skill).toHaveAttribute('aria-checked', String(cliSkill));
    expect(globalMcp).toHaveAttribute('aria-checked', String(mcp));
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();
  },
);

test.each([
  [
    'global MCP',
    { 'cursor/mcp/user/config-entry': { state: 'satisfied' } },
    'Connected MCP set up Skill not set up',
  ],
  [
    'both MCP entries',
    {
      'cursor/mcp/user/config-entry': { state: 'satisfied' },
      'cursor/mcp/project/config-entry': { state: 'satisfied' },
    },
    'Connected MCP set up Skill not set up',
  ],
  [
    'command and Skill',
    {
      'cursor/mcp/project/config-entry': { state: 'satisfied' },
      'cursor/skill/user/skill-bundle-copy': { state: 'satisfied' },
      'cursor/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
    },
    'Connected MCP not set up Skill set up',
  ],
] as const)(
  'Cursor connected through %s needs no enable hint',
  async (_route, probes, described) => {
    mountSettingsSection(() => (
      <AgentToolsSection
        installed={noInstalledTools}
        applyConnections={async () => connectionAnswer(connectionSnapshot(['cursor'], probes))}
      />
    ));
    const row = await screen.findByRole('group', { name: 'Cursor' });
    expect(within(row).getByText('Connected')).toBeVisible();
    expect(within(row).getByRole('button', { name: 'Manage Cursor' })).toHaveAccessibleDescription(
      described,
    );
    expect(within(row).queryByText('Turn it on in Cursor › Customize › MCPs')).toBeNull();
  },
);

test('Manage shows no route badge while Cursor still needs turning on', async () => {
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () =>
        connectionAnswer(
          connectionSnapshot(['cursor'], {
            'cursor/mcp/project/config-entry': { state: 'satisfied' },
          }),
        )
      }
    />
  ));
  const row = await screen.findByRole('group', { name: 'Cursor' });
  expect(within(row).getByText('Not connected')).toBeVisible();
  await h.user.click(within(row).getByRole('button', { name: 'Manage Cursor' }));
  const dialog = await screen.findByRole('dialog', { name: 'Cursor' });
  expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).toBeVisible();
  expect(within(dialog).queryByText('MCP')).toBeNull();
  expect(within(dialog).queryByText('CLI + Skill')).toBeNull();
});

type ReadConnections = NonNullable<AgentToolsSectionProps['applyConnections']>;

function ReplaceableReader({
  first,
  second,
}: {
  readonly first: ReadConnections;
  readonly second: ReadConnections;
}) {
  const [replaced, setReplaced] = useState(false);
  return (
    <>
      <Button onClick={() => setReplaced(true)}>Replace reader</Button>
      <AgentToolsSection
        installed={noInstalledTools}
        applyConnections={replaced ? second : first}
      />
    </>
  );
}

test('an abandoned reader cannot replace the check in progress', async () => {
  const abandoned = Promise.withResolvers<ReturnType<typeof connectionAnswer>>();
  const current = Promise.withResolvers<ReturnType<typeof connectionAnswer>>();
  let signal: AbortSignal | undefined;
  const first: ReadConnections = (_intents, options) => {
    signal = options?.webSignal;
    return abandoned.promise;
  };
  const h = mountSettingsSection(() => (
    <ReplaceableReader first={first} second={() => current.promise} />
  ));
  expect(screen.getByText('Checking your AI tools…')).toBeVisible();
  expect(signal?.aborted).toBe(false);
  await h.user.click(screen.getByRole('button', { name: 'Replace reader' }));
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  await act(async () => abandoned.resolve(connectionAnswer(null)));
  expect(screen.getByText('Checking your AI tools…')).toBeVisible();
  expect(screen.queryByText("Couldn't check which tools are connected.")).toBeNull();
  current.resolve(connectionAnswer(connectionSnapshot()));
  expect(await screen.findByRole('group', { name: 'Codex' })).toBeVisible();
});

test('a failed read offers Try again, keeps focus during the attempt, and returns focus to the section', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof connectionAnswer>>();
  let reads = 0;
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={() => {
        reads++;
        return reads === 1 ? Promise.resolve(connectionAnswer(null)) : pending.promise;
      }}
    />
  ));
  const section = await screen.findByRole('region', { name: 'Connect outside apps' });
  expect(
    await within(section).findByText("Couldn't check which tools are connected."),
  ).toBeVisible();
  expect(within(section).queryByText('No AI tools found on this device.')).toBeNull();
  const retry = within(section).getByRole('button', { name: 'Try again' });
  await h.user.click(retry);
  expect(document.activeElement).toBe(retry);
  expect(retry).toBeDisabled();
  await h.user.keyboard('{Enter}{Enter}');
  expect(document.activeElement).toBe(retry);
  expect(reads).toBe(2);
  expect(within(section).getByText('Checking your AI tools…')).toBeVisible();
  pending.resolve(connectionAnswer(connectionSnapshot()));
  await within(section).findByRole('group', { name: 'Codex' });
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(
      within(section).getByRole('heading', { name: 'Connect outside apps' }),
    ),
  );
});

test('a timed-out read stops checking and still accepts its late answer', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof connectionAnswer>>();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  mountSettingsSection(() => (
    <AgentToolsSection installed={noInstalledTools} applyConnections={() => pending.promise} />
  ));
  await act(() => vi.advanceTimersByTimeAsync(CONNECTIONS_READ_DEADLINE_MS - 1));
  expect(screen.getByText('Checking your AI tools…')).toBeVisible();
  expect(screen.queryByText("Couldn't check which tools are connected.")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByText("Couldn't check which tools are connected.")).toBeVisible();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  vi.useRealTimers();
  pending.resolve(
    connectionAnswer(
      connectionSnapshot(['codex'], {
        'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
        'codex/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
      }),
    ),
  );
  const codex = await screen.findByRole('group', { name: 'Codex' });
  expect(within(codex).getByText('Connected')).toBeVisible();
  expect(screen.queryByText("Couldn't check which tools are connected.")).toBeNull();
});

test.each([false, true])(
  'a build that cannot write still shows status and explains why (development: %s)',
  async (devBuild) => {
    mountSettingsSection(() => (
      <AgentToolsSection
        installed={noInstalledTools}
        applyConnections={async () => ({
          ok: false,
          error: 'Managing AI tool connections is unavailable in this build.',
          unavailable: true,
          ...(devBuild ? { devBuild: true } : {}),
          report: { actions: [], conflicts: [], withheld: [] },
          snapshot: connectionSnapshot(),
        })}
      />
    ));
    const section = await screen.findByRole('region', { name: 'Connect outside apps' });
    const row = await within(section).findByRole('group', { name: 'Codex' });
    expect(within(row).getByText('Not connected')).toBeVisible();
    expect(within(row).queryByRole('button')).toBeNull();
    const restriction = devBuild
      ? "This development build can't connect agents, so it won't change the agent setup of your installed OpenKnowledge app."
      : 'Managing agent connections is unavailable in this build.';
    expect(within(section).getAllByText(restriction)).toHaveLength(1);
    expect(within(section).getByText(restriction)).toBeVisible();
    expect(within(section).queryByText("Couldn't check which tools are connected.")).toBeNull();
  },
);

test('Update opens the shared dialog, saves exactly the ticked change, and returns focus to the updated tool', async () => {
  const before = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'drifted' },
    'codex/mcp/project/config-entry': { state: 'satisfied' },
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  const after = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'satisfied' },
    'codex/mcp/project/config-entry': { state: 'satisfied' },
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  const writes: unknown[] = [];
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async (intents) => {
        if (intents.length === 0) return connectionAnswer(before);
        writes.push(intents);
        return connectionAnswer(after);
      }}
    />
  ));
  const row = await screen.findByRole('group', { name: 'Codex' });
  const update = within(row).getByRole('button', { name: 'Update Codex' });
  expect(update).toHaveAccessibleDescription('Outdated');
  const liveStatus = within(row).getByText('Outdated').closest('[aria-live]');
  expect(liveStatus).toHaveAttribute('aria-live', 'polite');
  await h.user.click(update);
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  await h.user.click(within(dialog).getByRole('button', { name: 'Replace and save' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes).toEqual([[{ satisfierId: 'codex/mcp/user/config-entry', desired: 'present' }]]);
  const connected = within(row).getByText('Connected');
  expect(connected).toBeVisible();
  expect(connected.closest('[aria-live]')).toBe(liveStatus);
  expect(row).toHaveAccessibleDescription('Connected MCP set up Skill set up');
  await vi.waitFor(() => expect(document.activeElement).toBe(row));
});

test('Connect opens setup, a failed write keeps the tool status, and Cancel restores focus', async () => {
  const before = connectionSnapshot();
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async (intents) =>
        intents.length === 0
          ? connectionAnswer(before)
          : { ...connectionAnswer(null), ok: false, error: 'IPC channel closed' }
      }
    />
  ));
  const row = await screen.findByRole('group', { name: 'Codex' });
  await h.user.click(within(row).getByRole('button', { name: 'Set up Codex' }));
  const dialog = await screen.findByRole('dialog', {
    name: 'Codex',
  });
  expect(
    within(dialog).queryByText(
      'Connected tools can read the brains you can view and can edit only the brains you can edit.',
    ),
  ).toBeNull();
  expect(within(dialog).queryByText(/Also connected through/)).toBeNull();
  await h.user.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect((await within(dialog).findByRole('alert')).textContent).toContain('IPC channel closed');
  await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(within(row).getByText('Not connected')).toBeVisible();
  expect(screen.queryByText("Couldn't check which tools are connected.")).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(row));
});

test('a brain switch reads the tools again and an open dialog drops its draft', async () => {
  let reads = 0;
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => {
        reads++;
        return connectionAnswer(connectionSnapshot());
      }}
    />
  ));
  act(() => enterBrain(BRAIN_A));
  onTestFinished(() => switchBrainScope(getBrainScope()));
  await vi.waitFor(() => expect(reads).toBe(2));
  const row = await screen.findByRole('group', { name: 'Codex' });
  await h.user.click(within(row).getByRole('button', { name: 'Set up Codex' }));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).not.toBeChecked();
  act(() => enterBrain(BRAIN_B));
  await vi.waitFor(() => expect(reads).toBe(3));
  await vi.waitFor(() =>
    expect(
      within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'Skill' }),
    ).toBeChecked(),
  );
});

test('installed facts come from the app and terminal maps, and a configured tool that is not installed stays off the list', async () => {
  const snapshot = {
    ...connectionSnapshot([], {
      'cursor/mcp/user/config-entry': { state: 'satisfied' },
      'codex/mcp/user/config-entry': { state: 'foreign' },
      'claude/mcp/user/config-entry': { state: 'satisfied' },
    }),
  };
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={{ apps: { cursor: { installed: true } }, clis: { codex: true } }}
      applyConnections={async () => connectionAnswer(snapshot)}
    />
  ));
  const section = await screen.findByRole('region', { name: 'Connect outside apps' });
  const cursor = await within(section).findByRole('group', { name: 'Cursor' });
  const codex = within(section).getByRole('group', { name: 'Codex' });
  expect(within(section).queryByRole('group', { name: 'Claude' })).toBeNull();
  expect(within(section).getAllByRole('group')).toHaveLength(2);
  expect(within(cursor).getByText('Connected')).toBeVisible();
  expect(within(cursor).queryByText('CLI + Skill')).toBeNull();
  expect(within(cursor).queryByText('Not connected')).toBeNull();
  expect(within(codex).getByText('Not connected')).toBeVisible();
  expect(within(codex).queryByText('Connected')).toBeNull();
  expect(within(codex).getByRole('button', { name: 'Set up Codex' })).toBeVisible();
  expect(within(codex).queryByRole('button', { name: 'Update Codex' })).toBeNull();
});

test.each(['empty', 'unreachable'] as const)(
  'an %s read reports failure instead of no installed tools',
  async (kind) => {
    mountSettingsSection(() => (
      <AgentToolsSection
        installed={noInstalledTools}
        applyConnections={async () => {
          if (kind === 'unreachable') throw new Error('bridge unavailable');
          return connectionAnswer({
            probes: { env: 'desktop', satisfiers: {} },
            detection: { detected: [], probed: false },
          });
        }}
      />
    ));
    const section = await screen.findByRole('region', { name: 'Connect outside apps' });
    expect(
      await within(section).findByText("Couldn't check which tools are connected."),
    ).toBeVisible();
    expect(within(section).queryByText('No AI tools found on this device.')).toBeNull();
    expect(within(section).queryByRole('group')).toBeNull();
  },
);

test('a completed read with no installed tools shows the empty state', async () => {
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => connectionAnswer(connectionSnapshot([]))}
    />
  ));
  expect(await screen.findByText('No AI tools found on this device.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

test('a foreign entry stays Not connected with Connect and an isolated Skill needs the command', async () => {
  const snapshot = connectionSnapshot(['codex', 'claude'], {
    'codex/mcp/user/config-entry': { state: 'foreign' },
    'claude/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => connectionAnswer(snapshot)}
    />
  ));
  const codex = await screen.findByRole('group', { name: 'Codex' });
  expect(within(codex).getByText('Not connected')).toBeVisible();
  expect(within(codex).getByRole('button', { name: 'Set up Codex' })).toBeVisible();
  const claude = screen.getByRole('group', { name: 'Claude' });
  expect(within(claude).getByText('Not connected')).toBeVisible();
  expect(within(claude).getByRole('button', { name: 'Set up Claude' })).toBeVisible();
});

test('a partial removal keeps what is left, and the retry sends only that', async () => {
  const before = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'satisfied' },
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  const partly = connectionSnapshot(['codex'], {
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  const view = buildConnectionsView(before);
  const writes: ApplyIntent[][] = [];
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async (intents) => {
        if (intents.length === 0) return connectionAnswer(writes.length === 0 ? before : partly);
        writes.push([...intents]);
        if (writes.length > 1) return connectionAnswer(connectionSnapshot());
        return {
          ok: false,
          error: 'Some AI tool connections could not be changed.',
          snapshot: partly,
          report: await executePlan(planIntents(intents, view), (step) =>
            step.piece === 'mcp'
              ? { action: 'removed' }
              : { action: 'failed', errorId: 'write-failed' },
          ),
        };
      }}
    />
  ));
  const row = await screen.findByRole('group', { name: 'Codex' });
  await h.user.click(within(row).getByRole('button', { name: 'Manage Codex' }));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  await h.user.click(within(dialog).getByRole('button', { name: 'Remove from Codex' }));
  await within(dialog).findByRole('alert');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toHaveLength(2);
  expect(writes[0]).toEqual(
    expect.arrayContaining([
      { satisfierId: 'codex/mcp/user/config-entry', desired: 'absent' },
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
    ]),
  );
  const retry = within(dialog).getByRole('button', { name: 'Remove from Codex' });
  expect(retry).toBeEnabled();
  await h.user.click(retry);
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]).toEqual([
    { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
  ]);
});

test('Manage filters the shared Skill to installed tools and locks it', async () => {
  const shared = {
    state: 'satisfied',
    path: '~/.agents/skills/openknowledge/',
  } as const;
  const snapshot = connectionSnapshot(['codex', 'copilot'], {
    'codex/skill/user/skill-bundle-copy': { ...shared, sharedWith: ['copilot', 'openclaw'] },
    'copilot/skill/user/skill-bundle-copy': { ...shared, sharedWith: ['codex', 'openclaw'] },
    'openclaw/skill/user/central-store-copy': { ...shared, sharedWith: ['codex', 'copilot'] },
    'codex/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
  });
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => connectionAnswer(snapshot)}
    />
  ));
  const row = await screen.findByRole('group', { name: 'Codex' });
  await h.user.click(within(row).getByRole('button', { name: 'Manage Codex' }));
  const dialog = await screen.findByRole('dialog');
  const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
  expect(skill).toBeDisabled();
  expect(skill).toHaveAccessibleDescription(/shared with GitHub Copilot,/);
  expect(skill).not.toHaveAccessibleDescription(/OpenClaw/);
  expect(
    within(dialog).getByText(
      /This route stays connected while other tools on this device share the Skill/,
    ),
  ).toBeVisible();
});

test('an app with no Skill to set up shows only its MCP badge', async () => {
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () =>
        connectionAnswer(
          connectionSnapshot(['hermes'], {
            'hermes/mcp/user/config-entry': { state: 'satisfied' },
          }),
        )
      }
    />
  ));
  const row = await screen.findByRole('group', { name: 'Hermes' });
  expect(within(row).getByText('MCP')).toBeVisible();
  expect(within(row).queryByText('Skill')).toBeNull();
});

test.each(['light', 'dark'] as const)(
  'a set-up part reads in the foreground with a green check and a missing part stays muted (%s)',
  async (theme) => {
    localStorage.setItem('ok-theme-v1', theme);
    onTestFinished(() => localStorage.removeItem('ok-theme-v1'));
    mountSettingsSection(() => (
      <div>
        <span data-testid="foreground-tone" className="text-foreground" />
        <span data-testid="success-tone" className="text-success" />
        <span data-testid="muted-tone" className="text-muted-foreground" />
        <AgentToolsSection
          installed={noInstalledTools}
          applyConnections={async () =>
            connectionAnswer(
              connectionSnapshot(['codex'], {
                'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
                'codex/cli/user/cli-route': {
                  state: 'satisfied',
                  strictness: ['command_functional'],
                },
              }),
            )
          }
        />
      </div>
    ));
    await vi.waitFor(() => expect(document.documentElement.classList.contains(theme)).toBe(true));
    const row = await screen.findByRole('group', { name: 'Codex' });
    const color = (element: Element | null) => {
      if (element === null) throw new Error('missing element');
      return getComputedStyle(element).color;
    };
    const skill = within(row).getByText('Skill').parentElement;
    const mcp = within(row).getByText('MCP').parentElement;
    expect(color(skill)).toBe(color(screen.getByTestId('foreground-tone')));
    expect(color(skill?.querySelector('svg') ?? null)).toBe(
      color(screen.getByTestId('success-tone')),
    );
    expect(color(mcp)).toBe(color(screen.getByTestId('muted-tone')));
    expect(color(mcp)).not.toBe(color(skill));
  },
);

test('an app with nothing OpenKnowledge can set up yet says why and can check again', async () => {
  let reads = 0;
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => {
        reads += 1;
        return connectionAnswer(
          connectionSnapshot(
            ['antigravity'],
            reads === 1
              ? {
                  'antigravity/mcp/user/config-entry': { state: 'structural-na' },
                  'antigravity/skill/user/skill-bundle-copy': { state: 'structural-na' },
                }
              : {},
          ),
        );
      }}
    />
  ));
  const row = await screen.findByRole('group', { name: 'Antigravity' });
  expect(row.textContent).toContain('Open Antigravity once, then check again.');
  expect(within(row).queryByText('MCP')).toBeNull();
  expect(within(row).queryByRole('button', { name: 'Set up Antigravity' })).toBeNull();
  expect(row).toHaveAccessibleDescription('Not connected Open Antigravity once, then check again.');
  await within(row).getByRole('button', { name: 'Check again' }).click();
  const opened = await screen.findByRole('group', { name: 'Antigravity' });
  const setUp = await within(opened).findByRole('button', { name: 'Set up Antigravity' });
  await vi.waitFor(() => expect(setUp).toHaveFocus());
  expect(opened.textContent).not.toContain('once, then check again');
});

test('an app that was never opened offers no setup, whatever its brain-level entries say', async () => {
  const blocked = { state: 'structural-na' } as const;
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () =>
        connectionAnswer(
          connectionSnapshot(['codex', 'cursor'], {
            'codex/mcp/user/config-entry': blocked,
            'codex/skill/user/skill-bundle-copy': blocked,
            'codex/mcp/project/config-entry': { state: 'unprobed' },
            'cursor/mcp/user/config-entry': blocked,
            'cursor/skill/user/skill-bundle-copy': blocked,
            'cursor/mcp/project/config-entry': { state: 'drifted' },
          }),
        )
      }
    />
  ));
  for (const name of ['Codex', 'Cursor']) {
    const row = await screen.findByRole('group', { name });
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Check again']);
    expect(row).toHaveAccessibleDescription(`Not connected Open ${name} once, then check again.`);
  }
});

test('an outdated brain-level entry, which the dialog cannot change, does not make the row Outdated', async () => {
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () =>
        connectionAnswer(
          connectionSnapshot(['codex'], {
            'codex/mcp/user/config-entry': { state: 'satisfied' },
            'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
            'codex/mcp/project/config-entry': { state: 'drifted' },
          }),
        )
      }
    />
  ));
  const row = await screen.findByRole('group', { name: 'Codex' });
  expect(within(row).getByRole('button', { name: 'Manage Codex' })).toBeVisible();
  expect(row).toHaveAccessibleDescription('Connected MCP set up Skill set up');
});

test('every single-color app mark stays visible against its row in the dark theme', async () => {
  localStorage.setItem('ok-theme-v1', 'dark');
  onTestFinished(() => localStorage.removeItem('ok-theme-v1'));
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () =>
        connectionAnswer(connectionSnapshot([...CONNECTION_ROW_AGENT_IDS]))
      }
    />
  ));
  await vi.waitFor(() => expect(document.documentElement.classList.contains('dark')).toBe(true));
  const section = await screen.findByRole('region', { name: 'Connect outside apps' });
  await within(section).findByRole('group', { name: 'Cursor' });
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (canvas === null) throw new Error('no canvas');
  const luminance = (css: string) => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = css;
    canvas.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0] = canvas.getImageData(0, 0, 1, 1).data;
    const channel = (value: number) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const backgroundOf = (element: Element) => {
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor;
      if (color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') return color;
    }
    return 'black';
  };
  const weakest = within(section)
    .getAllByRole('group')
    .flatMap((row) => {
      const mark = row.querySelector('svg');
      if (mark === null) return [];
      const back = luminance(backgroundOf(row));
      const fills = [mark, ...mark.querySelectorAll('*')]
        .filter((node) => node.closest('mask, defs, clipPath') === null)
        .map((node) => getComputedStyle(node).fill)
        .filter((fill) => fill !== 'none' && !fill.startsWith('url('));
      if (fills.length === 0) return [[row.getAttribute('aria-label'), 'unmeasured']];
      const best = Math.max(
        ...fills.map((fill) => {
          const front = luminance(fill);
          return (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
        }),
      );
      return best < 3 ? [[row.getAttribute('aria-label'), Number(best.toFixed(2))]] : [];
    });
  expect(weakest).toEqual([['Codex', 'unmeasured']]);
});

test('while Check again runs, it says so and no setup dialog can open on the old answer', async () => {
  const blocked = connectionSnapshot(['antigravity', 'claude'], {
    'antigravity/mcp/user/config-entry': { state: 'structural-na' },
    'antigravity/skill/user/skill-bundle-copy': { state: 'structural-na' },
    'claude/mcp/user/config-entry': { state: 'satisfied' },
    'claude/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  let release: (() => void) | undefined;
  let reads = 0;
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => {
        reads += 1;
        if (reads > 1) await new Promise<void>((resolve) => (release = resolve));
        return connectionAnswer(blocked);
      }}
    />
  ));
  const row = await screen.findByRole('group', { name: 'Antigravity' });
  const check = within(row).getByRole('button', { name: 'Check again' });
  check.focus();
  await check.click();
  await within(row).findByText('Checking', { selector: 'button' });
  expect(screen.getByText('Checking', { selector: '[role="status"]' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Manage Claude' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  expect(check).toHaveFocus();
  release?.();
  await within(row).findByText('Check again');
  expect(within(row).getByRole('button', { name: 'Check again' })).toHaveFocus();
  expect(screen.getByRole('button', { name: 'Manage Claude' })).toHaveAttribute(
    'aria-disabled',
    'false',
  );
});

function heldSecondRead(
  firstStates: Parameters<typeof connectionSnapshot>[1],
  laterStates: Parameters<typeof connectionSnapshot>[1],
) {
  let release: (() => void) | undefined;
  let reads = 0;
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => {
        reads += 1;
        if (reads === 1)
          return connectionAnswer(
            connectionSnapshot(['antigravity', 'claude', 'cursor'], firstStates),
          );
        await new Promise<void>((resolve) => (release = resolve));
        return connectionAnswer(
          connectionSnapshot(['antigravity', 'claude', 'cursor'], laterStates),
        );
      }}
    />
  ));
  return () => release?.();
}

test('focus left elsewhere during Check again stays where the user put it', async () => {
  const states = {
    'antigravity/mcp/user/config-entry': { state: 'structural-na' },
    'antigravity/skill/user/skill-bundle-copy': { state: 'structural-na' },
  } as const;
  const release = heldSecondRead(states, {});
  const row = await screen.findByRole('group', { name: 'Antigravity' });
  const check = within(row).getByRole('button', { name: 'Check again' });
  check.focus();
  await check.click();
  await within(row).findByText('Checking', { selector: 'button' });
  const elsewhere = document.createElement('button');
  elsewhere.textContent = 'Elsewhere';
  document.body.append(elsewhere);
  elsewhere.focus();
  release();
  await within(row).findByRole('button', { name: 'Set up Antigravity' });
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
  expect(elsewhere).toHaveFocus();
  elsewhere.remove();
});

test('when the focused row is the one that can now be set up, focus goes to its Set up', async () => {
  const blocked = { state: 'structural-na' } as const;
  const release = heldSecondRead(
    {
      'antigravity/mcp/user/config-entry': blocked,
      'antigravity/skill/user/skill-bundle-copy': blocked,
      'cursor/mcp/user/config-entry': blocked,
      'cursor/skill/user/skill-bundle-copy': blocked,
      'cursor/cli/user/cli-route': blocked,
      'cursor/mcp/project/config-entry': blocked,
    },
    {
      'antigravity/mcp/user/config-entry': blocked,
      'antigravity/skill/user/skill-bundle-copy': blocked,
    },
  );
  const first = await screen.findByRole('group', { name: 'Antigravity' });
  const check = within(first).getByRole('button', { name: 'Check again' });
  check.focus();
  await check.click();
  const cursor = screen.getByRole('group', { name: 'Cursor' });
  await within(cursor).findByText('Checking', { selector: 'button' });
  within(cursor).getByRole('button', { name: 'Checking' }).focus();
  release();
  const setUp = await within(await screen.findByRole('group', { name: 'Cursor' })).findByRole(
    'button',
    { name: 'Set up Cursor' },
  );
  await vi.waitFor(() => expect(setUp).toHaveFocus());
});
