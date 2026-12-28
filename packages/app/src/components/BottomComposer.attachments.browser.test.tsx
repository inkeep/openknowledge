import {
  parseThreadClientFrame,
  type ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkAgentPlace, OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { brainKey, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { composerArrivesAtRest } from '@/components/composer-at-rest.test-helper';
import {
  __resetComposerDraftForTests,
  setComposerDraftAgent,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import type { TerminalLaunchContextValue } from '@/components/handoff/TerminalLaunchContext';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import {
  attachmentChipEvidence,
  dispatchToStoreAs,
  storeChannel,
} from '@/editor/composer-drop.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { AgentThreadClient, getAgentThreadClient } from '@/lib/acp/thread-client';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { terminalCliId, threadAgentId } from '@/lib/unified-agent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

composerArrivesAtRest();

vi.doMock('@/components/handoff/TargetIcon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/TargetIcon')>();
  return {
    ...actual,
    TargetIcon: ({ id }: { id: string }) => <span data-testid={`target-icon-${id}`} />,
  };
});

let installStates: Record<string, { installed: boolean | null }> = {};
vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: installStates, refresh: () => Promise.resolve() }),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }) };
});

vi.doMock('@/hooks/use-selection-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-selection-context')>();
  return { ...actual, useSelectionContext: () => null, usePublishFrontmatterSelection: () => {} };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});

vi.doMock('@/lib/onboarding-signals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/onboarding-signals')>();
  return { ...actual, recordOnboardingUsedAgents: () => {} };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({
      dispatch: () => Promise.resolve({ ok: true }),
    }),
  };
});

const { toast } = await import('@/lib/toast');

const ALL_INSTALLED: Record<string, { installed: boolean | null }> = {
  'claude-code': { installed: true },
  codex: { installed: true },
  cursor: { installed: true },
};

const INSTRUCTION = 'please describe the attached picture';

type DesktopDouble = {
  readonly [Member in keyof OkDesktopBridge]?: OkDesktopBridge[Member] extends (
    ...args: never[]
  ) => unknown
    ? OkDesktopBridge[Member]
    : Partial<OkDesktopBridge[Member]>;
};

function installDesktop(double: DesktopDouble): void {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: double });
}

function dropFileOn(target: Element, file: File): void {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  act(() => {
    for (const type of ['dragenter', 'dragover', 'drop']) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }
  });
}

class LaunchSocket {
  static OPEN = 1;
  static current: LaunchSocket;
  readyState = 1;
  sent: string[] = [];
  constructor() {
    LaunchSocket.current = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {}
}

async function acceptLaunch(launch: AgentThreadLaunchDetail) {
  const agent = launch.agent;
  if (agent === null) throw new Error('The launch names no agent');
  vi.stubGlobal('WebSocket', LaunchSocket);
  const client = new AgentThreadClient();
  client.setUrl('ws://fixture/collab/thread');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    }),
  );
  const pending = client
    .createThread({
      agent,
      attachments: launch.attachments ?? undefined,
      attachmentDraftId: launch.attachmentDraftId,
      prompt: launch.prompt ?? undefined,
    })
    .then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  try {
    await waitFor(() =>
      expect(
        LaunchSocket.current.sent
          .map(parseThreadClientFrame)
          .some((frame) => frame?.op === 'create'),
      ).toBe(true),
    );
    const frame = LaunchSocket.current.sent
      .map(parseThreadClientFrame)
      .find((frame) => frame?.op === 'create');
    if (frame?.op !== 'create') throw new Error('No create frame');
    const info: ThreadInfo = {
      threadId: 'accepted-thread',
      agent: { ...agent, name: 'Scripted agent' },
      lastSeq: -1,
      status: 'ready',
      createdAt: 1,
      lastActivityAt: 1,
      title: 'Accepted',
    };
    client.receiveServerFrame(JSON.stringify({ op: 'created', reqId: frame.reqId, info }));
    const outcome = await pending;
    if (!outcome.ok) throw outcome.error;
    return frame;
  } finally {
    client.setUrl(null);
  }
}

