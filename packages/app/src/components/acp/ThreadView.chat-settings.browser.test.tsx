import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { LocalMySettingsSchema } from '@inkeep/openknowledge-core/local-api';
import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, assert, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  noticeTitlesUntilNow,
  recordNoticeAttachments,
  shownNotices,
} from '@/components/ui/base-toast.test-helper';
import type { RemoteModelCandidate } from '@/lib/acp/model-candidates';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  type PersonalSettingsPlace,
  personalSettingsClient,
} from '@/lib/data/clients/personal-settings-client';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { i18n } from '@/lib/i18n';
import { isolatePath } from '@/lib/path-utils';
import { toast } from '@/lib/toast';
import { SettingsRoot } from '@/settings/root/settings-root';
import { TodaySettingsHost } from '@/settings/today/TodaySettingsHost';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

const codexCandidates: { current: readonly RemoteModelCandidate[] } = { current: [] };

vi.mock('@/lib/acp/model-candidates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/model-candidates')>()),
  useModelCandidates: () => codexCandidates.current,
  cachedModelCandidates: () => codexCandidates.current,
}));

const sent: Array<Record<string, unknown>> = [];

class Socket {
  static OPEN = 1;
  readyState = 1;
  send(raw: string): void {
    sent.push(JSON.parse(raw) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
}

afterEach(() => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  codexCandidates.current = [];
  sent.length = 0;
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const codexChat = (): ThreadInfo => ({
  threadId: `settings-${crypto.randomUUID()}`,
  agent: { id: 'codex-acp', source: 'registry', name: 'Codex' },
  title: 'Chat',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  modes: {
    currentModeId: 'auto',
    availableModes: [
      { id: 'auto', name: 'Auto' },
      { id: 'read-only', name: 'Read only' },
    ],
  },
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gpt-5.6-sol',
      options: [
        { value: 'gpt-5.6-sol', name: '5.6 Sol' },
        { value: 'gpt-5.5', name: '5.5' },
      ],
    },
  ],
});

function Shell({
  info,
  account,
}: {
  info: ThreadInfo;
  account: PersonalSettingsPlace | 'local-browser-editor';
}): ReactNode {
  const thread = (
    <div className="h-[40rem] w-[40rem]">
      <ThreadView info={info} />
    </div>
  );
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        {account === 'local-browser-editor' ? (
          <TodaySettingsHost>{thread}</TodaySettingsHost>
        ) : (
          <SettingsRoot place={account}>{thread}</SettingsRoot>
        )}
        <BaseToaster />
      </QueryClientProvider>
    </I18nProvider>
  );
}

function mountThread(
  info: ThreadInfo,
  events: unknown[] = [],
  {
    host = 'desktop',
    prepare,
  }: {
    readonly host?: 'desktop' | 'local-browser-editor';
    readonly prepare?: (endpoint: LocalEndpointStandIn) => void;
  } = {},
) {
  vi.stubGlobal('WebSocket', Socket);
  const endpoint = createLocalEndpointStandIn();
  prepare?.(endpoint);
  const connections = createDesktopClients({
    cloudServer: CloudServerSchema.parse(location.origin),
    ...endpoint.inputs,
  });
  installClients(connections);
  const accountClient = personalSettingsClient(connections, null, () => {});
  if (accountClient === null)
    throw new Error('The desktop serves personal settings when signed out.');
  const account = host === 'desktop' ? { person: 'device' as const, client: accountClient } : host;
  queryClient.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-out' });
  const client = getAgentThreadClient();
  client.setUrl('ws://chat-settings/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  client.receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, fromSeq: 0, events }),
  );
  const view = render(<Shell info={info} account={account} />);
  const answered = new Set<unknown>();
  return {
    agentReports: (next: ThreadInfo) => view.rerender(<Shell info={next} account={account} />),
    agentAnswers: (pick: string, applied: boolean) => {
      const request = sent.find(
        (frame) => (frame.configId === pick || frame.modeId === pick) && !answered.has(frame.reqId),
      );
      if (request === undefined) throw new Error(`no unanswered request for ${pick}`);
      answered.add(request.reqId);
      client.receiveServerFrame(
        JSON.stringify({
          op: 'configured',
          reqId: request.reqId,
          threadId: info.threadId,
          applied,
        }),
      );
    },
  };
}

