import {
  AGENT_REGISTRY,
  type ApplyIntent,
  type ApplyReport,
  type HostSnapshot,
  satisfierId,
  TERMINAL_CLI_IDS,
  type TerminalCli,
} from '@inkeep/openknowledge-core';
import { act } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  type ApplyAgentConnectionsResult,
  applyAgentConnectionIntents,
} from '@/lib/agent-connections';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { ApplyConnections } from './settings/AgentConnectionDialogs';
import { CONNECTIONS_READ_DEADLINE_MS } from './settings/agent-connections-read-state';
import { TerminalAgentConnectionBanner } from './TerminalAgentConnectionBanner';
import { TerminalBannerStack } from './TerminalNoticeBanner';
import {
  cloudCliRouteSnapshot,
  terminalAgentSnapshot,
} from './terminal-agent-connections.test-helper';

const connect = page.getByRole('button', { name: 'Connect tools' });
const restart = page.getByRole('button', { name: 'Restart terminal' });
const tryAgain = page.getByRole('button', { name: 'Try again' });
const checkFailed = page.getByTestId('terminal-connection-check-failed-banner');
const dialog = page.getByRole('dialog');

const CLAUDE_MCP_INSTALLED: ApplyReport['actions'][number] = {
  satisfierId: satisfierId({
    agent: 'claude',
    piece: 'mcp',
    scope: 'project',
    kind: 'config-entry',
  }),
  agentId: 'claude',
  piece: 'mcp',
  scope: 'project',
  kind: 'config-entry',
  desired: 'present',
  action: 'written',
};

function answer(
  snapshot: HostSnapshot | null,
  { ok = snapshot !== null, actions = [] }: { ok?: boolean; actions?: ApplyReport['actions'] } = {},
): ApplyAgentConnectionsResult {
  return { ok, snapshot, report: { actions, conflicts: [], withheld: [] } };
}

function openBanners(clis: readonly TerminalCli[], applyConnections?: ApplyConnections) {
  const onFocusLost = vi.fn();
  renderWithI18n(
    <TerminalBannerStack onFocusLost={onFocusLost}>
      {Object.entries(clis).map(([key, cli]) => (
        <TerminalAgentConnectionBanner
          key={key}
          cli={cli}
          onRestart={() => {}}
          applyConnections={applyConnections}
        />
      ))}
    </TerminalBannerStack>,
  );
  return { onFocusLost };
}

function heldReads() {
  const reads: ((value: ApplyAgentConnectionsResult) => void)[] = [];
  const applyConnections: ApplyConnections = () => {
    const { promise, resolve } = Promise.withResolvers<ApplyAgentConnectionsResult>();
    reads.push(resolve);
    return promise;
  };
  return { reads, applyConnections };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test('every agent CLI whose tools are not connected offers to connect them, until that is dismissed', async () => {
  openBanners(TERMINAL_CLI_IDS, async () => answer(terminalAgentSnapshot()));
  await expect.poll(() => connect.elements()).toHaveLength(TERMINAL_CLI_IDS.length);
  await page.getByRole('button', { name: 'Dismiss' }).first().click();
  await expect.poll(() => connect.elements()).toHaveLength(TERMINAL_CLI_IDS.length - 1);
});

test.for<{
  readonly name: string;
  readonly clis: readonly TerminalCli[];
  readonly result: ApplyAgentConnectionsResult;
}>([
  {
    name: 'its MCP entry is there',
    clis: TERMINAL_CLI_IDS,
    result: answer(terminalAgentSnapshot(TERMINAL_CLI_IDS)),
  },
  {
    name: 'it uses the terminal command and has the skill',
    clis: ['codex'],
    result: answer(cloudCliRouteSnapshot('codex', { cliReachable: true, globalSkill: true })),
  },
  {
    name: 'connections cannot be managed here',
    clis: ['codex'],
    result: { ...answer(terminalAgentSnapshot(), { ok: false }), unavailable: true },
  },
])('an agent CLI is not asked to connect when $name', async ({ clis, result }) => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  const read = vi.fn(async () => result);
  openBanners(clis, read);
  await expect.poll(() => read.mock.calls).toEqual(clis.map(() => [[]]));
  await act(async () => {});
  expect(page.getByRole('status').elements()).toEqual([]);
});