let activeSurface: 'ask' | 'create' = 'ask';
const launchInTerminal = vi.fn<TerminalLaunchContextValue['launchInTerminal']>();

function sendButton() {
  return screen.getByTestId(activeSurface === 'ask' ? 'ask-ai-send' : 'create-with-agent');
}

async function renderComposer() {
  const { BottomComposer } = await import('./BottomComposer');
  const { TerminalLaunchProvider } = await import('@/components/handoff/TerminalLaunchContext');
  const { CreatePromptComposer } = await import('./empty-state/CreatePromptComposer');
  return renderWithI18n(
    <TerminalLaunchProvider value={{ launchInTerminal, installedClis: { claude: true } }}>
      {activeSurface === 'create' ? (
        <CreatePromptComposer scenario="new-project" />
      ) : (
        <BottomComposer documentPath="notes.md" surface="wysiwyg" />
      )}
    </TerminalLaunchProvider>,
  );
}

function seedInstructionDraft() {
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: INSTRUCTION }] }],
  });
}

function getInput() {
  return screen.getByRole('textbox', {
    name: activeSurface === 'ask' ? 'Ask AI' : 'Ask an agent',
  });
}

let launches: AgentThreadLaunchDetail[] = [];
let confirmLaunches = true;
let unsubscribeLaunches: (() => void) | null = null;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  activeSurface = 'ask';
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  installStates = { ...ALL_INSTALLED };
  toast.clearAll();
  launchInTerminal.mockReset();
  launches = [];
  confirmLaunches = true;
  unsubscribeLaunches = subscribeToAgentThreadLaunchRequests((detail) => {
    launches.push(detail);
    if (confirmLaunches) queueMicrotask(() => detail.onSettled?.(true));
  });
  window.localStorage.clear();
  __resetComposerDraftForTests();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
});

afterEach(async () => {
  cleanup();
  unsubscribeLaunches?.();
  consoleErrorSpy.mockRestore();
  vi.unstubAllGlobals();
  delete window.okDesktop;
  await commands.chatAttachmentStore({ kind: 'close' });
});

test.each(['ask', 'create'] as const)(
  '%s explains replacement allocation failure while preserving the edited draft',
  async (surface) => {
    activeSurface = surface;
    await commands.chatAttachmentStore({ kind: 'open' });
    installDesktop({
      getPathForFile: () => null,
      chatAttachments: storeChannel,
      platform: 'darwin',
      config: { cloudProject: null },
    });
    confirmLaunches = false;
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    try {
      await renderComposer();
      dropFileOn(getInput(), new File(['original'], 'retained.pdf', { type: 'application/pdf' }));
      await waitFor(() => expect(attachmentChipEvidence('retained.pdf')).not.toBeNull());
      await userEvent.click(sendButton());
      await waitFor(() => expect(launches).toHaveLength(1));
      await userEvent.fill(getInput(), 'Newer draft');
      await act(async () => launches[0]?.onSettled?.(true));
      expect(getInput().textContent).toContain('Newer draft');
      expect(attachmentChipEvidence('retained.pdf')).not.toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      await commands.chatAttachmentStore({ kind: 'block-uploads' });
      await userEvent.click(sendButton());
      await waitFor(() =>
        expect(screen.getByRole('alert').textContent).toContain(
          'Attachments could not be prepared',
        ),
      );
      await waitFor(() => expect(screen.queryByText('Sending')).toBeNull());
      expect(attachmentChipEvidence('retained.pdf')).not.toBeNull();
      expect(launches).toHaveLength(1);
      expect(getInput().textContent).toContain('Newer draft');
      expect(screen.getByRole('alert').textContent).toContain('Attachments could not be prepared');
      expect(screen.getAllByRole('button', { name: 'Remove retained.pdf' })).toHaveLength(1);
      await commands.chatAttachmentStore({ kind: 'unblock-uploads' });
      await userEvent.click(sendButton());
      await waitFor(() => expect(launches).toHaveLength(2));
      await act(async () => launches[1]?.onSettled?.(true));
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false);
      });
    }
  },
);

