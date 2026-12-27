import type {
  SessionConfigOption,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  type BrainThreadServer,
  brainThreadServer,
} from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import { type BrainWindowOptions, openBrainWindow } from '@/components/brain-window.test-helper';
import { forgetAgentOffersForTests } from '@/lib/acp/agent-offers';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { acpCatalogBody } from '../../../../tests/stress/_helpers/acp-catalog';

const AGENT = { source: 'custom', id: 'settings-echo', name: 'Settings Echo' } as const;

const MODES = {
  currentModeId: 'plan',
  availableModes: [
    { id: 'default', name: 'Manual' },
    { id: 'plan', name: 'Plan' },
  ],
};

function choicesUsed(model: string, effort: string): SessionConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [
        { value: 'default', name: 'Default (recommended)', description: 'Opus for work' },
        { value: 'opus', name: 'Opus', description: 'Opus for work' },
        { value: 'haiku', name: 'Haiku', description: 'Haiku for quick answers' },
        { value: 'sonnet', name: 'Sonnet', description: 'Sonnet for the rest' },
      ],
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

function chat(threadId: string, configOptions: SessionConfigOption[], at = 1): ThreadInfo {
  return {
    threadId,
    agent: AGENT,
    title: threadId,
    status: 'ready',
    createdAt: at,
    lastActivityAt: at,
    lastSeq: -1,
    archived: false,
    configOptions,
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  forgetAgentOffersForTests();
  reloadRegisteredAgentsFromStorage();
  registerAgent(AGENT);
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

async function openNewTabAfterAChat(
  earlier: ThreadInfo,
  agentCatalog?: BrainWindowOptions['agentCatalog'],
): Promise<{ readonly server: BrainThreadServer; readonly endpoint: LocalEndpointStandIn }> {
  const server = brainThreadServer({ threads: [earlier], maxThreads: 8 });
  const prepared = Promise.withResolvers<LocalEndpointStandIn>();
  await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note.md'],
    threadServer: server,
    prepare: prepared.resolve,
    agentCatalog,
  });
  return { server, endpoint: await prepared.promise };
}

const label = page.getByTestId('create-prompt-card').getByTestId('create-chat-settings');
const effortShown = page.getByTestId('create-chat-settings-effort');
const menu = page.getByTestId('create-chat-settings-menu');
const resetRow = menu.getByRole('menuitem', { name: "Reset to Settings Echo's defaults" });

function expectLabel(summary: string) {
  return expect.element(label).toHaveAccessibleName(`New Settings Echo chat settings — ${summary}`);
}

function expectComposerSawSaved(...optionIds: readonly string[]) {
  return expect
    .poll(() => JSON.parse(localStorage.getItem('ok-acp-agent-chat-values-v1') ?? '{}'))
    .toMatchObject({ [AGENT.id]: { savedSeen: { configOptions: optionIds } } });
}

async function openRow(name: RegExp): Promise<void> {
  await label.click();
  await expect.element(menu).toHaveFocus();
  const row = menu.getByRole('menuitem', { name });
  await expect.element(row).toBeEnabled();
  row.element().focus();
  await userEvent.keyboard('{ArrowRight}');
}

async function pick(row: RegExp, choice: string): Promise<void> {
  await openRow(row);
  await page.getByRole('menuitemradio', { name: choice, exact: true }).click();
  await expect.element(menu).not.toBeInTheDocument();
}

test("the label names the agent's default model, and shows an effort only while one off the agent's own default is picked", async () => {
  await openNewTabAfterAChat(chat('earlier', choicesUsed('default', 'default')));

  await expectLabel('Opus');
  await expect.element(label).toHaveTextContent('Opus');
  await expect.element(effortShown).not.toBeInTheDocument();

  await pick(/^Effort\b/, 'High');
  await expectLabel('Opus, High');
  await expect.element(effortShown).toHaveTextContent('High');

  await pick(/^Effort\b/, 'Default (Settings Echo)');
  await expectLabel('Opus');
  await expect.element(effortShown).not.toBeInTheDocument();
});

test("with nothing saved, the label shows the latest chat's values, and Default or Reset forget them until a chat started afterwards reports", async () => {
  const earlier = chat('earlier', choicesUsed('haiku', 'high'));
  const { server } = await openNewTabAfterAChat(earlier);
  await expectLabel('Haiku, High');
  await label.click();
  await expect
    .element(menu.getByTestId('agent-thread-config-model'))
    .toHaveTextContent('ModelHaiku');
  await expect
    .element(menu.getByTestId('agent-thread-config-effort'))
    .toHaveTextContent('EffortHigh');
  await expect.element(resetRow).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');

  await pick(/^Effort\b/, 'Default');
  await expectLabel('Haiku');

  const runAgain = { ...earlier, configOptions: choicesUsed('sonnet', 'high') };
  server.push({ op: 'info', info: { ...runAgain, lastActivityAt: Date.now() } });
  await expectLabel('Sonnet');

  await pick(/^Effort\b/, 'High');
  await expectLabel('Sonnet, High');
  await expectComposerSawSaved('effort');
  await label.click();
  await resetRow.click();
  await expectLabel('Opus');
  await expectComposerSawSaved();

  server.push({
    op: 'info',
    info: chat('started-after-reset', choicesUsed('haiku', 'high'), Date.now() + 1),
  });
  await expectLabel('Haiku, High');
});