test.for([
  {
    name: 'finds nothing out',
    snapshot: { ...terminalAgentSnapshot(), probes: { env: 'desktop', satisfiers: {} } } as const,
  },
  {
    name: 'finds the terminal command without its skill',
    snapshot: cloudCliRouteSnapshot('codex', { cliReachable: true, globalSkill: false }),
  },
])('a status check that $name reads as not connected, not as failed', async ({ snapshot }) => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  openBanners(['codex'], async () => answer(snapshot));
  await expect.element(connect).toBeVisible();
  await expect.element(checkFailed).not.toBeInTheDocument();
});

test('Try again says it is checking and reads once however often it is pressed, then hands the keyboard to what it found', async () => {
  const { reads, applyConnections } = heldReads();
  const { onFocusLost } = openBanners(['claude'], applyConnections);
  await expect.poll(() => reads.length).toBe(1);
  reads[0](answer(null));
  await tryAgain.click();
  await expect.element(tryAgain).toHaveAttribute('aria-disabled', 'true');
  await expect.element(checkFailed).toMatchTextContent('Checking your AI tools…');
  for (let press = 0; press < 2; press++) await userEvent.keyboard('{Enter}');
  expect(reads).toHaveLength(2);

  reads[1](answer(terminalAgentSnapshot()));
  await expect.element(connect).toHaveFocus();
  await expect.element(checkFailed).not.toBeInTheDocument();
  expect(onFocusLost).not.toHaveBeenCalled();
});

test('a check goes on offering Try again until it is answered, and hands the keyboard back to the terminal when all is well', async () => {
  const applyConnections = vi
    .fn<ApplyConnections>(async () => answer(terminalAgentSnapshot(['claude'])))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(answer(null));
  const { onFocusLost } = openBanners(['claude'], applyConnections);
  await act(async () => {});
  expect(tryAgain.elements()).toHaveLength(1);
  await tryAgain.click();
  await expect.poll(() => applyConnections.mock.calls).toHaveLength(2);
  await expect.element(tryAgain).not.toHaveAttribute('aria-disabled');
  await expect
    .element(checkFailed.getByRole('button', { name: 'Dismiss' }))
    .not.toBeInTheDocument();
  await tryAgain.click();
  await expect.element(checkFailed).not.toBeInTheDocument();
  await expect.element(connect).not.toBeInTheDocument();
  expect(onFocusLost).toHaveBeenCalledOnce();
});

test('a check that never answers offers Try again after a while, and its late answer still counts', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { reads, applyConnections } = heldReads();
  openBanners(['claude'], applyConnections);
  await expect.poll(() => reads.length).toBe(1);
  await expect.element(checkFailed).not.toBeInTheDocument();
  await vi.advanceTimersByTimeAsync(CONNECTIONS_READ_DEADLINE_MS);
  await expect.element(checkFailed).toMatchTextContent("Couldn't check which tools are connected.");
  await expect.element(tryAgain).not.toHaveAttribute('aria-disabled');
  expect(reads).toHaveLength(1);

  reads[0](answer(terminalAgentSnapshot()));
  await expect.element(connect).toBeVisible();
  await expect.element(checkFailed).not.toBeInTheDocument();
});