const QUICK_AGENT = { source: 'custom', id: 'quick-agent' } as const;

const NO_ANSWER = {
  how: 'the app fails to answer for its attachments',
  says: 'Message not sent. Your draft was kept.',
  answers: false,
} as const;
const REFUSED = {
  how: 'its attachments are refused',
  says: 'Attachments could not be prepared',
  answers: true,
} as const;

async function openWithFailingAttachments(failure: typeof NO_ANSWER | typeof REFUSED) {
  await commands.chatAttachmentStore({ kind: 'open' });
  let answers = true;
  installDesktop({
    getPathForFile: () => null,
    chatAttachments: {
      dispatch: (request) =>
        answers
          ? storeChannel.dispatch(request)
          : Promise.reject(
              new Error("Error invoking remote method 'ok:chat-attachments:dispatch': Error"),
            ),
    },
    platform: 'darwin',
    config: { cloudProject: null },
  });
  confirmLaunches = false;
  registerAgent({ ...QUICK_AGENT, name: 'Scripted quick-agent' });
  seedInstructionDraft();
  return {
    async sendUnprepared() {
      answers = failure.answers;
      await commands.chatAttachmentStore({ kind: 'block-uploads' });
      await userEvent.click(sendButton());
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(failure.says));
      await waitFor(() => expect(screen.queryByText('Sending')).toBeNull());
    },
  };
}

async function attach(name: string) {
  dropFileOn(getInput(), new File([name], name, { type: 'application/pdf' }));
  await waitFor(() => expect(attachmentChipEvidence(name)).not.toBeNull());
}

async function sendToOlderChat() {
  await userEvent.click(sendButton());
  await waitFor(() => expect(launches).toHaveLength(1));
}

async function failToStartOlderChat() {
  await act(async () => launches[0]?.onSettled?.(false, 'The older chat did not start.'));
  expect(screen.getByRole('alert').textContent).toContain('The older chat did not start.');
}

test.each([
  { surface: 'ask', ...NO_ANSWER },
  { surface: 'ask', ...REFUSED },
  { surface: 'create', ...NO_ANSWER },
  { surface: 'create', ...REFUSED },
] as const)(
  '$surface says the message was not sent when $how, also while an older chat is tried again',
  async ({ surface, ...failure }) => {
    activeSurface = surface;
    const { sendUnprepared } = await openWithFailingAttachments(failure);
    await renderComposer();
    await attach('retained.pdf');
    await sendToOlderChat();
    await userEvent.fill(getInput(), 'Newer draft');
    await failToStartOlderChat();

    await sendUnprepared();

    expect(launches).toHaveLength(1);
    expect(getInput().textContent).toContain('Newer draft');
    expect(attachmentChipEvidence('retained.pdf')).not.toBeNull();

    act(() => expect(launches[0]?.parking?.retry?.()).toBe(true));
    expect(screen.getByRole('alert').textContent).toContain(failure.says);
    await act(async () => launches[0]?.onSettled?.(true));
    expect(screen.getByRole('alert').textContent).toContain(failure.says);
    expect(getInput().textContent).toContain('Newer draft');
  },
);