function withValue(info: ThreadInfo, configId: string, value: string | boolean): ThreadInfo {
  return {
    ...info,
    configOptions: (info.configOptions ?? []).map((option) =>
      option.id === configId ? ({ ...option, currentValue: value } as typeof option) : option,
    ),
  };
}

const codexModesChat = (): ThreadInfo => ({
  ...codexChat(),
  modes: undefined,
  configOptions: [
    ...(codexChat().configOptions ?? []),
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'workspace-write',
      options: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace write' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    },
  ],
});

async function nextChatCreateFrame(agentId: string): Promise<Record<string, unknown>> {
  sent.length = 0;
  void getAgentThreadClient()
    .createThread({ agent: { source: 'registry', id: agentId } })
    .catch(() => {});
  await vi.waitFor(() => expect(sent.some((frame) => frame.op === 'create')).toBe(true));
  return sent.find((frame) => frame.op === 'create') as Record<string, unknown>;
}

async function expectNewChatsLine(text: string | null): Promise<void> {
  const menu = await openSettings();
  if (text === null) {
    await vi.waitFor(() =>
      expect(within(menu).queryByTestId('agent-thread-new-chats-reset')).toBeNull(),
    );
  } else {
    const reset = await within(menu).findByTestId('agent-thread-new-chats-reset');
    await vi.waitFor(() => expect(reset.getAttribute('title')).toBe(text), { timeout: 3000 });
  }
  expect(menu.textContent).not.toContain('chats start with');
  await userEvent.keyboard('{Escape}');
}

async function openSettings(): Promise<HTMLElement> {
  const trigger = await screen.findByRole('button', { name: /^Agent settings/ });
  await userEvent.click(trigger);
  return waitFor(() => {
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    return screen.getByTestId('agent-thread-settings-popover');
  });
}

async function pick(menu: HTMLElement, submenu: string, value: string): Promise<void> {
  await userEvent.click(within(menu).getByRole('menuitem', { name: new RegExp(`^${submenu}\\b`) }));
  await userEvent.click(await screen.findByRole('menuitemradio', { name: value }));
  await waitFor(() => expect(menu).not.toBeInTheDocument());
}

test('a read-only shell command asks with only the choices the agent offered', async () => {
  const info = { ...codexChat(), agent: { id: 'claude-acp', source: 'registry', name: 'Claude' } };
  mountThread(info as ThreadInfo, [
    {
      kind: 'permission_request',
      requestId: 'cat-1',
      toolCall: {
        toolCallId: 'cat-call',
        title: 'cat notes.md',
        kind: 'execute',
        rawInput: { command: 'cat notes.md' },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always', name: 'Always allow cat', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
      readOnlyShell: true,
      ts: 2,
    },
  ]);

  const prompt = await screen.findByTestId('agent-thread-permission');
  expect(
    within(prompt)
      .getAllByRole('button')
      .map((button) => button.textContent),
  ).toEqual(['Allow', 'Always allow cat', 'Reject']);

  await userEvent.click(within(prompt).getByRole('button', { name: 'Always allow cat' }));
  expect(sent.filter((frame) => frame.op === 'permission_response')).toEqual([
    {
      op: 'permission_response',
      threadId: info.threadId,
      requestId: 'cat-1',
      outcome: { kind: 'selected', optionId: 'always' },
    },
  ]);
  expect(sent.some((frame) => frame.op === 'set_chat_grant')).toBe(false);
});

test("groups the agent's selectors and booleans into one settings menu, and a boolean toggles from it", async () => {
  const info: ThreadInfo = {
    ...codexChat(),
    modes: undefined,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'sonnet',
        options: [
          { value: 'sonnet', name: 'Sonnet' },
          { value: 'opus', name: 'Opus' },
        ],
      },
      {
        id: 'effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'medium',
        options: [
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'fast',
        name: 'Fast mode',
        category: 'model_config',
        type: 'boolean',
        currentValue: false,
      },
    ],
  };
  mountThread(info);

  const trigger = await screen.findByRole('button', { name: /^Agent settings/ });
  expect(screen.queryByTestId('agent-thread-agent-name')).toBeNull();
  expect(trigger.textContent).toContain('Sonnet');
  expect(screen.queryByTestId('agent-thread-config-model')).toBeNull();

  await userEvent.click(trigger);
  expect((await screen.findByTestId('agent-thread-config-model')).textContent).toContain('Sonnet');
  expect(screen.getByTestId('agent-thread-config-effort').textContent).toContain('Medium');
  const fastRow = screen.getByTestId('agent-thread-config-fast');
  expect(fastRow.textContent).toContain('Fast mode');
  expect(fastRow.getAttribute('aria-checked')).toBe('false');

  await userEvent.click(fastRow);

  await vi.waitFor(() =>
    expect(sent.filter((frame) => frame.op === 'set_config_option')).toEqual([
      {
        op: 'set_config_option',
        threadId: info.threadId,
        configId: 'fast',
        value: true,
        reqId: expect.any(String),
      },
    ]),
  );
});

