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
    JSON.stringify({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info }),
  );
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

test('live warning severity and agent version are accessible without hovering', async () => {
  const info = codexChat();
  mountThread({ ...info, agent: { ...info.agent, version: '1.2.3' } });
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({
      op: 'notice',
      threadId: info.threadId,
      severity: 'warning',
      text: 'Low on context',
    }),
  );
  const note = await screen.findByRole('note');
  expect(within(note).getByText('Warning')).toBeVisible();
  expect(note.textContent).toContain('Low on context');
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({
      op: 'notice',
      threadId: info.threadId,
      severity: 'error',
      text: 'Low on context',
    }),
  );
  await waitFor(() => expect(within(screen.getByRole('note')).getByText('Error')).toBeVisible());
  expect(within(await openSettings()).getByText(/version 1\.2\.3/)).toBeVisible();
});

test('an expanded preview edit shows a file and its patch as changed lines', async () => {
  mountThread({ ...codexChat(), acpPreview: 'v2' }, [
    {
      kind: 'session_update',
      preview: true,
      ts: 1,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'patch',
        kind: 'edit',
        title: 'Edit',
        status: 'completed',
        locations: [{ path: '/example/notes.md' }],
        content: [
          {
            type: 'content',
            content: { type: 'text', text: '@@ -1 +1 @@\n-previous line\n+replacement line' },
            _meta: { patchFormat: 'git_patch' },
          },
        ],
      },
    },
  ]);
  const card = await screen.findByTestId('agent-thread-tool-call');
  await userEvent.click(within(card).getByRole('button'));
  expect(await within(card).findByText('/example/notes.md')).toBeVisible();
  expect(card.textContent).toContain('- previous line');
  expect(card.textContent).toContain('+ replacement line');
});

test('a Markdown plan renders as Markdown above the conversation', async () => {
  mountThread(codexChat(), [
    {
      kind: 'session_update',
      ts: 1,
      update: {
        sessionUpdate: 'plan_update',
        plan: { type: 'markdown', planId: 'p', content: '**Review the draft**' },
      },
    },
  ]);
  const plan = await screen.findByTestId('agent-markdown-plan');
  expect(await within(plan).findByText('Review the draft')).toBeVisible();
});

test('an ordinary host has no preview action or protocol label', async () => {
  mountThread(codexChat());
  expect(screen.queryByTestId('agent-thread-protocol')).toBeNull();
  expect(screen.queryByTestId('agent-thread-preview-fallback')).toBeNull();
  expect(within(await openSettings()).queryByTestId('agent-thread-preview')).toBeNull();
});

test.each(['pending', 'v1', 'v2'] as const)(
  'the header only labels a confirmed v2 connection: %s',
  (acpPreview) => {
    mountThread({ ...codexChat(), acpPreviewAvailable: true, acpPreview });
    expect(screen.queryByTestId('agent-thread-protocol')?.textContent).toBe(
      acpPreview === 'v2' ? 'ACP v2' : undefined,
    );
  },
);

test('a requested preview that negotiates v1 explains the fallback before the first send', async () => {
  const info: ThreadInfo = {
    ...codexChat(),
    agent: { id: 'antigravity-acp', source: 'registry', name: 'Antigravity' },
    acpPreviewAvailable: true,
    acpPreview: 'pending',
  };
  const { agentReports } = mountThread(info);
  expect(screen.queryByTestId('agent-thread-preview-fallback')).toBeNull();
  agentReports({ ...info, acpPreview: 'v1' });
  const notice = await screen.findByTestId('agent-thread-preview-fallback');
  expect(notice.textContent).toBe("ACP v2 isn't available for Antigravity. This chat uses ACP v1.");
  expect(screen.queryByTestId('agent-thread-protocol')).toBeNull();
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({
      op: 'event',
      threadId: info.threadId,
      seq: 0,
      event: { kind: 'user_message', content: 'Hello', ts: 1 },
    }),
  );
  await waitFor(() => expect(screen.queryByTestId('agent-thread-preview-fallback')).toBeNull());
});