test.each(['ask', 'create'] as const)(
  '%s no longer says the message was not sent once an older chat delivers the same message',
  async (surface) => {
    activeSurface = surface;
    const { sendUnprepared } = await openWithFailingAttachments(REFUSED);
    await renderComposer();
    await attach('retained.pdf');
    await sendToOlderChat();
    await failToStartOlderChat();
    await sendUnprepared();

    act(() => expect(launches[0]?.parking?.retry?.()).toBe(true));
    await act(async () => launches[0]?.onSettled?.(true));

    await waitFor(() => expect(getInput().textContent).not.toContain(INSTRUCTION));
    expect(attachmentChipEvidence('retained.pdf')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

test.each(['ask', 'create'] as const)(
  '%s lets a terminal restart with its prompt without losing a later attachment failure',
  async (surface) => {
    activeSurface = surface;
    const { sendUnprepared } = await openWithFailingAttachments(REFUSED);
    setComposerDraftAgent(terminalCliId('claude'));
    await renderComposer();
    await userEvent.click(sendButton());
    await waitFor(() => expect(launchInTerminal).toHaveBeenCalledTimes(1));
    const [, , settle, resume] = launchInTerminal.mock.calls[0] ?? [];
    act(() => settle?.(false));
    expect(screen.getByRole('alert').textContent).toContain('Message not sent.');
    act(() => expect(resume?.()).toBe(true));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => settle?.(false));
    expect(screen.getByRole('alert').textContent).toContain('Message not sent.');
    act(() => setComposerDraftAgent(threadAgentId(QUICK_AGENT)));
    await attach('removed.pdf');
    await attach('retained.pdf');
    await userEvent.click(page.getByRole('button', { name: 'Remove removed.pdf' }));
    await waitFor(() => expect(attachmentChipEvidence('removed.pdf')).toBeNull());
    await sendUnprepared();
    expect(launches).toHaveLength(0);

    act(() => expect(resume?.()).toBe(true));
    expect(screen.getByRole('alert').textContent).toContain(REFUSED.says);
    act(() => settle?.(false));
    expect(screen.getByRole('alert').textContent).toContain(REFUSED.says);
    expect(getInput().textContent).toContain(INSTRUCTION);
    act(() => expect(resume?.()).toBe(true));
    act(() => settle?.(true));
    expect(attachmentChipEvidence('retained.pdf')).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(REFUSED.says);
  },
);

test.each(['ask', 'create'] as const)(
  '%s does not grant a pending later file directory with a native-path launch',
  async (surface) => {
    activeSurface = surface;
    await commands.chatAttachmentStore({ kind: 'open' });
    const firstPath = await commands.chatAttachmentStore({
      kind: 'write',
      name: 'native-first.pem',
      text: 'first',
    });
    let releaseCheck: ((result: 'exists') => void) | undefined;
    let checking = false;
    installDesktop({
      getPathForFile: (file: File) => (file.name === 'native-first.pem' ? firstPath : null),
      chatAttachments: storeChannel,
      project: {
        checkTargetExists: () => {
          checking = true;
          const { promise, resolve } = Promise.withResolvers<'exists'>();
          releaseCheck = resolve;
          return promise;
        },
      },
      platform: 'darwin',
      config: { cloudProject: null },
    });
    confirmLaunches = false;
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    let releaseBytes: ((bytes: ArrayBuffer) => void) | undefined;
    try {
      await renderComposer();
      dropFileOn(
        getInput(),
        new File(['first'], 'native-first.pem', { type: 'application/x-pem-file' }),
      );
      await waitFor(() => expect(attachmentChipEvidence('native-first.pem')).not.toBeNull());
      await userEvent.click(sendButton());
      await waitFor(() => expect(checking).toBe(true));
      let reading = false;
      const { promise: bytes, resolve } = Promise.withResolvers<ArrayBuffer>();
      releaseBytes = resolve;
      const laterFile = new File(['private later'], 'later-private.pdf', {
        type: 'application/pdf',
      });
      Object.defineProperty(laterFile, 'arrayBuffer', {
        value: () => {
          reading = true;
          return bytes;
        },
      });
      dropFileOn(getInput(), laterFile);
      await waitFor(() => expect(reading).toBe(true));
      await act(async () => releaseCheck?.('exists'));
      await waitFor(() => expect(launches).toHaveLength(1));
      expect(launches[0]?.attachments?.map((p) => p.name)).toEqual(['native-first.pem']);
      expect(launches[0]?.attachments).toMatchObject([{ path: firstPath }]);
      await act(async () => releaseBytes?.(new TextEncoder().encode('private later').buffer));
      await waitFor(() => expect(attachmentChipEvidence('later-private.pdf')).not.toBeNull());
      const launch = launches[0];
      if (launch === undefined) throw new Error('No launch');
      const frame = await acceptLaunch(launch);
      if (frame.attachmentDraftId === undefined) throw new Error('No granted directory');
      const granted = await commands.chatAttachmentStore({
        kind: 'draft-contents',
        draftId: frame.attachmentDraftId,
      });
      expect(granted.names).toHaveLength(0);
    } finally {
      releaseCheck?.('exists');
      releaseBytes?.(new TextEncoder().encode('private later').buffer);
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false);
      });
    }
  },
);

