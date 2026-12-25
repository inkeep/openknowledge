import {
  parseThreadClientFrame,
  type ThreadClientFrame,
  type ThreadEvent,
  type ThreadInfo,
  type ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import {
  agentHostUnavailable,
  desktopHostsAgents,
  retryAgentHost,
  windowReportTaken,
} from '@/lib/acp/agent-host';
import { agentSessionBannerSubject } from '@/lib/acp/agent-session-banners';
import { commentPassageAttachment } from '@/lib/acp/passage-attachment';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { readThreadDraft, stageThreadDraftContent } from '@/lib/acp/thread-draft-staging';
import {
  forgetStoredThreadDraft,
  loadStoredThreadDraft,
  saveStoredThreadDraft,
  threadDraftPlace,
} from '@/lib/acp/thread-draft-storage';
import {
  dropFirstMessage,
  holdFirstMessage,
  isFirstMessageHeld,
} from '@/lib/acp/unsent-first-message';
import { getBrainScope, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopNotificationShowRequest } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AgentThreadClientBinder } from './AgentThreadClientBinder';
import { ThreadHistoryPanel, ThreadHistorySearchProvider } from './ThreadHistoryPanel';
import {
  echoThread,
  renderThread,
  resetThreadView,
  threadRoot,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

const BRAIN_ID =
  parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

class ThreadServerStandIn {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static readonly opened: ThreadServerStandIn[] = [];

  readyState = ThreadServerStandIn.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  readonly url: string;
  constructor(url: string) {
    this.url = url;
    ThreadServerStandIn.opened.push(this);
    queueMicrotask(() => {
      this.readyState = ThreadServerStandIn.OPEN;
      this.onopen?.();
    });
  }

  readonly sent: ThreadClientFrame[] = [];
  history?: { info: ThreadInfo; events: ThreadEvent[] };

  send(raw: string): void {
    const frame = parseThreadClientFrame(raw);
    if (frame !== null) this.sent.push(frame);
    const history = this.history;
    if (frame?.op !== 'subscribe' || history?.info.threadId !== frame.threadId) return;
    const { threadId, sinceSeq: fromSeq = 0 } = frame;
    queueMicrotask(() => {
      this.deliver({ op: 'subscribed', threadId, info: history.info, fromSeq });
      this.deliver({ op: 'events', threadId, fromSeq, events: history.events.slice(fromSeq) });
    });
  }

  close(): void {
    this.readyState = ThreadServerStandIn.CLOSED;
  }

  deliver(frame: ThreadServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function openedUrls(): string[] {
  return ThreadServerStandIn.opened.map((socket) => socket.url);
}

function showFolderBrain(): void {
  if (BRAIN_ID === undefined) return;
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:4242',
    name: 'opened-folder',
    folder: '/tmp/opened-folder',
  });
}

function installThreadServerStandIn(): void {
  ThreadServerStandIn.opened.length = 0;
  vi.stubGlobal('WebSocket', ThreadServerStandIn);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}

afterEach(() => {
  act(() => {
    getAgentThreadClient().setUrl(null);
  });
  Reflect.deleteProperty(window, 'okDesktop');
  setBrainRuntime(false);
  __resetServerCapabilitiesStoreForTests();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a Cloud folder window whose desktop agent host has no endpoint for it', () => {
  const HOST = {
    threadUrl: `ws://agent-host.test/${BRAIN_ID}/thread`,
    apiBase: 'http://agent-host.test',
    token: 'host-token',
  };
  let hostEndpoint: typeof HOST | null = null;

  function cloudFolderWindow(): void {
    hostEndpoint = null;
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        config: { mcpLauncher: 'cloud' },
        agents: { endpoint: async () => ({ brainId: BRAIN_ID, endpoint: hostEndpoint }) },
      },
    });
    setBrainRuntime(true);
    showFolderBrain();
  }

  test.each([
    { agentThreads: true, server: 'runs agents' },
    { agentThreads: false, server: 'runs no agents' },
  ])(
    'reports the agent host unavailable without opening chat when the folder server $server',
    async ({ agentThreads }) => {
      installThreadServerStandIn();
      cloudFolderWindow();
      setAdvertisedServerCapabilities({ agentThreads });
      expect(agentHostUnavailable()).toBe(false);

      render(<AgentThreadClientBinder />);
      expect(desktopHostsAgents()).toBe(true);
      await waitFor(() => expect(agentHostUnavailable()).toBe(true));

      expect(openedUrls()).toEqual([]);
      expect(getAgentThreadClient().getConnectionStatus()).toBe('idle');
    },
  );

  test('host retirement disconnects immediately and rebinds a held draft to the replacement', async () => {
    installThreadServerStandIn();
    const replacement = Promise.withResolvers<typeof HOST>();
    let retired = () => {};
    const endpoint = vi
      .fn()
      .mockResolvedValueOnce({ brainId: BRAIN_ID, endpoint: HOST })
      .mockImplementation(() =>
        replacement.promise.then((value) => ({ brainId: BRAIN_ID, endpoint: value })),
      );
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: {
        agents: {
          endpoint,
          onStopped: (listener: () => void) => {
            retired = listener;
            return () => {
              retired = () => {};
            };
          },
        },
      },
    });
    setBrainRuntime(true);
    showFolderBrain();
    const binder = render(<AgentThreadClientBinder />);
    onTestFinished(() => binder.unmount());
    await waitFor(() => expect(openedUrls()).toEqual([HOST.threadUrl]));
    const first = ThreadServerStandIn.opened[0];
    const info: ThreadInfo = {
      threadId: 'open-chat',
      agent: { source: 'custom', id: 'held', name: 'Held' },
      title: 'Open',
      status: 'ready',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: 0,
    };
    const events: ThreadEvent[] = [
      { kind: 'user_message', content: 'First saved question', ts: 1 },
    ];
    first.history = { info, events };
    await act(async () => first.deliver({ op: 'threads', threads: [info] }));
    expect(getAgentThreadClient().getThread(info.threadId)?.lastSeq).toBe(0);
    onTestFinished(resetThreadView);
    renderThread(info.threadId);
    const selection = [
      { kind: 'file', name: 'note.md', path: 'note.md', sourceRoot: '/A' },
    ] as const;
    await act(async () => stageThreadDraftContent(info.threadId, { attachments: selection }));
    const draft = () => readThreadDraft(info.threadId)?.attachments;
    expect(draft()).toEqual(selection);
    holdFirstMessage('draft', { content: 'Keep this' });
    onTestFinished(() => dropFirstMessage('draft'));
    await act(async () => retired());
    expect(first.readyState).toBe(ThreadServerStandIn.CLOSED);
    expect(draft()).toEqual(selection);
    expect(getAgentThreadClient().getConnectionStatus()).toBe('connecting');
    expect(getAgentThreadClient().getThreadScope()).toBeNull();
    const current = { ...HOST, token: 'new', threadUrl: 'ws://replacement.test/thread' };
    await act(async () => {
      first.onclose?.({ code: 1006 });
      replacement.resolve(current);
    });
    await waitFor(() => expect(openedUrls()).toEqual([HOST.threadUrl, current.threadUrl]));
    expect(draft()).toEqual(selection);
    const next = ThreadServerStandIn.opened[1];
    const saved: ThreadInfo = { ...info, archived: true, status: 'exited', lastSeq: 1 };
    next.history = {
      info: saved,
      events: [...events, { kind: 'status', status: 'exited', ts: 2 }],
    };
    await act(async () => next.deliver({ op: 'threads', threads: [saved] }));
    expect(getAgentThreadClient().getThread(info.threadId)?.events).toEqual(next.history.events);
    await expect.element(page.getByText('First saved question', { exact: true })).toBeVisible();
    expect(draft()).toEqual(selection);
    expect(
      getAgentThreadClient()
        .getOpenTabs()
        .map((tab) => tab.threadId),
    ).toEqual([info.threadId]);
    expect(isFirstMessageHeld('draft')).toBe(true);
    expect(agentHostUnavailable()).toBe(false);
  });

  test('a replacement missing a starting chat restores its first message and composer without sending either', async () => {
    installThreadServerStandIn();
    cloudFolderWindow();
    hostEndpoint = HOST;
    const binder = render(<AgentThreadClientBinder />);
    onTestFinished(() => binder.unmount());
    onTestFinished(resetThreadView);
    const client = getAgentThreadClient();
    await waitFor(() => expect(client.getConnectionStatus()).toBe('open'));
    const first = ThreadServerStandIn.opened[0];
    const info = echoThread({ status: 'spawning', lastSeq: 0 });
    const message = { content: 'Please review' };
    act(() => {
      first.deliver({ op: 'threads', threads: [info] });
      first.deliver({ op: 'subscribed', threadId: info.threadId, info, fromSeq: 0 });
      first.deliver({
        op: 'event',
        threadId: info.threadId,
        seq: 0,
        event: { kind: 'user_message', ...message, beforeReady: true, ts: 1 },
      });
      holdFirstMessage(info.threadId, message);
    });
    renderThread(info.threadId);
    const selection = [
      { kind: 'file', name: 'draft.md', path: 'draft.md', sourceRoot: '/A' },
    ] as const;
    await act(async () =>
      stageThreadDraftContent(info.threadId, {
        doc: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Later' }] }],
        },
        attachments: selection,
      }),
    );
    expect(readThreadDraft(info.threadId)).toMatchObject({ text: 'Later', attachments: selection });
    act(() => client.retireEndpoint());
    hostEndpoint = null;
    await act(async () => retryAgentHost());
    expect(agentHostUnavailable()).toBe(true);
    expect(client.getConnectionStatus()).toBe('closed');
    hostEndpoint = { ...HOST, threadUrl: 'ws://replacement.test/thread' };
    await act(async () => retryAgentHost());
    const replacement = ThreadServerStandIn.opened[1];
    await act(async () => replacement.deliver({ op: 'threads', threads: [] }));
    expect(isFirstMessageHeld(info.threadId)).toBe(true);
    const creates = () => replacement.sent.filter((frame) => frame.op === 'create');
    await expect.poll(creates).toHaveLength(1);
    const create = creates()[0];
    expect(create.agent).toEqual({ source: info.agent.source, id: info.agent.id });
    expect(create.prompt).toBeUndefined();
    expect(create.attachments).toBeUndefined();
    const fresh = echoThread({ agent: info.agent });
    await act(async () => {
      replacement.deliver({ op: 'threads', threads: [] });
      replacement.deliver({ op: 'created', reqId: create.reqId, info: fresh });
      replacement.deliver({ op: 'subscribed', threadId: fresh.threadId, info: fresh, fromSeq: 0 });
    });
    expect(client.getOpenTabs()).toEqual([{ ...fresh, recoveredFrom: info.threadId }]);
    expect(isFirstMessageHeld(info.threadId)).toBe(false);
    renderThread(fresh.threadId);
    await expect
      .element(page.getByTestId('agent-thread-unsent-first-message'))
      .toMatchTextContent('Please review');
    await expect.element(page.getByRole('button', { name: 'Send it' })).toBeEnabled();
    expect(readThreadDraft(fresh.threadId)).toMatchObject({
      text: 'Later',
      attachments: selection,
    });
    expect(creates()).toHaveLength(1);
    expect(replacement.sent.some((frame) => frame.op === 'prompt')).toBe(false);
  });

  test.for(['before', 'after'])(
    'a discarded blank chat restages its composer files in a new draft (upload finishes %s creation)',
    async (order) => {
      installThreadServerStandIn();
      cloudFolderWindow();
      hostEndpoint = HOST;
      const oldDraft = crypto.randomUUID();
      const newDraft = crypto.randomUUID();
      const path = (draft: string, name: string) => `/drafts/${draft}/${'a'.repeat(64)}/${name}`;
      const dropped = Promise.withResolvers<void>();
      onTestFinished(() => dropped.resolve());
      const desktop = window.okDesktop ?? expect.unreachable();
      Object.assign(desktop, {
        chatAttachments: {
          dispatch: async (request: ChatAttachmentRequest): Promise<ChatAttachmentResult> => {
            switch (request.kind) {
              case 'create': {
                const draftId = request.draftId ?? newDraft;
                return {
                  ok: true,
                  kind: 'create',
                  draftId,
                  directory: `/drafts/${draftId}`,
                };
              }
              case 'stage':
                await dropped.promise;
                return {
                  ok: true,
                  kind: 'stage',
                  path: path(request.draftId, request.name),
                  sizeBytes: 4,
                  reused: false,
                };
              case 'stage-path': {
                const name = request.path.split('/').at(-1) ?? expect.unreachable();
                expect(request.path).toBe(path(oldDraft, name));
                expect(request.draftId).toBe(newDraft);
                return {
                  ok: true,
                  kind: 'stage',
                  path: path(newDraft, name),
                  sizeBytes: 4,
                  reused: false,
                };
              }
              case 'associate':
                return { ok: true, kind: 'associate', directory: `/drafts/${request.draftId}` };
              case 'retain':
                return { ok: true, kind: 'retain' };
              default:
                return { ok: false, reason: 'not-allowed' };
            }
          },
        },
      });
      const binder = render(<AgentThreadClientBinder />);
      onTestFinished(() => binder.unmount());
      onTestFinished(resetThreadView);
      const client = getAgentThreadClient();
      await waitFor(() => expect(client.getConnectionStatus()).toBe('open'));
      const info = echoThread({
        attachmentDraftId: oldDraft,
        contextWindow: 1_000_000,
        modes: {
          currentModeId: 'plan',
          availableModes: [
            { id: 'plan', name: 'Plan' },
            { id: 'edit', name: 'Edit' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'small',
            options: [
              { value: 'small', name: 'Small' },
              { value: 'large', name: 'Large' },
            ],
          },
        ],
      });
      act(() => ThreadServerStandIn.opened[0].deliver({ op: 'threads', threads: [info] }));
      renderThread(info.threadId);
      const part = (name: string, draft = oldDraft) =>
        ({
          kind: 'path',
          path: path(draft, name),
          name,
          attachmentKind: 'file',
          sizeBytes: 4,
        }) as const;
      act(() =>
        holdFirstMessage(info.threadId, {
          content: 'Review this',
          attachments: [part('first.pdf')],
        }),
      );
      await act(async () =>
        stageThreadDraftContent(info.threadId, {
          attachments: [part('file.pdf'), part('removed.pdf')],
        }),
      );
      act(() => client.retireEndpoint());
      hostEndpoint = { ...HOST, threadUrl: 'ws://replacement.test/thread' };
      await act(async () => retryAgentHost());
      const replacement = ThreadServerStandIn.opened[1];
      await act(async () =>
        replacement.deliver({
          op: 'threads',
          threads: [],
          attachmentCapabilities: {
            pathOnly: true,
            sendAcknowledgements: true,
            maxFrameBytes: 1024 * 1024,
          },
        }),
      );
      const request = () => replacement.sent.find((frame) => frame.op === 'create');
      await expect.poll(request).toMatchObject({ attachmentDraftId: newDraft });
      const create = request() ?? expect.unreachable();
      expect(create.newChatSettings).toEqual({
        configOptions: { model: 'small' },
        mode: 'plan',
        contextWindow: 'largest',
      });
      await page.getByRole('button', { name: 'Remove removed.pdf' }).click();
      const passage = commentPassageAttachment('notes.md', 'read this');
      act(() => stageThreadDraftContent(info.threadId, { attachments: [passage] }));
      const files = new DataTransfer();
      files.items.add(new File(['%PDF'], 'late.pdf', { type: 'application/pdf' }));
      act(() => {
        threadRoot().dispatchEvent(
          new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: files }),
        );
      });
      await expect.poll(() => readThreadDraft(info.threadId)?.uploadsPending).toBe(true);
      if (order === 'before') {
        await act(async () => dropped.resolve());
        await expect
          .element(page.getByRole('button', { name: 'Remove late.pdf' }))
          .toBeInTheDocument();
      }
      const fresh = echoThread({ attachmentDraftId: newDraft });
      await act(async () => {
        replacement.deliver({ op: 'created', reqId: create.reqId, info: fresh });
        replacement.deliver({
          op: 'subscribed',
          threadId: fresh.threadId,
          info: fresh,
          fromSeq: 0,
        });
      });
      if (order === 'after') {
        expect(client.getOpenTabs().map((tab) => tab.threadId)).toEqual([info.threadId]);
        await act(async () => dropped.resolve());
      }
      await expect.poll(client.getOpenTabs).toEqual([{ ...fresh, recoveredFrom: info.threadId }]);
      expect(replacement.sent.filter((frame) => frame.op === 'create')).toHaveLength(1);
      expect(create.prompt).toBeUndefined();
      expect(create.attachments).toBeUndefined();
      renderThread(fresh.threadId);
      expect(readThreadDraft(fresh.threadId)?.attachments).toMatchObject([
        part('file.pdf', newDraft),
        passage,
        { name: 'late.pdf', path: path(newDraft, 'late.pdf') },
      ]);
      expect(replacement.sent.some((frame) => frame.op === 'prompt')).toBe(false);
      const composer = readThreadDraft(fresh.threadId);
      await page.getByRole('button', { name: 'Send it' }).click();
      const prompt = () => replacement.sent.find((frame) => frame.op === 'prompt');
      await expect.poll(prompt).toMatchObject({
        threadId: fresh.threadId,
        content: 'Review this',
        attachments: [part('first.pdf', newDraft)],
      });
      const reqId = prompt()?.reqId ?? expect.unreachable();
      await act(async () => replacement.deliver({ op: 'message_accepted', reqId }));
      expect(isFirstMessageHeld(fresh.threadId)).toBe(false);
      expect(readThreadDraft(fresh.threadId)).toEqual(composer);
    },
  );

  test('closing a detached tab also closes its pending replacement without opening it', async () => {
    installThreadServerStandIn();
    cloudFolderWindow();
    hostEndpoint = HOST;
    const binder = render(<AgentThreadClientBinder />);
    onTestFinished(() => binder.unmount());
    onTestFinished(resetThreadView);
    const client = getAgentThreadClient();
    await waitFor(() => expect(client.getConnectionStatus()).toBe('open'));
    const info = echoThread({});
    act(() => ThreadServerStandIn.opened[0].deliver({ op: 'threads', threads: [info] }));
    renderThread(info.threadId);
    act(() => holdFirstMessage(info.threadId, { content: 'Unsent' }));
    act(() => client.retireEndpoint());
    hostEndpoint = { ...HOST, threadUrl: 'ws://replacement.test/thread' };
    await act(async () => retryAgentHost());
    const replacement = ThreadServerStandIn.opened[1];
    await act(async () => replacement.deliver({ op: 'threads', threads: [] }));
    const request = () => replacement.sent.find((frame) => frame.op === 'create');
    await expect.poll(request).toBeDefined();
    const create = request() ?? expect.unreachable();
    act(() => {
      dropFirstMessage(info.threadId);
      client.closeThread(info.threadId);
    });
    const fresh = echoThread({});
    const opened: string[] = [];
    onTestFinished(
      client.subscribe(() => {
        opened.push(...client.getOpenTabs().map((tab) => tab.threadId));
      }),
    );
    await act(async () => replacement.deliver({ op: 'created', reqId: create.reqId, info: fresh }));
    expect(replacement.sent).toContainEqual({ op: 'close', threadId: fresh.threadId });
    await act(async () =>
      replacement.deliver({ op: 'subscribed', info: fresh, threadId: fresh.threadId, fromSeq: 0 }),
    );
    expect(client.getThread(fresh.threadId)).toBeNull();
    expect(opened).not.toContain(fresh.threadId);
  });

  test('confirming a deletion during replacement keeps the stored draft until the new host lists the chat', async () => {
    installThreadServerStandIn();
    cloudFolderWindow();
    hostEndpoint = HOST;
    const binder = render(<AgentThreadClientBinder />);
    onTestFinished(() => binder.unmount());
    const client = getAgentThreadClient();
    await waitFor(() => expect(client.getConnectionStatus()).toBe('open'));
    const saved = echoThread({ archived: true, status: 'exited' });
    const { threadId } = saved;
    act(() => ThreadServerStandIn.opened[0].deliver({ op: 'threads', threads: [saved] }));
    const doc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Unsent notes' }] }],
    };
    const place = threadDraftPlace(threadId, getShownBrain()) ?? expect.unreachable();
    saveStoredThreadDraft(place, doc);
    try {
      expect(loadStoredThreadDraft(threadDraftPlace(threadId, getShownBrain()))?.doc).toEqual(doc);
      renderWithI18n(
        <ThreadHistorySearchProvider scope="retained">
          <ThreadHistoryPanel
            sections={[{ brain: null, name: null, chats: client.getThreads() }]}
            listStatus="loaded"
            openThreadIds={new Set()}
            activeThreadId={null}
            onSelectChat={() => {}}
            mode="docked"
            panelId="retained-history"
            onDismiss={() => {}}
          />
        </ThreadHistorySearchProvider>,
      );
      await page.getByTestId(`agent-thread-history-open-${threadId}`).hover();
      await page.getByTestId(`agent-thread-history-delete-${threadId}`).click();
      await expect.element(page.getByRole('alertdialog')).toBeVisible();
      act(() => client.retireEndpoint());
      hostEndpoint = { ...HOST, threadUrl: 'ws://replacement.test/thread' };
      await act(async () => retryAgentHost());
      const next = ThreadServerStandIn.opened[1];
      expect(next.sent).toContainEqual({ op: 'list' });
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      const dialog = page.getByRole('alertdialog');
      expect(dialog.element()).toBeVisible();
      expect(dialog.getByRole('alert').element()).toHaveTextContent(
        "Couldn't delete the chat. Try again.",
      );
      expect(loadStoredThreadDraft(threadDraftPlace(threadId, getShownBrain()))?.doc).toEqual(doc);
      expect(client.getThreads()).toEqual([saved]);
      expect(next.sent).not.toContainEqual({ op: 'delete', threadId });
      await act(async () => next.deliver({ op: 'threads', threads: [saved] }));
      await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      expect(next.sent).toContainEqual({ op: 'delete', threadId });
      await act(async () => next.deliver({ op: 'threads', threads: [saved] }));
      expect(loadStoredThreadDraft(threadDraftPlace(threadId, getShownBrain()))?.doc).toEqual(doc);
    } finally {
      forgetStoredThreadDraft(place);
    }
  });

  type Dispatch = (request: ChatAttachmentRequest) => Promise<ChatAttachmentResult> | null;

  const draftPath = (draft: string, name: string) => `/drafts/${draft}/${'a'.repeat(64)}/${name}`;

  function stagedPart(draft: string, name: string) {
    return {
      kind: 'path',
      path: draftPath(draft, name),
      name,
      attachmentKind: 'file',
      sizeBytes: 4,
    } as const;
  }

  async function recoverWithAttachments(
    info: ThreadInfo,
    { drafts, dispatch }: { readonly drafts: readonly string[]; readonly dispatch: Dispatch },
  ) {
    installThreadServerStandIn();
    cloudFolderWindow();
    hostEndpoint = HOST;
    const requests: ChatAttachmentRequest[] = [];
    const minted = drafts.values();
    const desktop = window.okDesktop ?? expect.unreachable();
    Object.assign(desktop, {
      chatAttachments: {
        dispatch: async (request: ChatAttachmentRequest): Promise<ChatAttachmentResult> => {
          requests.push(request);
          const answer = dispatch(request);
          if (answer !== null) return answer;
          switch (request.kind) {
            case 'create': {
              const draftId = request.draftId ?? minted.next().value ?? crypto.randomUUID();
              return { ok: true, kind: 'create', draftId, directory: `/drafts/${draftId}` };
            }
            case 'stage':
              return {
                ok: true,
                kind: 'stage',
                path: draftPath(request.draftId, request.name),
                sizeBytes: 4,
                reused: false,
              };
            case 'stage-path': {
              const name = request.path.split('/').at(-1) ?? expect.unreachable();
              return {
                ok: true,
                kind: 'stage',
                path: draftPath(request.draftId, name),
                sizeBytes: 4,
                reused: false,
              };
            }
            case 'associate':
              return { ok: true, kind: 'associate', directory: `/drafts/${request.draftId}` };
            case 'retain':
              return { ok: true, kind: 'retain' };
            default:
              return { ok: false, reason: 'not-allowed' };
          }
        },
      },
    });
    const binder = render(<AgentThreadClientBinder />);
    onTestFinished(() => binder.unmount());
    onTestFinished(resetThreadView);
    const client = getAgentThreadClient();
    await waitFor(() => expect(client.getConnectionStatus()).toBe('open'));
    act(() => ThreadServerStandIn.opened[0].deliver({ op: 'threads', threads: [info] }));
    renderThread(info.threadId);
    const drop = (name: string) => {
      const files = new DataTransfer();
      files.items.add(new File(['%PDF'], name, { type: 'application/pdf' }));
      act(() => {
        threadRoot().dispatchEvent(
          new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: files }),
        );
      });
    };
    const retire = async () => {
      act(() => client.retireEndpoint());
      hostEndpoint = { ...HOST, threadUrl: 'ws://replacement.test/thread' };
      await act(async () => retryAgentHost());
      const replacement = ThreadServerStandIn.opened[1];
      await act(async () =>
        replacement.deliver({
          op: 'threads',
          threads: [],
          attachmentCapabilities: {
            pathOnly: true,
            sendAcknowledgements: true,
            maxFrameBytes: 1024 * 1024,
          },
        }),
      );
      const request = () => replacement.sent.find((frame) => frame.op === 'create');
      await expect.poll(request).toBeDefined();
      return { replacement, create: request() ?? expect.unreachable() };
    };
    return { client, requests, drop, retire };
  }

  const textDoc = (text: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });

  test.for([
    { variant: 'beside a file that copies', text: '', surviving: ['file.pdf'] },
    { variant: 'as the only file of a text draft', text: 'Read this', surviving: [] },
  ])(
    'a file the desktop app refuses while a chat reopens keeps its explanation in the reopened chat, $variant',
    async ({ text, surviving }) => {
      const oldDraft = crypto.randomUUID();
      const newDraft = crypto.randomUUID();
      const staging = Promise.withResolvers<void>();
      onTestFinished(() => staging.resolve());
      const info = echoThread({ attachmentDraftId: oldDraft });
      const { client, drop, retire, requests } = await recoverWithAttachments(info, {
        drafts: [newDraft],
        dispatch: (request) =>
          request.kind === 'stage'
            ? staging.promise.then(() => ({ ok: false, reason: 'storage-failed' }))
            : null,
      });
      await act(async () =>
        stageThreadDraftContent(info.threadId, {
          ...(text === '' ? {} : { doc: textDoc(text) }),
          attachments: surviving.map((name) => stagedPart(oldDraft, name)),
        }),
      );
      const { replacement, create } = await retire();
      drop('late.pdf');
      await expect.poll(() => requests.some((request) => request.kind === 'stage')).toBe(true);
      const fresh = echoThread({ attachmentDraftId: newDraft });
      await act(async () =>
        replacement.deliver({ op: 'created', reqId: create.reqId, info: fresh }),
      );
      expect(client.getOpenTabs().map((tab) => tab.threadId)).toEqual([info.threadId]);
      await act(async () => staging.resolve());
      await expect.poll(client.getOpenTabs).toEqual([{ ...fresh, recoveredFrom: info.threadId }]);
      renderThread(fresh.threadId);
      const refused = page.getByTestId('agent-thread-refused-attachment');
      await expect
        .element(refused)
        .toMatchTextContent("Couldn't save a copy of late.pdf to attach it.");
      expect(readThreadDraft(fresh.threadId)?.attachments).toMatchObject(
        surviving.map((name) => stagedPart(newDraft, name)),
      );
      expect(readThreadDraft(fresh.threadId)?.text).toBe(text);
      expect(replacement.sent.some((frame) => frame.op === 'prompt')).toBe(false);
    },
  );

  test('a late copy that fails for a file removed while it was copied does not stop the chat reopening', async () => {
    const oldDraft = crypto.randomUUID();
    const newDraft = crypto.randomUUID();
    const waitingDraft = crypto.randomUUID();
    const copying = Promise.withResolvers<void>();
    onTestFinished(() => copying.resolve());
    const info = echoThread({ attachmentDraftId: oldDraft });
    const { client, drop, retire, requests } = await recoverWithAttachments(info, {
      drafts: [newDraft, waitingDraft],
      dispatch: (request) =>
        request.kind === 'stage-path' && request.path.endsWith('/late.pdf')
          ? copying.promise.then(() => ({ ok: false, reason: 'unreadable' }))
          : null,
    });
    await act(async () =>
      stageThreadDraftContent(info.threadId, { attachments: [stagedPart(oldDraft, 'file.pdf')] }),
    );
    const { replacement, create } = await retire();
    const fresh = echoThread({ attachmentDraftId: newDraft });
    drop('late.pdf');
    await expect.element(page.getByRole('button', { name: 'Remove late.pdf' })).toBeVisible();
    await act(async () => replacement.deliver({ op: 'created', reqId: create.reqId, info: fresh }));
    await expect
      .poll(() =>
        requests.some(
          (request) =>
            request.kind === 'stage-path' &&
            request.draftId === newDraft &&
            request.path === draftPath(waitingDraft, 'late.pdf'),
        ),
      )
      .toBe(true);
    await page.getByRole('button', { name: 'Remove late.pdf' }).click();
    await act(async () => copying.resolve());
    await expect.poll(client.getOpenTabs).toEqual([{ ...fresh, recoveredFrom: info.threadId }]);
    renderThread(fresh.threadId);
    expect(readThreadDraft(fresh.threadId)?.attachments).toEqual([
      stagedPart(newDraft, 'file.pdf'),
    ]);
    expect(page.getByRole('alert').filter({ hasText: 'late.pdf' }).elements()).toEqual([]);
  });

  test('a file waiting in a chat that has no attachment folder is copied into the reopened chat', async () => {
    const waitingDraft = crypto.randomUUID();
    const newDraft = crypto.randomUUID();
    const info = echoThread({});
    const { client, drop, retire } = await recoverWithAttachments(info, {
      drafts: [waitingDraft, newDraft],
      dispatch: () => null,
    });
    drop('late.pdf');
    await expect.element(page.getByRole('button', { name: 'Remove late.pdf' })).toBeVisible();
    expect(readThreadDraft(info.threadId)?.attachments).toMatchObject([
      { name: 'late.pdf', path: draftPath(waitingDraft, 'late.pdf') },
    ]);
    const { replacement, create } = await retire();
    expect(create.attachmentDraftId).toBe(newDraft);
    const fresh = echoThread({ attachmentDraftId: newDraft });
    await act(async () => replacement.deliver({ op: 'created', reqId: create.reqId, info: fresh }));
    await expect.poll(client.getOpenTabs).toEqual([{ ...fresh, recoveredFrom: info.threadId }]);
    renderThread(fresh.threadId);
    expect(readThreadDraft(fresh.threadId)?.attachments).toMatchObject([
      { name: 'late.pdf', path: draftPath(newDraft, 'late.pdf') },
    ]);
  });

  test('a replacement the host archives while a late file is copied keeps the draft in the chat it came from', async () => {
    const oldDraft = crypto.randomUUID();
    const newDraft = crypto.randomUUID();
    const waitingDraft = crypto.randomUUID();
    const staging = Promise.withResolvers<void>();
    onTestFinished(() => staging.resolve());
    const info = echoThread({ attachmentDraftId: oldDraft });
    const { client, drop, retire } = await recoverWithAttachments(info, {
      drafts: [newDraft, waitingDraft],
      dispatch: (request) =>
        request.kind === 'stage'
          ? staging.promise.then(() => ({
              ok: true,
              kind: 'stage',
              path: draftPath(request.draftId, request.name),
              sizeBytes: 4,
              reused: false,
            }))
          : null,
    });
    await act(async () =>
      stageThreadDraftContent(info.threadId, { attachments: [stagedPart(oldDraft, 'file.pdf')] }),
    );
    const { replacement, create } = await retire();
    drop('late.pdf');
    await expect.poll(() => readThreadDraft(info.threadId)?.uploadsPending).toBe(true);
    const fresh = echoThread({ attachmentDraftId: newDraft });
    await act(async () => replacement.deliver({ op: 'created', reqId: create.reqId, info: fresh }));
    const failedStart: ThreadInfo = { ...fresh, archived: true, status: 'exited' };
    await act(async () => replacement.deliver({ op: 'threads', threads: [failedStart] }));
    await act(async () => staging.resolve());
    await expect
      .element(page.getByRole('alert').filter({ hasText: 'reopen' }))
      .toHaveTextContent("Couldn't reopen the chat. Your draft was kept. Try again.");
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toEqual([info.threadId]);
    expect(client.getThread(info.threadId)?.detachedDraft).toBe(true);
    expect(readThreadDraft(info.threadId)?.attachments).toMatchObject([
      stagedPart(oldDraft, 'file.pdf'),
      { name: 'late.pdf', path: draftPath(waitingDraft, 'late.pdf') },
    ]);
    await expect.element(page.getByRole('button', { name: 'Try again' })).toBeEnabled();
  });

  test('a deletion refused while the agent service is down says how to reconnect, and each refusal is announced again', async () => {
    installThreadServerStandIn();
    cloudFolderWindow();
    hostEndpoint = HOST;
    const binder = render(<AgentThreadClientBinder />);
    onTestFinished(() => binder.unmount());
    const client = getAgentThreadClient();
    await waitFor(() => expect(client.getConnectionStatus()).toBe('open'));
    const saved = echoThread({ archived: true, status: 'exited' });
    act(() => ThreadServerStandIn.opened[0].deliver({ op: 'threads', threads: [saved] }));
    act(() => client.retireEndpoint());
    hostEndpoint = null;
    await act(async () => retryAgentHost());
    expect(agentHostUnavailable()).toBe(true);
    renderWithI18n(
      <>
        <BaseToaster />
        <ThreadHistorySearchProvider scope="unavailable-history">
          <ThreadHistoryPanel
            sections={[{ brain: null, name: null, chats: client.getThreads() }]}
            listStatus="loaded"
            openThreadIds={new Set()}
            activeThreadId={null}
            onSelectChat={() => {}}
            mode="docked"
            panelId="unavailable-history"
            onDismiss={() => {}}
          />
        </ThreadHistorySearchProvider>
      </>,
    );
    await page.getByTestId(`agent-thread-history-open-${saved.threadId}`).hover();
    await page.getByTestId(`agent-thread-history-delete-${saved.threadId}`).click();
    const dialog = page.getByRole('alertdialog');
    const refusal =
      "Couldn't delete the chat because the agent service didn't start. Choose Cancel, then Retry in Chat history, and delete it again.";
    const companions = () =>
      shownNoticeCards().filter((card) => card.textContent?.includes(refusal) === true);
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect.element(dialog.getByRole('alert')).toHaveTextContent(refusal);
    await expect.poll(companions).toHaveLength(1);
    const first = dialog.getByRole('alert').element();
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect.element(dialog.getByRole('alert')).toHaveTextContent(refusal);
    expect(dialog.getByRole('alert').element()).not.toBe(first);
    expect(companions()).toHaveLength(1);
    expect(client.getThreads()).toEqual([saved]);
  });

  test('a retry connects in-app chat to the agent host once it has an endpoint', async () => {
    installThreadServerStandIn();
    cloudFolderWindow();

    render(<AgentThreadClientBinder />);
    await waitFor(() => expect(agentHostUnavailable()).toBe(true));
    hostEndpoint = HOST;
    act(() => retryAgentHost());

    await waitFor(() => expect(openedUrls()).toEqual([HOST.threadUrl]));
    expect(agentHostUnavailable()).toBe(false);
  });
});