test('menu rows show only their names, and their descriptions show on hover', async () => {
  mountThread({
    ...codexChat(),
    agent: { id: 'claude-acp', source: 'registry', name: 'Claude Agent' },
    modes: undefined,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'sonnet',
        options: [
          { value: 'sonnet', name: 'Sonnet 5', description: 'Sonnet 5 · Best for everyday tasks' },
          { value: 'opus', name: 'Opus 5', description: 'Most capable for complex work' },
        ],
      },
      {
        id: 'fast',
        name: 'Fast mode',
        description: 'Faster responses on supported models',
        category: 'model_config',
        type: 'boolean',
        currentValue: false,
      },
    ],
  });

  const menu = await openSettings();
  const fast = within(menu).getByTestId('agent-thread-config-fast');
  expect(fast.textContent).toBe('Fast mode');
  expect(fast.getAttribute('title')).toBe('Faster responses on supported models');

  await userEvent.click(within(menu).getByRole('menuitem', { name: /^Model\b/ }));
  const opus = await screen.findByRole('menuitemradio', { name: 'Opus 5' });
  expect(opus.textContent).toBe('Opus 5');
  expect(opus.getAttribute('title')).toBe('Most capable for complex work');
});

test('a model picked in a chat becomes what the next chat with that agent starts with, once the agent confirms it', async () => {
  const info = codexChat();
  const view = mountThread(info);
  await expectNewChatsLine(null);

  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);

  await expectNewChatsLine('New Codex chats start with 5.5.');
  expect(sent.filter((frame) => frame.op === 'set_config_option')).toEqual([
    {
      op: 'set_config_option',
      threadId: info.threadId,
      configId: 'model',
      value: 'gpt-5.5',
      reqId: expect.any(String),
    },
  ]);
  const create = await nextChatCreateFrame('codex-acp');
  expect(create.newChatSettings).toEqual({ configOptions: { model: 'gpt-5.5' } });
  expect(sent.some((frame) => frame.op === 'set_config_option')).toBe(false);
  expect((await nextChatCreateFrame('claude-acp')).newChatSettings).toBeUndefined();
});

test('a pick the agent turns down is not saved for new chats', async () => {
  const info = codexModesChat();
  const view = mountThread(info);

  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.6-sol'));
  view.agentAnswers('model', false);
  await pick(await openSettings(), 'Mode', 'Read only');
  view.agentReports(withValue(info, 'mode', 'read-only'));
  view.agentAnswers('mode', true);

  await expectNewChatsLine('New Codex chats start with Read only.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { mode: 'read-only' },
  });
});