test.each(['ask', 'create'] as const)(
  '%s submits its prepared files and keeps a later completed paste for the next request',
  async (surface) => {
    activeSurface = surface;
    const store = await commands.chatAttachmentStore({ kind: 'open' });
    let releaseCheck: ((value: 'exists') => void) | undefined;
    let checking = false;
    installDesktop({
      getPathForFile: () => null,
      chatAttachments: storeChannel,
      project: {
        checkTargetExists: () => {
          checking = true;
          const { promise, resolve } = Promise.withResolvers<'exists'>();
          releaseCheck = resolve;
          return promise;
        },
      },
      platform: 'darwin',
      config: { cloudProject: null },
    });
    confirmLaunches = false;
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    try {
      await renderComposer();
      dropFileOn(getInput(), new File(['first'], 'first.pdf', { type: 'application/pdf' }));
      await waitFor(() => expect(attachmentChipEvidence('first.pdf')).not.toBeNull());
      await userEvent.click(sendButton());
      await waitFor(() => expect(checking).toBe(true));
      dropFileOn(
        getInput(),
        new File([new Uint8Array([0, 255, 17])], 'later-binary.pdf', { type: 'application/pdf' }),
      );
      await waitFor(() => expect(attachmentChipEvidence('later-binary.pdf')).not.toBeNull());
      await act(async () => releaseCheck?.('exists'));
      await waitFor(() => expect(launches).toHaveLength(1));
      const launch = launches[0];
      if (launch?.attachmentDraftId === undefined) throw new Error('No prepared directory');
      expect(launch.attachments?.map((part) => part.name)).toEqual(['first.pdf']);
      const reserved = `${store.uploads}${store.separator}${launch.attachmentDraftId}`;
      const first = launch.attachments?.[0];
      if (first === undefined || !('path' in first) || first.path === undefined)
        throw new Error('No submitted path');
      expect(first.path.startsWith(`${reserved}${store.separator}`)).toBe(true);
      const staged = await commands.chatAttachmentStore({
        kind: 'draft-contents',
        draftId: launch.attachmentDraftId,
      });
      expect(staged.files).toEqual([[102, 105, 114, 115, 116]]);
      await act(async () => launch.onSettled?.(true));
      expect(attachmentChipEvidence('later-binary.pdf')).not.toBeNull();
      expect(attachmentChipEvidence('first.pdf')).toBeNull();
      expect(getInput().textContent).toContain(INSTRUCTION);
    } finally {
      releaseCheck?.('exists');
      await act(async () => {
        for (const launch of launches) launch.onSettled?.(false);
      });
    }
  },
);

test.each(['ask', 'create'] as const)(
  '%s keeps Browser draft behavior when another file is attached during a launch',
  async (surface) => {
    activeSurface = surface;
    confirmLaunches = false;
    delete window.okDesktop;
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    await renderComposer();
    dropFileOn(getInput(), new File(['first'], 'first.txt', { type: 'text/plain' }));
    await waitFor(() => expect(attachmentChipEvidence('first.txt')).not.toBeNull());
    await userEvent.click(sendButton());
    await waitFor(() => expect(launches).toHaveLength(1));
    dropFileOn(getInput(), new File(['later'], 'later.txt', { type: 'text/plain' }));
    await waitFor(() => expect(attachmentChipEvidence('later.txt')).not.toBeNull());
    await act(async () => launches[0]?.onSettled?.(true));
    expect(attachmentChipEvidence('first.txt')).not.toBeNull();
    expect(attachmentChipEvidence('later.txt')).not.toBeNull();
    expect(getInput().textContent).toContain(INSTRUCTION);
  },
);

