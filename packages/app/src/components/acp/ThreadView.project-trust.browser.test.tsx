import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { i18n } from '@/lib/i18n';
import { isolatePath } from '@/lib/path-utils';
import { toast } from '@/lib/toast';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { REQUESTS_TOGETHER_MS } from './chat-speech';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

class Socket {
  static OPEN = 1;
  static open = true;
  get readyState() {
    return Socket.open ? 1 : 3;
  }
  send(): void {}
  close(): void {}
}

afterEach(() => {
  Socket.open = true;
  toast.clearAll();
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const THREAD_ID = 'trust-thread';
const BRAIN_ID = 'brain-1';
const SETTINGS_FILE = '/test/settings.yml';

const request: ThreadEvent = {
  kind: 'project_trust_consent_request',
  requestId: 'trust-1',
  agentName: 'Claude Code',
  brainId: BRAIN_ID,
  brainName: 'Team notes',
  found: ['.mcp.json', '.claude/skills/deploy/SKILL.md'],
  complete: true,
  ts: 1,
};

function mountThread(events: ThreadEvent[]) {
  vi.stubGlobal('WebSocket', Socket);
  const info: ThreadInfo = {
    threadId: THREAD_ID,
    agent: { id: 'claude-acp', source: 'registry', name: 'Claude Code' },
    title: 'Chat',
    status: 'installing',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: events.length - 1,
    modes: null,
    configOptions: null,
    archived: false,
  };
  const client = getAgentThreadClient();
  client.setUrl('ws://trust/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  client.receiveServerFrame(
    JSON.stringify({ op: 'subscribed', threadId: THREAD_ID, fromSeq: 0, info }),
  );
  client.receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: THREAD_ID, fromSeq: 0, events }),
  );
  const respond = vi.spyOn(client, 'respondProjectTrustConsent');
  const device = createDeviceSettingsFixture();
  return {
    device,
    respond,
    show: () =>
      render(
        <I18nProvider i18n={i18n}>
          <device.Wrapper>
            <div className="h-[40rem] w-[40rem]">
              <ThreadView info={info} />
            </div>
            <BaseToaster />
          </device.Wrapper>
        </I18nProvider>,
      ),
  };
}

async function savedAnswers(device: ReturnType<typeof createDeviceSettingsFixture>) {
  return (await device.settings.get(undefined)).settings['agents.trustedBrains']?.value;
}

function heardRequests() {
  window.focus();
  const regions = recordLiveRegions();
  return () =>
    regions()
      .filter(
        ({ kind, element, state }) =>
          kind === 'write' &&
          element.getAttribute('aria-live') === 'assertive' &&
          state.text !== '',
      )
      .map(({ state }) => state.text);
}

async function framesPass() {
  for (let frame = 0; frame < 4; frame += 1)
    await new Promise((resolve) => requestAnimationFrame(resolve));
}

test('the first chat asks, then saves the answer for this brain on this computer', async () => {
  const { device, respond, show } = mountThread([request]);
  const heard = heardRequests();
  show();
  await waitFor(() => expect(heard()).toEqual(["Allow this brain's agent config?"]));
  await userEvent.click(await screen.findByTestId('agent-thread-project-trust-decline'));
  expect(respond).toHaveBeenCalledWith(THREAD_ID, 'trust-1', { kind: 'declined' });
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Message Claude Code' })).toHaveFocus(),
  );
  await waitFor(async () => expect(await savedAnswers(device)).toEqual({ [BRAIN_ID]: 'declined' }));
});

function refuseToSave(device: ReturnType<typeof createDeviceSettingsFixture>) {
  device.endpoint.answerLocal('device.settings.get', () =>
    Response.json({
      settings: {
        'agents.trustedBrains': {
          value: {},
          source: 'unusable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: { file: SETTINGS_FILE, line: 4, column: 3, message: 'agents' },
        },
      },
    }),
  );
}

test('an answer that can be neither saved nor sent leaves focus on the question', async () => {
  const { device, respond, show } = mountThread([request]);
  refuseToSave(device);
  show();
  const allow = await screen.findByTestId('agent-thread-project-trust-allow');
  Socket.open = false;
  await userEvent.click(allow);
  expect(respond).toHaveReturnedWith(false);
  expect(allow).toBeVisible();
  expect(allow).toHaveFocus();
});