test("a pick waits for the agent's answer to it, past other frames and other picks' answers", async () => {
  const info = codexModesChat();
  const view = mountThread(info);

  await pick(await openSettings(), 'Model', '5.5');
  await pick(await openSettings(), 'Mode', 'Read only');
  const modelAnswered = withValue(info, 'model', 'gpt-5.5');
  view.agentReports(modelAnswered);
  view.agentAnswers('model', true);
  view.agentReports({ ...modelAnswered, status: 'running' });
  view.agentReports({ ...modelAnswered, status: 'ready' });
  view.agentReports(withValue(modelAnswered, 'mode', 'read-only'));
  view.agentAnswers('mode', true);

  await expectNewChatsLine('New Codex chats start with 5.5, Read only.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { model: 'gpt-5.5', mode: 'read-only' },
  });
});

test('a turned-down pick is not saved when the agent later moves to that value on its own', async () => {
  const info = codexChat();
  const view = mountThread(info);

  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.6-sol'));
  view.agentAnswers('model', false);
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));

  await expectNewChatsLine(null);
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toBeUndefined();
});

test('a switch saved off is named in the new-chats line and can be reset', async () => {
  const info: ThreadInfo = {
    ...codexChat(),
    configOptions: [
      {
        id: 'fast',
        name: 'Fast mode',
        category: 'model_config',
        type: 'boolean',
        currentValue: true,
      },
    ],
  };
  const view = mountThread(info);

  await userEvent.click(within(await openSettings()).getByTestId('agent-thread-config-fast'));
  await userEvent.keyboard('{Escape}');
  view.agentReports(withValue(info, 'fast', false));
  view.agentAnswers('fast', true);

  await expectNewChatsLine('New Codex chats start with Fast mode off.');
  expect(
    within(await openSettings()).getByRole('menuitem', { name: "Reset to Codex's defaults" }),
  ).toBeTruthy();
  await userEvent.keyboard('{Escape}');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { fast: false },
  });
});

test('a mode that skips approval is saved for new chats like any other pick', async () => {
  const info = codexModesChat();
  const view = mountThread(info);

  await pick(await openSettings(), 'Mode', 'Full access');
  const fullAccess = withValue(info, 'mode', 'agent-full-access');
  view.agentReports(fullAccess);
  view.agentAnswers('mode', true);
  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(fullAccess, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);

  await expectNewChatsLine('New Codex chats start with Full access, 5.5.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { mode: 'agent-full-access', model: 'gpt-5.5' },
  });
});

test("Reset puts new chats with that agent back on the agent's defaults", async () => {
  const info = codexChat();
  const view = mountThread(info);
  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);
  await expectNewChatsLine('New Codex chats start with 5.5.');

  await userEvent.click(
    within(await openSettings()).getByRole('menuitem', { name: "Reset to Codex's defaults" }),
  );

  await expectNewChatsLine(null);
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toBeUndefined();
});

test('the larger context window switch applies to new chats and leaves the running one alone', async () => {
  codexCandidates.current = [
    { value: 'gpt-5.6-sol', label: '5.6 Sol', contextChoices: [272_000, 872_000], context: null },
  ];
  mountThread(codexChat());

  const row = within(await openSettings()).getByTestId('agent-thread-larger-context');
  expect(row.textContent).toBe('Larger context window');
  expect(row.getAttribute('title')).toBe('872k instead of 272k, for new chats');
  await userEvent.click(row);

  await vi.waitFor(() => expect(row.getAttribute('aria-checked')).toBe('true'));
  await userEvent.keyboard('{Escape}');
  await expectNewChatsLine('New Codex chats start with 872k context.');
  expect(sent.some((frame) => frame.op === 'set_config_option')).toBe(false);
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: {},
    contextWindow: 'largest',
  });
});

test('a model picked in a chat without a larger window also turns the larger context window off for new chats', async () => {
  codexCandidates.current = [
    { value: 'gpt-5.6-sol', label: '5.6 Sol', contextChoices: [272_000, 872_000], context: null },
    { value: 'gpt-5.5', label: '5.5', contextChoices: [272_000], context: null },
  ];
  const info = codexChat();
  const view = mountThread(info);
  const row = within(await openSettings()).getByTestId('agent-thread-larger-context');
  await userEvent.click(row);
  await vi.waitFor(() => expect(row.getAttribute('aria-checked')).toBe('true'));
  await userEvent.keyboard('{Escape}');
  await expectNewChatsLine('New Codex chats start with 872k context.');

  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);

  await expectNewChatsLine('New Codex chats start with 5.5.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { model: 'gpt-5.5' },
  });
});