expectPageListDoublesToConform('usePageList');

const deviceBrain = () => ({
  host: 'device' as const,
  brainId: parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the brain id parses'),
});

describe('a prompt whose place is left while its files are checked', () => {
  const show = (brain: ReturnType<typeof deviceBrain>) => {
    switchBrainScope({ brainPath: null });
    enterBrain({ brain, server: window.location.origin });
  };

  type Attachments = NonNullable<OkDesktopBridge['chatAttachments']>;

  function mainProcess(sentFrom: ReturnType<typeof deviceBrain>) {
    const sentHost = brainKey(sentFrom);
    const reached = new Set<string>();
    const answers = {
      openPlace: async (host: string): Promise<OkAgentPlace | null> => {
        if (host !== sentHost) return null;
        reached.add(host);
        return {
          view: { kind: 'brain', brain: sentFrom, name: null },
          folder: null,
          endpoint: { threadUrl: 'ws://fixture/collab/thread', apiBase: '', token: '' },
        };
      },
      dispatch: async (
        ...[request, host]: Parameters<Attachments['dispatch']>
      ): ReturnType<Attachments['dispatch']> => {
        const shown = getAgentThreadClient().host;
        const asked = host ?? shown;
        return asked !== undefined && (asked === shown || reached.has(asked))
          ? dispatchToStoreAs(asked, request)
          : { ok: false, reason: 'not-allowed' };
      },
    };
    return { sentHost, answers };
  }

  async function attach(...names: string[]) {
    for (const name of names) {
      dropFileOn(getInput(), new File([name], `${name}.pdf`, { type: 'application/pdf' }));
      await expect
        .element(page.getByRole('button', { name: `Remove ${name}.pdf` }))
        .toBeInTheDocument();
    }
  }

  async function openBox(surface: typeof activeSurface) {
    activeSurface = surface;
    const sentFrom = deviceBrain();
    const { sentHost, answers } = mainProcess(sentFrom);
    await commands.chatAttachmentStore({ kind: 'open' });
    const check = Promise.withResolvers<void>();
    onTestFinished(() => check.resolve());
    let checking: Promise<void> | undefined;
    const missing = new Set<string>();
    const checkTargetExists = vi.fn(async ({ path }: { readonly path: string }) => {
      await checking;
      return missing.has(path) ? ('missing' as const) : ('exists' as const);
    });
    installDesktop({
      getPathForFile: () => null,
      chatAttachments: { dispatch: (request, host) => answers.dispatch(request, host) },
      project: { checkTargetExists },
      platform: 'darwin',
      config: { cloudProject: null },
      agents: { openPlace: (host) => answers.openPlace(host) },
    });
    vi.stubGlobal('WebSocket', LaunchSocket);
    show(sentFrom);
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const client = getAgentThreadClient();
    onTestFinished(() => client.setUrl(null));
    const created = vi.spyOn(client, 'createThread').mockReturnValue(new Promise(() => {}));
    registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
    seedInstructionDraft();
    renderWithI18n(<BaseToaster />);
    onTestFinished(() => act(() => toast.clearAll()));
    const composer = await renderComposer();
    return {
      sentHost,
      answers,
      missing,
      created,
      async sendAndLeave(leave: () => void) {
        checking = check.promise;
        checkTargetExists.mockClear();
        await userEvent.click(sendButton());
        await expect.poll(() => checkTargetExists.mock.calls.length).toBeGreaterThan(0);
        composer.unmount();
        act(leave);
        await act(async () => check.resolve());
      },
    };
  }

  const toAnotherBrain = () => show(deviceBrain());
  const ONE_FILE = { files: 'its file', attachFiles: () => attach('first') };
  const ONE_REMOVED = {
    files: 'the file that was not taken off before Send',
    attachFiles: async () => {
      await attach('first', 'removed');
      await userEvent.click(page.getByRole('button', { name: 'Remove removed.pdf' }));
    },
  };
  const SENT_AGAIN = {
    files: 'its file, after it was refused once',
    attachFiles: async () => {
      confirmLaunches = false;
      await attach('first');
      await userEvent.click(sendButton());
      await expect.poll(() => launches, { timeout: 5_000 }).toHaveLength(1);
      await act(async () => launches.shift()?.onSettled?.(false));
    },
  };

  test.each([
    { surface: 'ask', leaves: 'for another brain', leave: toAnotherBrain, ...ONE_FILE },
    { surface: 'create', leaves: 'for another brain', leave: toAnotherBrain, ...ONE_FILE },
    { surface: 'ask', leaves: 'for another brain', leave: toAnotherBrain, ...ONE_REMOVED },
    { surface: 'create', leaves: 'for another brain', leave: toAnotherBrain, ...ONE_REMOVED },
    { surface: 'ask', leaves: 'for another brain', leave: toAnotherBrain, ...SENT_AGAIN },
    {
      surface: 'ask',
      leaves: 'and no agents panel is there yet',
      leave: () => unsubscribeLaunches?.(),
      ...ONE_FILE,
    },
  ] as const)(
    '$surface, left $leaves, starts its chat in the brain it was sent from with $files',
    async ({ surface, leave, attachFiles }) => {
      const { sentHost, answers, created, sendAndLeave } = await openBox(surface);
      await attachFiles();

      await sendAndLeave(leave);

      await expect
        .poll(
          () => ({
            startedWhereSent: created.mock.calls.length,
            takenByTheShownPanel: launches.length,
          }),
          { timeout: 5_000 },
        )
        .toEqual({ startedWhereSent: 1, takenByTheShownPanel: 0 });
      const [request] = created.mock.calls[0] ?? [];
      expect(request?.prompt).toContain(INSTRUCTION);
      expect(request?.attachments?.map(({ name }) => name)).toEqual(['first.pdf']);
      const draftId = request?.attachmentDraftId ?? expect.unreachable('the files have a folder');
      expect(await answers.dispatch({ kind: 'retain', draftId }, sentHost)).toMatchObject({
        ok: true,
      });
      const staged = await commands.chatAttachmentStore({ kind: 'draft-contents', draftId });
      expect(staged.files).toEqual([[...new TextEncoder().encode('first')]]);
      expect(shownNotices()).toEqual([]);
    },
  );

  test('a file found missing after the box has closed is named in a notice, and the chat starts with the others', async () => {
    const { missing, created, sendAndLeave } = await openBox('ask');
    await attach('first', 'gone');
    missing.add('gone.pdf');

    await sendAndLeave(toAnotherBrain);

    await expect
      .poll(() => shownNotices().map(({ title }) => title), { timeout: 5_000 })
      .toEqual(["gone.pdf couldn't be reached, so it wasn't attached. Try adding it again."]);
    await expect.poll(() => created.mock.calls.length, { timeout: 5_000 }).toBe(1);
    expect(created.mock.calls[0]?.[0].attachments?.map(({ name }) => name)).toEqual(['first.pdf']);
  });

  test.each([
    { refused: 'the brain cannot be reached any more', refuses: 'openPlace' },
    { refused: 'a file cannot be copied', refuses: 'stage' },
  ] as const)(
    'when $refused after the box has closed, no chat starts and a notice says that the text was kept and asks for the files again',
    async ({ refuses }) => {
      const { answers, created, sendAndLeave } = await openBox('ask');
      await ONE_REMOVED.attachFiles();
      const { dispatch } = answers;
      if (refuses === 'openPlace') answers.openPlace = async () => null;
      else
        answers.dispatch = async (request, host) =>
          request.kind === 'stage'
            ? { ok: false, reason: 'storage-failed' }
            : dispatch(request, host);

      await sendAndLeave(toAnotherBrain);

      await expect
        .poll(() => shownNotices().map(({ title }) => title), { timeout: 5_000 })
        .toEqual([
          'Attachments could not be prepared. Try again. Your text was kept. Attach the files again.',
        ]);
      expect(created).not.toHaveBeenCalled();
      expect(launches).toEqual([]);
    },
  );
});