describe('a Cloud window that switches brains before main takes its window report', () => {
  const SECOND_BRAIN_ID =
    parseDeviceBrainId('9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77') ??
    expect.unreachable('the brain id parses');
  if (SECOND_BRAIN_ID === undefined) throw new Error('the second fixture brain id was refused');
  const hostOf = (brainId: string) => ({
    threadUrl: `ws://agent-host.test/${brainId}/thread`,
    apiBase: 'http://agent-host.test',
    token: brainId,
  });

  test('binds in-app chat to the new brain only once main shows it', async () => {
    installThreadServerStandIn();
    let shownByMain: string = BRAIN_ID;
    const endpoint = vi.fn(async () => ({ brainId: shownByMain, endpoint: hostOf(shownByMain) }));
    const agentHostSockets = () =>
      openedUrls().filter((url) => url.startsWith('ws://agent-host.test/'));
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        config: { mcpLauncher: 'cloud' },
        agents: { endpoint },
      },
    });
    setBrainRuntime(true);
    showFolderBrain();

    render(<AgentThreadClientBinder />);
    await waitFor(() => expect(agentHostSockets()).toEqual([hostOf(BRAIN_ID).threadUrl]));

    act(() => {
      switchBrainScope(getBrainScope());
      enterListedBrain({
        brain: { host: 'device', brainId: SECOND_BRAIN_ID },
        server: 'http://127.0.0.1:4343',
        name: 'second-folder',
        folder: '/tmp/second-folder',
      });
    });
    await waitFor(() => expect(endpoint).toHaveBeenCalledTimes(2));

    expect(openedUrls()).toEqual([hostOf(BRAIN_ID).threadUrl]);

    shownByMain = SECOND_BRAIN_ID;
    act(() => windowReportTaken());

    await waitFor(() =>
      expect(agentHostSockets()).toEqual([
        hostOf(BRAIN_ID).threadUrl,
        hostOf(SECOND_BRAIN_ID).threadUrl,
      ]),
    );
  });
  test('a message waiting to go out in the brain the window leaves is not sent while main looks up the next brain', async () => {
    installThreadServerStandIn();
    const answer = hostOf(BRAIN_ID);
    const nextLookup = Promise.withResolvers<{ brainId: string; endpoint: typeof answer }>();
    const endpoint = vi
      .fn()
      .mockResolvedValueOnce({ brainId: BRAIN_ID, endpoint: answer })
      .mockReturnValueOnce(nextLookup.promise);
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { config: { mcpLauncher: 'cloud' }, agents: { endpoint } },
    });
    setBrainRuntime(true);
    showFolderBrain();
    const view = render(<AgentThreadClientBinder />);
    onTestFinished(() => view.unmount());
    await waitFor(() => expect(openedUrls()).toEqual([answer.threadUrl]));
    const client = getAgentThreadClient();
    onTestFinished(() => client.setUrl(null));
    const socket = ThreadServerStandIn.opened[0] ?? expect.unreachable('a socket opened');
    const chat: ThreadInfo = {
      threadId: 'left-chat',
      agent: { source: 'custom', id: 'held', name: 'Held' },
      title: 'Left chat',
      status: 'ready',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: -1,
    };
    act(() => socket.deliver({ op: 'threads', threads: [chat] }));
    const prompts = () =>
      socket.sent.flatMap((frame) => (frame.op === 'prompt' ? [frame.content] : []));
    void client.promptAndConfirm(chat.threadId, 'first question');
    const queued = client.promptAndConfirm(chat.threadId, 'follow-up written before leaving');
    await waitFor(() => expect(prompts()).toEqual(['first question']));

    act(() => {
      switchBrainScope(getBrainScope());
      enterListedBrain({
        brain: { host: 'device', brainId: SECOND_BRAIN_ID },
        server: 'http://127.0.0.1:4343',
        name: 'second-folder',
        folder: '/tmp/second-folder',
      });
    });
    await waitFor(() => expect(endpoint).toHaveBeenCalledTimes(2));
    act(() => socket.deliver({ op: 'threads', threads: [chat] }));

    await expect(queued).resolves.toEqual({ kind: 'not-sent' });
    expect(prompts()).toEqual(['first question']);
  });

  async function switchWithRunningChat() {
    installThreadServerStandIn();
    let reported = BRAIN_ID;
    let withdraw = () => {};
    const onStopped = (listener: () => void) => {
      withdraw = listener;
      return () => {
        withdraw = () => {};
      };
    };
    const endpoint = vi.fn(async () => ({ brainId: reported, endpoint: hostOf(reported) }));
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { config: { mcpLauncher: 'cloud' }, agents: { endpoint, onStopped } },
    });
    setBrainRuntime(true);
    showFolderBrain();
    const page = render(<AgentThreadClientBinder />);
    onTestFinished(() => page.unmount());
    const pClient = getAgentThreadClient();
    onTestFinished(() => pClient.setUrl(null));
    await waitFor(() => expect(openedUrls()).toEqual([hostOf(BRAIN_ID).threadUrl]));
    const socket = ThreadServerStandIn.opened[0];
    const info: ThreadInfo = {
      threadId: 'ongoing',
      agent: { source: 'custom', id: 'held', name: 'Held' },
      title: 'Ongoing',
      status: 'running',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: -1,
    };
    act(() => socket.deliver({ op: 'threads', threads: [info] }));
    reported = SECOND_BRAIN_ID;
    act(() => {
      switchBrainScope(getBrainScope());
      enterListedBrain({
        brain: { host: 'device', brainId: SECOND_BRAIN_ID },
        server: 'http://127.0.0.1:4343',
        folder: '/tmp/second-folder',
        name: 'second-folder',
      });
    });
    await waitFor(() =>
      expect(getAgentThreadClient().getThreadScope()).toBe(hostOf(SECOND_BRAIN_ID).threadUrl),
    );
    return { pClient, endpoint, socket, page, info, stopped: () => withdraw() };
  }

  test('host withdrawal reaches a background chat between brain visits and cancels retries', async () => {
    const { pClient, socket, page, stopped } = await switchWithRunningChat();
    const visible = getAgentThreadClient();
    onTestFinished(() => visible.setUrl(null));
    const second = ThreadServerStandIn.opened[1];
    expect(socket.readyState).toBe(ThreadServerStandIn.OPEN);
    expect(visible.getThread('ongoing')).toBeNull();
    page.unmount();
    switchBrainScope({ brainPath: null });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    second.close();
    second.onclose?.({ code: 1006 });
    expect(vi.getTimerCount()).toBe(1);
    stopped();
    expect(socket.readyState).toBe(ThreadServerStandIn.CLOSED);
    expect(pClient.getThreadScope()).toBeNull();
    expect(visible.getThreadScope()).toBeNull();
    socket.onclose?.({ code: 1006 });
    await vi.runAllTimersAsync();
    expect(openedUrls()).toEqual([hostOf(BRAIN_ID).threadUrl, hostOf(SECOND_BRAIN_ID).threadUrl]);
  });

  test('a dropped background connection retries its saved address without asking main', async () => {
    const { pClient, socket, endpoint, info } = await switchWithRunningChat();
    const asks = endpoint.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      socket.close();
      act(() => socket.onclose?.({ code: 1006 }));
      expect(pClient.getConnectionStatus()).toBe('closed');
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersToNextTimerAsync();
      const recovered = ThreadServerStandIn.opened.at(-1) ?? expect.unreachable();
      expect(openedUrls()).toEqual([
        hostOf(BRAIN_ID).threadUrl,
        hostOf(SECOND_BRAIN_ID).threadUrl,
        hostOf(BRAIN_ID).threadUrl,
      ]);
      expect(endpoint).toHaveBeenCalledTimes(asks);
      act(() =>
        recovered.deliver({
          op: 'threads',
          threads: [{ ...info, status: 'ready', lastActivityAt: 2 }],
        }),
      );
      expect(recovered.readyState).toBe(ThreadServerStandIn.CLOSED);
    } finally {
      pClient.setUrl(null);
      vi.useRealTimers();
    }
  });

  test('a returning folder switches its kept client to a different address confirmed by main', async () => {
    installThreadServerStandIn();
    const earlier = { ...hostOf(BRAIN_ID), threadUrl: `ws://agent-host.test/${BRAIN_ID}/earlier` };
    let answer = { brainId: BRAIN_ID as string, endpoint: earlier };
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { config: { mcpLauncher: 'cloud' }, agents: { endpoint: async () => answer } },
    });
    setBrainRuntime(true);
    showFolderBrain();
    const page = render(<AgentThreadClientBinder />);
    onTestFinished(() => page.unmount());
    await waitFor(() => expect(openedUrls()).toEqual([earlier.threadUrl]));
    const client = getAgentThreadClient();
    const first = ThreadServerStandIn.opened[0];
    const running: ThreadInfo = {
      threadId: 'folder-chat',
      agent: { source: 'custom', id: 'held', name: 'Held' },
      title: 'Folder chat',
      status: 'running',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: -1,
    };
    act(() => first.deliver({ op: 'threads', threads: [running] }));
    answer = { brainId: SECOND_BRAIN_ID, endpoint: hostOf(SECOND_BRAIN_ID) };
    act(() => {
      switchBrainScope(getBrainScope());
      enterListedBrain({
        brain: { host: 'device', brainId: SECOND_BRAIN_ID },
        server: 'http://127.0.0.1:4343',
        folder: '/tmp/second-folder',
        name: 'second-folder',
      });
    });
    await waitFor(() =>
      expect(getAgentThreadClient().getThreadScope()).toBe(hostOf(SECOND_BRAIN_ID).threadUrl),
    );
    expect(first.readyState).toBe(ThreadServerStandIn.OPEN);
    await act(async () => {
      switchBrainScope(getBrainScope());
      showFolderBrain();
    });
    expect(getAgentThreadClient()).toBe(client);
    expect(client.getThread('folder-chat')?.info.status).toBe('running');
    expect(openedUrls()).toEqual([earlier.threadUrl, hostOf(SECOND_BRAIN_ID).threadUrl]);

    answer = { brainId: BRAIN_ID, endpoint: hostOf(BRAIN_ID) };
    await act(async () => windowReportTaken());
    expect(client.getThreadScope()).toBe(hostOf(BRAIN_ID).threadUrl);
    expect(first.readyState).toBe(ThreadServerStandIn.CLOSED);
    expect(client.getOpenTabs()).toEqual([]);
    expect(openedUrls()).toEqual([
      earlier.threadUrl,
      hostOf(SECOND_BRAIN_ID).threadUrl,
      hostOf(BRAIN_ID).threadUrl,
    ]);
  });
});