test('Connect tools shows what will be set up for that agent, changes nothing by itself, and takes the focus back when closed', async () => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' }, platform: 'darwin' });
  const applyConnections = vi.fn<ApplyConnections>(async () => answer(terminalAgentSnapshot()));
  openBanners(['copilot'], applyConnections);
  await connect.click();
  await expect.element(dialog).toMatchTextContent('GitHub Copilot');
  await expect.element(dialog.getByRole('group', { name: 'This Mac' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(connect).toHaveFocus();
  expect(applyConnections.mock.calls).toEqual([[[]]]);
});

function neverOpenedTool(): HostSnapshot {
  const snapshot = terminalAgentSnapshot();
  const withoutFolder = AGENT_REGISTRY.claude.satisfiers.filter(
    ({ scope, piece }) => scope === 'user' && piece !== 'cli',
  );
  return {
    ...snapshot,
    probes: {
      ...snapshot.probes,
      satisfiers: {
        ...snapshot.probes.satisfiers,
        ...Object.fromEntries(withoutFolder.map(({ id }) => [id, { state: 'structural-na' }])),
      },
    },
  };
}

describe('Connect tools when the tool had made no folder at the first reading', () => {
  const NOTHING_FOUND_OUT: HostSnapshot = {
    ...terminalAgentSnapshot(),
    probes: { env: 'desktop', satisfiers: {} },
  };

  async function pressConnect() {
    const { reads, applyConnections } = heldReads();
    openBanners(['claude'], applyConnections);
    await expect.poll(() => reads.length).toBe(1);
    reads[0](answer(neverOpenedTool()));
    await connect.click();
    await expect.poll(() => reads.length).toBe(2);
    expect(dialog.elements()).toEqual([]);
    return reads;
  }

  test('reads again and offers the setup the second reading found', async () => {
    const reads = await pressConnect();
    reads[1](answer(terminalAgentSnapshot()));
    for (const name of ['Global MCP server', 'Skill'])
      await expect.element(dialog.getByRole('checkbox', { name })).toBeChecked();
    await expect.element(dialog.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(reads).toHaveLength(2);
  });

  test('says to open the tool once while it still has no folder, and Check again leads on', async () => {
    const reads = await pressConnect();
    reads[1](answer(neverOpenedTool()));
    const checkAgain = page.getByRole('button', { name: 'Check again' });
    await expect.element(checkAgain).toHaveFocus();
    await expect
      .element(page.getByTestId('terminal-readiness-banner'))
      .toMatchTextContent('Open Claude once, then check again.');
    expect(dialog.elements()).toEqual([]);

    await checkAgain.click();
    await expect.poll(() => reads.length).toBe(3);
    reads[2](answer(terminalAgentSnapshot()));
    await expect.element(dialog).toBeVisible();
  });

  test.for([
    { second: 'fails', found: null },
    { second: 'finds nothing out', found: NOTHING_FOUND_OUT },
  ])(
    'opens no dialog when the second reading $second, and Try again leads back to it',
    async ({ found }) => {
      const reads = await pressConnect();
      reads[1](answer(found));
      await expect.element(tryAgain).toHaveFocus();
      await expect
        .element(checkFailed)
        .toMatchTextContent("Couldn't check which tools are connected.");

      await tryAgain.click();
      await expect.poll(() => reads.length).toBe(3);
      await expect.element(tryAgain).toHaveFocus();
      reads[2](answer(terminalAgentSnapshot()));
      await expect.element(connect).toHaveFocus();
      expect(dialog.elements()).toEqual([]);
    },
  );

  test.for([
    { second: 'finds something to set up', found: terminalAgentSnapshot() },
    { second: 'fails', found: null },
  ])(
    'shows nothing more once the notice is dismissed while it reads, also when that reading $second',
    async ({ found }) => {
      const reads = await pressConnect();
      await page.getByRole('button', { name: 'Dismiss' }).click();
      await act(async () => reads[1](answer(found)));
      expect(dialog.elements()).toEqual([]);
      expect(page.getByRole('status').elements()).toEqual([]);
    },
  );
});

test.for([
  { saved: 'installs the tools', ok: true, actions: [CLAUDE_MCP_INSTALLED], asksToRestart: true },
  {
    saved: 'installs them but not all of it',
    ok: false,
    actions: [CLAUDE_MCP_INSTALLED],
    asksToRestart: true,
  },
  { saved: 'fails', ok: false, actions: [], asksToRestart: false },
  { saved: 'installs nothing', ok: true, actions: [], asksToRestart: false },
])(
  'setup that $saved asks to restart the terminal: $asksToRestart',
  async ({ ok, actions, asksToRestart }) => {
    const saves: (readonly ApplyIntent[])[] = [];
    openBanners(['claude'], async (intents) => {
      if (intents.length === 0) return answer(terminalAgentSnapshot());
      saves.push(intents);
      return answer(terminalAgentSnapshot(actions.length > 0 ? ['claude'] : []), { ok, actions });
    });
    await connect.click();
    await dialog.getByRole('button', { name: 'Save' }).click();
    if (!ok) {
      await expect.element(dialog.getByRole('alert')).toBeVisible();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
    }
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(asksToRestart ? restart : connect).toBeVisible();
    await expect.element(asksToRestart ? connect : restart).not.toBeInTheDocument();
    const ofClaude = new Set(AGENT_REGISTRY.claude.satisfiers.map(({ id }) => id));
    expect(saves).toHaveLength(1);
    expect(saves[0]?.length).toBeGreaterThan(0);
    for (const { satisfierId, desired } of saves[0] ?? []) {
      expect(ofClaude.has(satisfierId)).toBe(true);
      expect(desired).toBe('present');
    }

    if (!asksToRestart) return;
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect.element(restart).not.toBeInTheDocument();
  },
);

function answerConnectionsOverTheWire(
  respond: (applying: boolean) => {
    readonly actions?: readonly object[];
    readonly snapshot: HostSnapshot;
  },
  { hold }: { readonly hold?: Promise<void> } = {},
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const { intents } = JSON.parse(String(init.body)) as { intents: ApplyIntent[] };
      const applying = intents.length > 0;
      if (!applying) await hold;
      const { actions = [], snapshot } = respond(applying);
      const { probes } = snapshot;
      const satisfiers = Object.fromEntries(
        Object.entries(probes.satisfiers).map(([id, probe]) => [
          id,
          { ...probe, strictness: probe?.strictness ?? [] },
        ]),
      );
      return Response.json({
        actions,
        conflicts: [],
        withheld: [],
        snapshot: { ...snapshot, probes: { ...probes, satisfiers } },
      });
    }),
  );
}