test('a model picked in a chat that also has a larger window keeps the larger context window for new chats', async () => {
  codexCandidates.current = [
    { value: 'gpt-5.6-sol', label: '5.6 Sol', contextChoices: [272_000, 872_000], context: null },
    { value: 'gpt-5.5', label: '5.5', contextChoices: [272_000, 1_000_000], context: null },
  ];
  const info = codexChat();
  const view = mountThread(info);
  const row = within(await openSettings()).getByTestId('agent-thread-larger-context');
  await userEvent.click(row);
  await vi.waitFor(() => expect(row.getAttribute('aria-checked')).toBe('true'));
  await userEvent.keyboard('{Escape}');
  await expectNewChatsLine('New Codex chats start with 872k context.');

  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);

  await expectNewChatsLine('New Codex chats start with 5.5, 1M context.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { model: 'gpt-5.5' },
    contextWindow: 'largest',
  });
});

test('a Claude effort of Default picked in a chat counts as nothing saved for new chats', async () => {
  const info: ThreadInfo = {
    ...codexChat(),
    agent: { id: 'claude-acp', source: 'registry', name: 'Claude Agent' },
    modes: undefined,
    configOptions: [
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  };
  const view = mountThread(info);
  await pick(await openSettings(), 'Effort', 'High');
  view.agentReports(withValue(info, 'effort', 'high'));
  view.agentAnswers('effort', true);
  await expectNewChatsLine('New Claude Agent chats start with High.');

  await pick(await openSettings(), 'Effort', 'Default');
  view.agentReports(withValue(info, 'effort', 'default'));
  view.agentAnswers('effort', true);

  await expectNewChatsLine(null);
});

test('no larger context window switch for a model with only one window size', async () => {
  codexCandidates.current = [
    { value: 'gpt-5.6-sol', label: '5.6 Sol', contextChoices: [272_000], context: null },
  ];
  mountThread(codexChat());

  const menu = await openSettings();
  expect(within(menu).getByTestId('agent-thread-config-model')).not.toBeNull();
  expect(within(menu).queryByTestId('agent-thread-larger-context')).toBeNull();
});

const geminiChat = (currentModeId = 'default'): ThreadInfo => ({
  threadId: `settings-${crypto.randomUUID()}`,
  agent: { id: 'gemini', source: 'registry', name: 'Gemini' },
  title: 'Chat',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  modes: {
    currentModeId,
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
      { id: 'autoEdit', name: 'Auto edit' },
      { id: 'yolo', name: 'YOLO' },
    ],
  },
  configOptions: [],
});

test('an agent with session modes saves the last mode picked, including one that skips approval', async () => {
  const info = geminiChat();
  const view = mountThread(info);

  await pick(await openSettings(), 'Agent mode', 'Plan');
  view.agentReports({ ...geminiChat('plan'), threadId: info.threadId });
  view.agentAnswers('plan', true);
  await expectNewChatsLine('New Gemini chats start with Plan.');

  await pick(await openSettings(), 'Agent mode', 'YOLO');
  view.agentReports({ ...geminiChat('yolo'), threadId: info.threadId });
  view.agentAnswers('yolo', true);
  await expectNewChatsLine('New Gemini chats start with YOLO.');
  expect((await nextChatCreateFrame('gemini')).newChatSettings).toEqual({
    configOptions: {},
    mode: 'yolo',
  });
});