test('a chat launched with a prompt shows a default-v2 fallback until the next send', async () => {
  const info: ThreadInfo = {
    ...codexChat(),
    acpPreviewAvailable: true,
    acpPreviewDefault: true,
    acpPreview: 'v1',
    lastSeq: 2,
  };
  mountThread(info, [
    { kind: 'user_message', content: 'Hello', beforeReady: true, ts: 1 },
    { kind: 'turn_started', ts: 2 },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 3 },
  ]);
  expect(await screen.findByTestId('agent-thread-preview-fallback')).toBeVisible();
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({
      op: 'event',
      threadId: info.threadId,
      seq: 3,
      event: { kind: 'user_message', content: 'Follow up', ts: 4 },
    }),
  );
  await waitFor(() => expect(screen.queryByTestId('agent-thread-preview-fallback')).toBeNull());
});

test('a reopened fallback chat keeps the explanation in settings, not above the composer', async () => {
  const info: ThreadInfo = {
    ...codexChat(),
    acpPreviewAvailable: true,
    acpPreview: 'v1',
    lastSeq: 0,
  };
  mountThread(info, [{ kind: 'user_message', content: 'Hello', ts: 1 }]);
  expect(screen.queryByTestId('agent-thread-preview-fallback')).toBeNull();
  const menu = await openSettings();
  expect(within(menu).getByText(/This chat uses ACP v1/)).toBeInTheDocument();
  expect(within(menu).queryByTestId('agent-thread-preview')).toBeNull();
});

test('a tester opens a separate empty preview with the same agent', async () => {
  const info = { ...codexChat(), acpPreviewAvailable: true };
  mountThread(info);
  expect(screen.queryByTestId('agent-thread-protocol')).toBeNull();
  const menu = await openSettings();
  const preview = within(menu).getByRole('menuitem', { name: /New chat.*ACP v2.*Beta/ });
  sent.length = 0;
  await userEvent.click(preview);
  await vi.waitFor(() =>
    expect(sent.find((f) => f.op === 'create')).toMatchObject({
      agent: { id: info.agent.id },
      acpPreview: true,
    }),
  );
  const creates = sent.filter((f) => f.op === 'create');
  expect(creates).toHaveLength(1);
  expect(creates[0]?.prompt).toBeUndefined();
  expect(creates[0]?.attachments).toBeUndefined();
});

test('answering a permission request tells the agent which of its choices was picked', async () => {
  const info: ThreadInfo = {
    ...codexChat(),
    agent: { id: 'claude-acp', source: 'registry', name: 'Claude' },
  };
  mountThread(info, [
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
});

test("one menu holds the agent's choices and switches, described on hover, and a pick back to its default leaves nothing saved", async () => {
  const info: ThreadInfo = {
    ...codexChat(),
    agent: { id: 'claude-acp', source: 'registry', name: 'Claude Agent' },
    modes: undefined,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        description: 'AI model to use',
        category: 'model',
        type: 'select',
        currentValue: 'sonnet',
        options: [
          { value: 'sonnet', name: 'Sonnet 5', description: 'Sonnet 5 · Best for everyday tasks' },
          { value: 'opus', name: 'Opus 5', description: 'Most capable for complex work' },
        ],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'fast',
        name: 'Fast mode',
        description: 'Faster responses on supported models',
        category: 'model_config',
        type: 'boolean',
        currentValue: true,
      },
    ],
  };
  const view = mountThread(info);

  const menu = await openSettings();
  const model = within(menu).getByTestId('agent-thread-config-model');
  expect(model.textContent).toBe('ModelSonnet 5');
  expect(model.getAttribute('title')).toBe('AI model to use');
  expect(within(menu).getByTestId('agent-thread-config-effort').textContent).toBe('EffortHigh');
  const fast = within(menu).getByTestId('agent-thread-config-fast');
  expect(fast.textContent).toBe('Fast mode');
  expect(fast.getAttribute('title')).toBe('Faster responses on supported models');
  expect(fast.getAttribute('aria-checked')).toBe('true');
  await userEvent.click(fast);
  expect(sent.filter((frame) => frame.op === 'set_config_option')).toEqual([
    {
      op: 'set_config_option',
      threadId: info.threadId,
      configId: 'fast',
      value: false,
      reqId: expect.any(String),
    },
  ]);
  await userEvent.click(within(menu).getByRole('menuitem', { name: /^Model\b/ }));
  const opus = await screen.findByRole('menuitemradio', { name: 'Opus 5' });
  expect(screen.getByRole('menuitemradio', { name: 'Sonnet 5' }).getAttribute('aria-checked')).toBe(
    'true',
  );
  expect(opus.textContent).toBe('Opus 5');
  expect(opus.getAttribute('title')).toBe('Most capable for complex work');
  await userEvent.keyboard('{Escape}{Escape}');
  await waitFor(() => expect(menu).not.toBeInTheDocument());
  const slower = withValue(info, 'fast', false);
  view.agentReports(slower);
  view.agentAnswers('fast', true);
  await pick(await openSettings(), 'Effort', 'Default');
  view.agentReports(withValue(slower, 'effort', 'default'));
  view.agentAnswers('effort', true);

  await expectNewChatsLine('New Claude Agent chats start with Fast mode off.');
  expect((await nextChatCreateFrame('claude-acp')).newChatSettings).toEqual({
    configOptions: { effort: 'default', fast: false },
  });
});