describe('agent banners in a desktop window', () => {
  function threadInfo(threadId: string): ThreadInfo {
    return {
      threadId,
      agent: { source: 'custom', id: 'quick-agent', name: 'Quick agent' },
      title: threadId,
      status: 'ready',
      createdAt: 0,
      lastActivityAt: 0,
      lastSeq: -1,
      archived: false,
    };
  }

  function runTurn(socket: ThreadServerStandIn, threadId: string): void {
    const events: ThreadEvent[] = [
      { kind: 'turn_started', ts: 1 },
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 2 },
    ];
    act(() => {
      socket.deliver({ op: 'subscribed', threadId, fromSeq: 0, info: threadInfo(threadId) });
      for (const [seq, event] of events.entries())
        socket.deliver({ op: 'event', threadId, seq, event });
    });
  }

  test("a desktop window raises its agents' banners through the bridge only while it is not focused", async () => {
    installThreadServerStandIn();
    const shown: OkDesktopNotificationShowRequest[] = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        config: {},
        notifications: {
          show: async (request: OkDesktopNotificationShowRequest) => {
            shown.push(request);
          },
          withdraw: async () => {},
        },
      },
    });
    setBrainRuntime(true);
    showFolderBrain();
    let focused = false;
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);

    render(<AgentThreadClientBinder />);
    const client = getAgentThreadClient();
    await waitFor(() => expect(client.getConnectionStatus()).toBe('open'));
    const socket = ThreadServerStandIn.opened.at(-1);
    if (socket === undefined) throw new Error('the window opened no agent channel');
    onTestFinished(() => socket.close());

    runTurn(socket, 'away');
    focused = true;
    runTurn(socket, 'watched');

    expect(shown).toEqual([
      {
        subject: agentSessionBannerSubject('away'),
        content: { kind: 'agent-session', state: 'finished', session: 'away' },
      },
    ]);
  });
});