test('a chat that could not use a saved choice says what changed on this computer, and the choice is kept', async () => {
  const info = codexChat();
  const view = mountThread(info);
  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);
  await expectNewChatsLine('New Codex chats start with 5.5.');

  view.agentReports({
    ...info,
    newChatSettingsStale: [
      {
        kind: 'config-option',
        optionId: 'model',
        optionName: 'Model',
        saved: 'gpt-5.5',
        nowUsing: '5.6 Sol',
      },
      { kind: 'mode', saved: 'full-access', nowUsing: 'Auto' },
      { kind: 'context-window' },
    ],
  });

  expect((await screen.findByTestId('agent-thread-new-chat-stale')).textContent).toBe(
    [
      "Codex on this computer doesn't offer gpt-5.5 for Model, so this chat started on 5.6 Sol.",
      "Codex on this computer doesn't offer the full-access mode, so this chat started in Auto.",
      "Codex on this computer couldn't start with a larger context window, so this chat uses its normal one.",
    ].join(''),
  );
  await expectNewChatsLine('New Codex chats start with 5.5.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { model: 'gpt-5.5' },
  });
});

test('the local browser editor, which keeps no personal settings, applies a pick without reporting an unsaved one', async () => {
  const info = codexChat();
  const view = mountThread(info, [], { host: 'local-browser-editor' });

  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);

  await vi.waitFor(() =>
    expect(screen.getByRole('button', { name: /^Agent settings/ })).toMatchTextContent(/5\.5$/),
  );
  expect(await noticeTitlesUntilNow()).toEqual([]);
});

const SAVED_FOR_CODEX = {
  'agents.newChats': { 'codex-acp': { configOptions: { model: 'gpt-5.6-sol' } } },
};
const SETTINGS_FILE = '/test/settings.yml';
const MALFORMED_GROUP = { file: SETTINGS_FILE, line: 4, column: 3, message: 'agents' };
const INVALID_YAML = { file: SETTINGS_FILE, line: 7, column: 2, message: 'invalid YAML' };

test.each([
  {
    fault: 'one part of it is malformed',
    prepare: (endpoint: LocalEndpointStandIn) =>
      endpoint.answerLocal('me.settings.get', () =>
        Response.json({
          settings: {
            'agents.newChats': {
              value: {},
              source: 'unusable',
              capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
              problem: MALFORMED_GROUP,
            },
          },
        }),
      ),
    note: `The saved value can't be used, so the default is in effect. To change this setting, fix line 4, column 3 of ${SETTINGS_FILE}.`,
    toast: `What new chats start with: To change this setting, fix line 4, column 3 of ${isolatePath(SETTINGS_FILE)}.`,
  },
  {
    fault: 'it is not valid YAML',
    prepare: (endpoint: LocalEndpointStandIn) =>
      endpoint.personalSettings.setUnreadable(INVALID_YAML),
    note: `The defaults are in effect. Fix line 7, column 2 of ${SETTINGS_FILE}, or delete the file.`,
    toast: `What new chats start with: The defaults are in effect. Fix line 7, column 2 of ${isolatePath(SETTINGS_FILE)}, or delete the file.`,
  },
])(
  'a settings file that blocks changes because $fault is named by the switch it disables and when a pick is not saved',
  async ({ prepare, note, toast: description }) => {
    codexCandidates.current = [
      { value: 'gpt-5.6-sol', label: '5.6 Sol', contextChoices: [272_000, 872_000], context: null },
    ];
    const info = codexChat();
    const view = mountThread(info, [], { prepare });

    const menu = await openSettings();
    await waitFor(() => expect(menu).toMatchTextContent(note));
    const larger = within(menu).getByRole('menuitemcheckbox', { name: 'Larger context window' });
    expect(larger).toHaveAttribute('aria-disabled', 'true');
    expect(larger).toHaveAccessibleDescription(note);
    expect(
      within(menu).getByRole('menuitem', { name: /^Model\b/ }),
    ).not.toHaveAccessibleDescription(note);

    await pick(menu, 'Model', '5.5');
    view.agentReports(withValue(info, 'model', 'gpt-5.5'));
    view.agentAnswers('model', true);

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([{ type: 'error', title: 'Not saved', description }]),
    );
  },
);