test('a question answered while the chat is offline is not asked again a minute later', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { respond, show } = mountThread([request]);
  const heard = heardRequests();
  show();
  await vi.waitFor(() => expect(heard()).toEqual(["Allow this brain's agent config?"]));
  Socket.open = false;
  act(() => screen.getByTestId('agent-thread-project-trust-decline').click());
  expect(respond).toHaveReturnedWith(false);
  await vi.waitFor(() =>
    expect(screen.queryByTestId('agent-thread-project-trust-decline')).toBeNull(),
  );
  await act(() => vi.advanceTimersByTimeAsync(61_000));
  await framesPass();
  expect(heard()).toEqual(["Allow this brain's agent config?"]);
});

test('an answer that cannot be saved still answers the chat, and says why it was not saved', async () => {
  const { device, respond, show } = mountThread([request]);
  refuseToSave(device);
  show();
  await userEvent.click(await screen.findByTestId('agent-thread-project-trust-allow'));
  expect(respond).toHaveBeenCalledWith(THREAD_ID, 'trust-1', { kind: 'granted' });
  await waitFor(() =>
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'Not saved',
        description: `Agent config files: To change this setting, fix line 4, column 3 of ${isolatePath(SETTINGS_FILE)}.`,
      },
    ]),
  );
});

test('an answer keeps the one another window saved for its brain after this one last read them', async () => {
  const { device, show } = mountThread([request]);
  show();
  const allow = await screen.findByTestId('agent-thread-project-trust-allow');
  await device.settings.update({ set: { 'agents.trustedBrains': { 'brain-2': 'declined' } } });
  await userEvent.click(allow);
  await waitFor(async () =>
    expect(await savedAnswers(device)).toEqual({ 'brain-2': 'declined', [BRAIN_ID]: 'trusted' }),
  );
});

test('the file list groups files by the tools that read them, this chat first', async () => {
  const { show } = mountThread([
    {
      ...request,
      agentId: 'codex-acp',
      agentName: 'Codex',
      found: ['.mcp.json', '.codex/config.toml', '.opencode/plugins/for\u202Emat.ts'],
    },
  ]);
  show();
  await userEvent.click(await screen.findByTestId('agent-thread-project-trust-files'));
  const terms = await screen.findAllByRole('term');
  expect(terms.map((term) => term.textContent)).toEqual([
    'Codex · this chat',
    'Claude Code, GitHub Copilot, Qwen Code',
    'OpenCode',
  ]);
  expect(screen.getByText('.opencode/plugins/for\\u202emat.ts')).toBeVisible();
});

test.each([
  [true, true],
  [false, false],
])(
  'a brain that can be shared (%s) says everyone who can edit it can change the files: %s',
  async (sharedBrain, says) => {
    mountThread([{ ...request, sharedBrain }]).show();
    const text = (await screen.findByTestId('agent-thread-project-trust')).textContent ?? '';
    expect(text.includes('Anyone who can edit this brain')).toBe(says);
    expect(text.includes('a repository you downloaded')).toBe(!says);
  },
);

test('a brain answered before is answered again without asking', async () => {
  const { device, respond, show } = mountThread([request]);
  await device.settings.update({ set: { 'agents.trustedBrains': { [BRAIN_ID]: 'trusted' } } });
  const heard = heardRequests();
  show();
  await waitFor(() =>
    expect(respond).toHaveBeenCalledWith(THREAD_ID, 'trust-1', { kind: 'granted' }),
  );
  expect(respond).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('agent-thread-project-trust-allow')).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, REQUESTS_TOGETHER_MS));
  await framesPass();
  expect(heard()).toEqual([]);
});

test('a decline reads back as a scratch folder for an agent that cannot skip the files', async () => {
  const { show } = mountThread([
    { ...request, agentName: 'Cursor', withoutConfig: 'scratch' },
    { kind: 'project_trust_consent_resolved', requestId: 'trust-1', decision: 'declined', ts: 2 },
  ]);
  show();
  expect((await screen.findByTestId('agent-thread-project-trust')).textContent).toContain(
    'scratch folder',
  );
});

test('a decline reads back as running without the files for an agent that can skip them', async () => {
  const { show } = mountThread([
    request,
    { kind: 'project_trust_consent_resolved', requestId: 'trust-1', decision: 'declined', ts: 2 },
  ]);
  show();
  const line = (await screen.findByTestId('agent-thread-project-trust')).textContent;
  expect(line).toContain("running without Team notes's agent config");
  expect(line).not.toContain('scratch');
});