test('a model picked in a chat starts the next chat with that agent, even after a chat could not use it, until it is reset', async () => {
  const info = codexChat();
  const view = mountThread(info);
  await expectNewChatsLine(null);

  await pick(await openSettings(), 'Model', '5.5');
  expect(screen.getByRole('textbox')).not.toHaveFocus();
  expect(sent.filter((frame) => frame.op === 'set_config_option')).toEqual([
    {
      op: 'set_config_option',
      threadId: info.threadId,
      configId: 'model',
      value: 'gpt-5.5',
      reqId: expect.any(String),
    },
  ]);
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);

  await expectNewChatsLine('New Codex chats start with 5.5.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { model: 'gpt-5.5' },
  });
  expect(sent.some((frame) => frame.op === 'set_config_option')).toBe(false);
  expect((await nextChatCreateFrame('claude-acp')).newChatSettings).toBeUndefined();

  view.agentReports({
    ...info,
    configOptions: [
      ...(info.configOptions ?? []),
      {
        id: 'effort',
        name: 'Effort',
        type: 'select',
        currentValue: 'high',
        options: [{ value: 'high', name: 'High' }],
      },
      { id: 'web', name: 'Web search', type: 'boolean', currentValue: false },
    ],
    modes: {
      currentModeId: 'auto',
      availableModes: [
        { id: 'auto', name: 'Auto' },
        { id: 'full-access', name: 'Full access' },
      ],
    },
    newChatSettingsStale: [
      {
        kind: 'config-option',
        optionId: 'model',
        optionName: 'Model',
        saved: 'gpt-5.5',
        nowUsing: '5.6 Sol',
      },
      {
        kind: 'config-option',
        optionId: 'effort',
        optionName: 'Effort',
        saved: 'xhigh',
        nowUsing: 'High',
      },
      { kind: 'config-option', optionId: 'web', optionName: 'Web search', saved: true },
      { kind: 'mode', saved: 'full-access', nowUsing: 'Auto' },
      { kind: 'context-window' },
    ],
  });
  expect((await screen.findByTestId('agent-thread-new-chat-stale')).textContent).toBe(
    [
      "Codex on this computer couldn't use 5.5 for Model, so this chat started on 5.6 Sol.",
      "Codex on this computer doesn't offer xhigh for Effort, so this chat started on High.",
      "Codex on this computer couldn't use on for Web search, so this chat uses its default.",
      "Codex on this computer couldn't start in the Full access mode, so this chat started in Auto.",
      "Codex on this computer couldn't start with a larger context window, so this chat uses its normal one.",
    ].join(''),
  );
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { model: 'gpt-5.5' },
  });

  await userEvent.click(
    within(await openSettings()).getByRole('menuitem', { name: "Reset to Codex's defaults" }),
  );
  await expectNewChatsLine(null);
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toBeUndefined();
});