test('a pick refused because the settings file broke after it was read names the line the refusal gives', async () => {
  const info = codexChat();
  let breakFile = () => {};
  const view = mountThread(info, [], {
    prepare: (endpoint) => {
      void endpoint.personalSettings.set(SAVED_FOR_CODEX);
      breakFile = () => endpoint.personalSettings.setUnreadable(INVALID_YAML);
    },
  });
  await expectNewChatsLine('New Codex chats start with 5.6 Sol.');
  breakFile();

  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);

  await vi.waitFor(() =>
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'Not saved',
        description: `What new chats start with: To change this setting, fix line 7, column 2 of ${isolatePath(SETTINGS_FILE)}.`,
      },
    ]),
  );
});

test('a pick whose save lost its answer is confirmed by the padded, reordered answer of the next read', async () => {
  const info = codexModesChat();
  const view = mountThread(info, [], {
    prepare: (endpoint) => {
      void endpoint.personalSettings.set(SAVED_FOR_CODEX);
      endpoint.answerLocal('me.settings.update', async (request) => {
        await endpoint.personalSettings.change(request);
        throw new TypeError('The answer was lost');
      });
      endpoint.answerLocal('me.settings.get', async () => {
        const reading = LocalMySettingsSchema.parse(await endpoint.personalSettings.read());
        const saved = reading.settings['agents.newChats'];
        assert(saved, 'the account keeps what new chats start with');
        return {
          ...reading,
          settings: {
            ...reading.settings,
            'agents.newChats': {
              ...saved,
              value: Object.fromEntries(
                Object.entries(saved.value).map(([agentId, choices]) => [
                  agentId,
                  {
                    ...choices,
                    configOptions: Object.fromEntries(
                      Object.entries(choices.configOptions).reverse(),
                    ),
                  },
                ]),
              ),
            },
          },
        };
      });
    },
  });
  const confirmed = 'New Codex chats will start with this too.';
  const notices = recordNoticeAttachments();
  await expectNewChatsLine('New Codex chats start with 5.6 Sol.');

  await pick(await openSettings(), 'Model', '5.5');
  const modelAnswered = withValue(info, 'model', 'gpt-5.5');
  view.agentReports(modelAnswered);
  view.agentAnswers('model', true);
  await vi.waitFor(() => expect(notices()).toEqual([confirmed]));
  await pick(await openSettings(), 'Mode', 'Read only');
  view.agentReports(withValue(modelAnswered, 'mode', 'read-only'));
  view.agentAnswers('mode', true);

  await vi.waitFor(() => expect(notices()).toEqual([confirmed, confirmed]));
});

test.each([
  { answer: 'arrives', lost: false },
  { answer: 'is lost', lost: true },
])(
  "a pick keeps what another window saved for another agent after this one last read it, when the save's answer $answer",
  async ({ lost }) => {
    const info = codexChat();
    let account: LocalEndpointStandIn['personalSettings'] | undefined;
    const view = mountThread(info, [], {
      prepare: (endpoint) => {
        account = endpoint.personalSettings;
        void account.set(SAVED_FOR_CODEX);
        if (!lost) return;
        endpoint.answerLocal('me.settings.update', async (request) => {
          await endpoint.personalSettings.change(request);
          throw new TypeError('The answer was lost');
        });
      },
    });
    assert(account, 'the window is served by the account settings');
    const notices = recordNoticeAttachments();
    await expectNewChatsLine('New Codex chats start with 5.6 Sol.');
    const savedForClaude = { configOptions: { model: 'opus' } };
    await account.set({
      'agents.newChats': { ...SAVED_FOR_CODEX['agents.newChats'], 'claude-acp': savedForClaude },
    });

    await pick(await openSettings(), 'Model', '5.5');
    view.agentReports(withValue(info, 'model', 'gpt-5.5'));
    view.agentAnswers('model', true);

    await vi.waitFor(() =>
      expect(notices()).toEqual(['New Codex chats will start with this too.']),
    );
    expect(
      LocalMySettingsSchema.parse(await account.read()).settings['agents.newChats']?.value,
    ).toMatchObject({
      'codex-acp': { configOptions: { model: 'gpt-5.5' } },
      'claude-acp': savedForClaude,
    });
  },
);