test('a folder that could not be checked fully asks without listing a made-up file', async () => {
  const { show } = mountThread([{ ...request, found: [], complete: false }]);
  show();
  expect((await screen.findByTestId('agent-thread-project-trust')).textContent).toContain(
    'too large or unreadable to check fully',
  );
  expect(screen.queryByTestId('agent-thread-project-trust-files')).toBeNull();
});

test.each([false, true])(
  'an incomplete scan explains the gap without inventing changes (known changes: %s)',
  async (hasChanges) => {
    mountThread([
      {
        kind: 'project_config_changed',
        brainName: 'Team notes',
        added: [],
        changed: hasChanges ? ['opencode.json'] : [],
        incomplete: true,
        ts: 1,
      },
    ]).show();
    const text = await waitFor(() => {
      const line = screen.getByTestId('agent-thread-project-config-changed');
      expect(line).toBeVisible();
      const rendered = line.innerText;
      expect(rendered).toContain(
        'OpenKnowledge couldn’t check all folders for agent config changes.',
      );
      return rendered;
    });
    expect(text.includes('changed since your last chat')).toBe(hasChanges);
    expect(text.includes('opencode.json')).toBe(hasChanges);
  },
);

test.each(['prompt', 'earlier', 'changed'])(
  'the %s counts config files omitted from the display list',
  async (kind) => {
    const paths = Array.from({ length: 20 }, (_, i) => `.opencode/plugins/p${i}.ts`);
    mountThread([
      kind === 'prompt'
        ? { ...request, found: paths, omitted: 2 }
        : {
            kind: 'project_config_changed',
            brainName: 'Team notes',
            added: paths,
            changed: [],
            ...(kind === 'earlier' ? { earlier: true as const } : {}),
            omitted: 2,
            ts: 1,
          },
    ]).show();
    const line = await screen.findByTestId(
      kind === 'prompt' ? 'agent-thread-project-trust' : 'agent-thread-project-config-changed',
    );
    if (kind === 'earlier') {
      await waitFor(() => expect(line.innerText).toContain('and 2 more files'));
      return;
    }
    await waitFor(() =>
      expect(line.innerText).toContain(kind === 'prompt' ? '22 files' : 'and 20 more files'),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Which files' }));
    expect(await screen.findByText('And 2 more files')).toBeVisible();
  },
);

test('an allowed brain whose config changed shows one line that names two files and lists all four', async () => {
  mountThread([
    {
      kind: 'project_config_changed',
      brainName: 'Team notes',
      added: ['.codex/con\u202Efig.toml'],
      changed: ['.mcp.json', '.claude/settings.json', 'opencode.json'],
      ts: 1,
    },
  ]).show();
  const line = await screen.findByTestId('agent-thread-project-config-changed');
  expect(line.textContent).toContain(
    "Team notes's agent config changed since your last chat here: .codex/con\\u202efig.toml, .mcp.json and 2 more files. Review it in Brain settings › Folder sync › Agent config files.",
  );
  expect(screen.queryByTestId('agent-thread-project-trust-allow')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Which files' }));
  expect((await screen.findAllByRole('definition')).map((file) => file.textContent)).toEqual(
    expect.arrayContaining([
      '.codex/con\\u202efig.toml',
      '.mcp.json',
      '.claude/settings.json',
      'opencode.json',
    ]),
  );
  expect(screen.getByText('opencode.json')).toBeVisible();
});

test('a change line that names every file offers no list', async () => {
  mountThread([
    {
      kind: 'project_config_changed',
      brainName: 'Team notes',
      added: ['opencode.json'],
      changed: ['.mcp.json', '.claude/settings.json'],
      ts: 1,
    },
  ]).show();
  expect((await screen.findByTestId('agent-thread-project-config-changed')).textContent).toContain(
    'opencode.json, .mcp.json, .claude/settings.json.',
  );
  expect(screen.queryByRole('button', { name: 'Which files' })).toBeNull();
});

test('a brain allowed before its first chat shows one line listing files that includes', async () => {
  mountThread([
    {
      kind: 'project_config_changed',
      brainName: 'Team notes',
      added: [
        '.mcp.json',
        'opencode.json',
        '.codex/config.toml',
        '.claude/skills/a\u202Eb/SKILL.md',
      ],
      changed: [],
      earlier: true,
      ts: 1,
    },
  ]).show();
  expect((await screen.findByTestId('agent-thread-project-config-changed')).textContent).toBe(
    "This brain's agent config is allowed. That includes: .mcp.json, opencode.json, .codex/config.toml, .claude/skills/a\\u202eb/SKILL.md.",
  );
});