test('only a pick the agent confirms is saved for new chats, whatever else it reports and in whatever order it answers', async () => {
  const info = codexModesChat();
  const view = mountThread(info);

  await pick(await openSettings(), 'Model', '5.5');
  await pick(await openSettings(), 'Mode', 'Full access');
  const fullAccess = withValue(info, 'mode', 'agent-full-access');
  view.agentReports(fullAccess);
  view.agentReports({ ...fullAccess, status: 'running' });
  view.agentReports({ ...fullAccess, status: 'ready' });
  view.agentAnswers('mode', true);
  view.agentAnswers('model', false);
  view.agentReports(withValue(fullAccess, 'model', 'gpt-5.5'));

  await expectNewChatsLine('New Codex chats start with Full access.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { mode: 'agent-full-access' },
  });

  await pick(await openSettings(), 'Model', '5.6 Sol');
  await pick(await openSettings(), 'Mode', 'Read only');
  view.agentReports(withValue(info, 'mode', 'read-only'));
  view.agentAnswers('model', true);
  view.agentAnswers('mode', true);
  await expectNewChatsLine('New Codex chats start with Read only, 5.6 Sol.');
});

test('the larger context window applies to new chats only, and stays on for as long as the picked model has one', async () => {
  codexCandidates.current = [
    { value: 'gpt-5.6-sol', label: '5.6 Sol', contextChoices: [272_000, 872_000], context: null },
    { value: 'gpt-5.5', label: '5.5', contextChoices: [272_000, 1_000_000], context: null },
    { value: 'gpt-5.4', label: '5.4', contextChoices: [272_000], context: null },
  ];
  const info: ThreadInfo = {
    ...codexChat(),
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
          { value: 'gpt-5.4', name: '5.4' },
        ],
      },
    ],
  };
  const view = mountThread(info);

  const settings = await openSettings();
  const row = within(settings).getByTestId('agent-thread-larger-context');
  await waitFor(() => expect(settings).toContainElement(document.activeElement as HTMLElement));
  await userEvent.keyboard('{End}');
  await waitFor(() => expect(row).toHaveFocus());
  expect(within(row).getByText('Larger context window')).toBeVisible();
  expect(row).toHaveAccessibleName('Larger context window');
  expect(row).toHaveAccessibleDescription('872k instead of 272k, for new chats');
  expect(within(row).getByText('872k instead of 272k, for new chats')).toBeVisible();
  await userEvent.click(row);
  await vi.waitFor(() => expect(row.getAttribute('aria-checked')).toBe('true'));
  await userEvent.keyboard('{Escape}');
  await expectNewChatsLine('New Codex chats start with 872k context.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: {},
    contextWindow: 'largest',
  });
  expect(sent.some((frame) => frame.op === 'set_config_option')).toBe(false);

  await pick(await openSettings(), 'Model', '5.5');
  view.agentReports(withValue(info, 'model', 'gpt-5.5'));
  view.agentAnswers('model', true);
  await expectNewChatsLine('New Codex chats start with 5.5, 1M context.');
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { model: 'gpt-5.5' },
    contextWindow: 'largest',
  });

  await pick(await openSettings(), 'Model', '5.4');
  view.agentReports(withValue(info, 'model', 'gpt-5.4'));
  view.agentAnswers('model', true);
  await expectNewChatsLine('New Codex chats start with 5.4.');
  expect(within(await openSettings()).queryByTestId('agent-thread-larger-context')).toBeNull();
  expect((await nextChatCreateFrame('codex-acp')).newChatSettings).toEqual({
    configOptions: { model: 'gpt-5.4' },
  });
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

test('an agent with session modes saves the mode picked', async () => {
  const info = geminiChat();
  const view = mountThread(info);

  await pick(await openSettings(), 'Agent mode', 'YOLO');
  expect(sent.filter((frame) => frame.op === 'set_mode')).toEqual([
    { op: 'set_mode', threadId: info.threadId, modeId: 'yolo', reqId: expect.any(String) },
  ]);
  view.agentReports({ ...geminiChat('yolo'), threadId: info.threadId });
  view.agentAnswers('yolo', true);

  await expectNewChatsLine('New Gemini chats start with YOLO.');
  expect((await nextChatCreateFrame('gemini')).newChatSettings).toEqual({
    configOptions: {},
    mode: 'yolo',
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
