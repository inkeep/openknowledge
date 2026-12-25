import type { OkAgentHostAnswer } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
  placeKey,
} from '@inkeep/openknowledge-core/names';
import { useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { AgentThreadClientBinder } from '@/components/acp/AgentThreadClientBinder';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { agentHostUnavailable } from '@/lib/acp/agent-host';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { agentCatalogReadOptions } from '@/lib/data/agent-catalog';
import { pageBrainReadScope } from '@/lib/data/brain-read-scope';
import { queryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SessionsHost } from './SessionsHost';

vi.mock(import('@/lib/use-collab-url'), async (original) => ({
  ...(await original()),
  useCollabUrl: () => ({
    collabUrl: null,
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

function AgentsPanel() {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <TooltipProvider>
      <AgentThreadClientBinder />
      <div ref={setContainer} className="flex h-[600px] w-[420px]" />
      <SessionsHost
        surface="agents-panel"
        bridge={null}
        visible
        agentsVisibilityRestoreSettled
        onVisibleChange={() => {}}
        container={container}
        isShowing={container !== null}
        onRequestEditorFocus={() => {}}
      />
    </TooltipProvider>
  );
}

const CLOUD_BRAIN = parseCloudBrainId('brn_01jcx3r7m8e9fq2v5w6yz0abcd') ?? expect.unreachable();
const DEVICE_BRAIN =
  parseDeviceBrainId('1b4e28ba-2fa1-4d2e-883f-0016d3cca427') ?? expect.unreachable();
const CLOUD_SERVER = parseCloudServer('https://cloud.example') ?? expect.unreachable();
const THIS_COMPUTER = { host: 'device' } as const;
const DID_NOT_START = "The agent service didn't start. Retry, or restart the app.";

type Place = 'a Cloud brain' | 'a brain on this computer' | 'Home';

function show(place: Place): Pick<OkAgentHostAnswer, 'brainId' | 'homePlace'> {
  switch (place) {
    case 'a Cloud brain':
      enterBrain({
        brain: {
          host: 'cloud',
          account: { server: CLOUD_SERVER, accountId: 'account' },
          workspaceId: 'workspace',
          brainId: CLOUD_BRAIN,
        },
        name: 'Notes',
      });
      return { brainId: CLOUD_BRAIN };
    case 'a brain on this computer':
      enterBrain({
        brain: { host: 'device', brainId: DEVICE_BRAIN },
        server: window.location.origin,
      });
      return { brainId: DEVICE_BRAIN };
    case 'Home':
      noteAppliedReport({ kind: 'home', place: THIS_COMPUTER });
      return { brainId: null, homePlace: placeKey(THIS_COMPUTER) };
    default:
      return place satisfies never;
  }
}

async function openAgentsPane(place: Place) {
  const { p } = await commands.agentThreadHosts({ kind: 'open' });
  onTestFinished(() => commands.agentThreadHosts({ kind: 'close' }));
  const url = new URL(p);
  let answer = Promise.withResolvers<OkAgentHostAnswer>();
  const endpoint = vi.fn(() => answer.promise);
  vi.stubGlobal('okDesktop', {
    windowKind: 'main',
    config: { mcpLauncher: 'cloud', cloudServer: CLOUD_SERVER },
    agents: { endpoint },
  });
  const ready: OkAgentHostAnswer = {
    ...show(place),
    endpoint: {
      threadUrl: p,
      apiBase: url.origin.replace('ws:', 'http:'),
      token: url.searchParams.get('token') ?? expect.unreachable(),
    },
  };
  onTestFinished(() => {
    answer.resolve(ready);
    queryClient.clear();
    switchBrainScope({ brainPath: null });
    _resetAppliedWindowView();
    vi.unstubAllGlobals();
  });
  const client = getAgentThreadClient();
  onTestFinished(() => client.setUrl(null));
  renderWithI18n(<AgentsPanel />);
  return {
    client,
    endpoint,
    pane: page.getByTestId('sessions-dock-empty'),
    history: page.getByRole('button', { name: 'Chat history' }),
    failStart: () => {
      const failed = answer;
      answer = Promise.withResolvers();
      failed.reject(
        new Error(
          'Agent host startup failed: The agent host exited with code 17 before it answered.',
        ),
      );
    },
    start: () => answer.resolve(ready),
  };
}

test.each(['a Cloud brain', 'a brain on this computer', 'Home'] as const)(
  'in %s the empty Agents pane lets a waiting window retry after agent startup fails',
  async (place) => {
    const { client, endpoint, pane, history, failStart, start } = await openAgentsPane(place);
    const retry = pane.getByRole('button', { name: 'Retry' });
    await expect.element(pane.getByText('Loading agents…')).toBeVisible();
    expect(pane.getByRole('status').element()).toHaveAttribute('aria-busy', 'true');
    await expect.element(history).toHaveAttribute('aria-expanded', 'false');
    expect(endpoint).toHaveBeenCalled();
    expect(agentHostUnavailable()).toBe(false);
    expect(retry.query()).toBeNull();

    failStart();
    start();
    const catalog = await queryClient.query(agentCatalogReadOptions(pageBrainReadScope()));
    expect(catalog).toMatchObject({ agents: [] });
    expect(catalog).not.toHaveProperty('unavailable', true);
    await expect.element(pane.getByRole('heading', { name: DID_NOT_START })).toBeVisible();
    expect(agentHostUnavailable()).toBe(true);
    expect(client.getInitialRosterThreadIds()).toBeNull();
    expect(pane.element()).not.toMatchTextContent('Loading agents…');
    expect(pane.element().querySelector('[aria-busy="true"]')).toBeNull();
    expect(history.element()).toHaveAttribute('aria-expanded', 'false');

    await retry.click();
    await expect.element(pane.getByText('No agents enabled.')).toBeVisible();
    expect(client.getInitialRosterThreadIds()).toEqual(new Set());
    expect(retry.query()).toBeNull();
    await expect.element(history).toHaveFocus();
    expect(history.element()).toHaveAttribute('aria-expanded', 'false');
  },
);

test.each(['closed', 'open'] as const)(
  'with Chat history %s one place announces the failed start, and again when Retry fails',
  async (historyState) => {
    const { pane, history, failStart } = await openAgentsPane('a Cloud brain');
    await expect.element(pane.getByText('Loading agents…')).toBeVisible();
    if (historyState === 'open') await history.click();
    await expect.element(history).toHaveAttribute('aria-expanded', String(historyState === 'open'));
    failStart();
    await expect.element(pane.getByRole('heading', { name: DID_NOT_START })).toBeVisible();

    const announcers = page
      .getByRole('alert')
      .or(page.getByRole('status'))
      .filter({ hasText: DID_NOT_START });
    await expect.element(announcers).toHaveTextContent(`${DID_NOT_START}Retry`);
    const announcer = announcers.element();
    expect(pane.element().contains(announcer)).toBe(historyState === 'closed');

    const retries = page.getByRole('button', { name: 'Retry', exact: true });
    const running = page.getByRole('button', { name: 'Retrying', exact: true });
    const places = historyState === 'open' ? 2 : 1;
    const retry = announcers.getByRole('button');
    await expect.element(retries).toHaveLength(places);
    await retry.click();
    await expect.element(running).toHaveLength(places);
    expect(announcer).toHaveTextContent(`${DID_NOT_START}Retrying`);
    await expect.element(retry).toHaveFocus();
    await expect.element(retry).toHaveAttribute('aria-disabled', 'true');

    failStart();
    await expect.element(retries).toHaveLength(places);
    expect(announcers.element()).toBe(announcer);
    expect(announcer).toHaveTextContent(`${DID_NOT_START}Retry`);
    await expect.element(retry).toHaveFocus();
    await expect.element(retry).toHaveAttribute('aria-disabled', 'false');
  },
);