const { kind: method, ...installed } = CLAUDE_MCP_INSTALLED;
const INSTALLED_ON_THE_WIRE = { ...installed, method };

function installClaudeElsewhere() {
  return act(async () => {
    await applyAgentConnectionIntents([
      { satisfierId: CLAUDE_MCP_INSTALLED.satisfierId, desired: 'present' },
    ]);
  });
}

test('an install made elsewhere asks each terminal of the agents it reached to restart, even beside an agent this build does not know', async () => {
  answerConnectionsOverTheWire((applying) => ({
    actions: applying
      ? [
          { ...INSTALLED_ON_THE_WIRE, agentId: 'future-agent', satisfierId: 'future-agent/mcp' },
          INSTALLED_ON_THE_WIRE,
        ]
      : [],
    snapshot: terminalAgentSnapshot(applying ? ['claude', 'copilot'] : []),
  }));
  openBanners(['claude', 'claude', 'codex', 'copilot']);
  await expect.poll(() => connect.elements()).toHaveLength(4);
  await installClaudeElsewhere();
  await expect.poll(() => restart.elements()).toHaveLength(3);
  expect(connect.elements()).toHaveLength(1);
  await expect.element(page.getByTestId('terminal-readiness-banner')).toMatchTextContent('Codex');
});

test('a status answered late does not undo an install made meanwhile', async () => {
  const read = Promise.withResolvers<void>();
  answerConnectionsOverTheWire(
    (applying) => ({
      actions: applying ? [INSTALLED_ON_THE_WIRE] : [],
      snapshot: terminalAgentSnapshot(applying ? ['claude'] : []),
    }),
    { hold: read.promise },
  );
  openBanners(['claude']);
  await installClaudeElsewhere();
  await expect.element(restart).toBeVisible();
  await act(async () => read.resolve());
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect.element(restart).not.toBeInTheDocument();
  await expect.element(connect).not.toBeInTheDocument();
});