test("a pick this computer refuses to save shows until the refusal, then leaves the latest chat's values on the label", async () => {
  const { endpoint } = await openNewTabAfterAChat(chat('earlier', choicesUsed('haiku', 'high')));
  const refused = Promise.withResolvers<void>();
  onTestFinished(() => refused.resolve());
  endpoint.answerLocal('me.settings.update', async () => {
    await refused.promise;
    return Response.json({ code: 'FORBIDDEN', message: 'Refused' }, { status: 403 });
  });
  await expectLabel('Haiku, High');

  await pick(/^Effort\b/, 'Medium');
  await expectLabel('Haiku, Medium');

  refused.resolve();
  await expectLabel('Haiku, High');
});

test('a choice removed from the settings file stops showing, and so does the value a chat started with it', async () => {
  const { server, endpoint } = await openNewTabAfterAChat(
    chat('earlier', choicesUsed('default', 'default')),
  );
  await pick(/^Effort\b/, 'High');
  await expectLabel('Opus, High');
  server.push({
    op: 'info',
    info: chat('started-with-high', choicesUsed('default', 'high'), Date.now()),
  });
  await expectComposerSawSaved('effort');

  await endpoint.personalSettings.set({ 'agents.newChats': {} });
  endpoint.sendEvent('settings');

  await expectLabel('Opus');
});

test('opening the menu asks again whether npm holds the agent back', async () => {
  let heldBackByNpm: { waitDays: number } | null = null;
  let catalogReads = 0;
  await openNewTabAfterAChat(chat('earlier', choicesUsed('default', 'default')), () => {
    catalogReads += 1;
    return acpCatalogBody([{ ...AGENT, heldBackByNpm }]);
  });
  await expectLabel('Opus');
  await expect.poll(() => catalogReads).toBeGreaterThan(0);

  heldBackByNpm = { waitDays: 3 };
  await openRow(/^Model\b/);
  await expect
    .element(page.getByText(/^npm on this computer holds back new versions for 3 days/))
    .toBeVisible();
});

test("the agent mode row shows the latest chat's session mode, forgets it with Default, saves a pick and clears that with Default", async () => {
  const inPlanMode = (threadId: string, at?: number): ThreadInfo => ({
    ...chat(threadId, choicesUsed('default', 'default'), at),
    modes: MODES,
  });
  const { server, endpoint } = await openNewTabAfterAChat(inPlanMode('earlier'));
  await expectLabel('Opus');
  const row = menu.getByTestId('agent-thread-config-legacy-mode');
  const choice = (name: string) => page.getByRole('menuitemradio', { name, exact: true });
  const savedMode = async () => {
    const { value } = (await endpoint.personalSettings.read()).settings['agents.newChats'];
    return value[AGENT.id]?.mode;
  };

  await openRow(/^Agent mode\b/);
  await expect.element(row).toHaveTextContent('Agent modePlan');
  await choice('Default').click();
  await expect.element(menu).not.toBeInTheDocument();
  await label.click();
  await expect.element(row).toHaveTextContent('Agent modeDefault');
  await userEvent.keyboard('{Escape}');
  await expect.element(menu).not.toBeInTheDocument();

  server.push({ op: 'info', info: inPlanMode('started-after-default', Date.now() + 1) });
  await openRow(/^Agent mode\b/);
  await expect.element(row).toHaveTextContent('Agent modePlan');
  await expect.element(choice('Manual')).toBeVisible();
  expect(choice('Default').elements()).toHaveLength(1);
  await choice('Manual').click();
  await expect.poll(savedMode).toBe('default');

  await openRow(/^Agent mode\b/);
  await expect.element(row).toHaveTextContent('Agent modeManual');
  await expect.element(resetRow).toBeVisible();
  await expect.element(choice('Manual')).toHaveAttribute('aria-checked', 'true');
  await choice('Default').click();
  await expect.poll(savedMode).toBeUndefined();

  await label.click();
  await expect.element(row).toHaveTextContent('Agent modeDefault');
  await expect.element(resetRow).not.toBeInTheDocument();
});
