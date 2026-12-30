import type {
  AttachmentPart,
  ThreadEvent,
  ThreadInfo,
  ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { OK_THREAD_SURFACE_PREAMBLE } from '@inkeep/openknowledge-core/handoff';
import { setupI18n } from '@lingui/core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ChatLaunchRequest, ChatLaunchResult } from '@/lib/acp/chat-launch';
import { announceHeldChatsReleased, answerWhichChatsAreHeld } from '@/lib/acp/held-chats';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  claimFirstMessageSend,
  dropFirstMessage,
  type FirstMessage,
  firstMessageView,
  firstMessageWording,
  heldFirstMessage,
  heldFirstMessageFate,
  holdFirstMessage,
  isFirstMessageHeld,
  moveUnsentFirstMessage,
  sendHeldFirstMessageInNewChat,
  settleFirstMessageSend,
  worthHolding,
} from './unsent-first-message';

const i18n = setupI18n({ locale: 'en', messages: { en: {} } });

afterEach(() => {
  vi.unstubAllGlobals();
  answerWhichChatsAreHeld(() => false);
  switchBrainScope({ brainPath: null });
});

function status(next: ThreadStatus): ThreadEvent {
  return { kind: 'status', status: next, ts: 1 };
}

function sent(content: string): ThreadEvent {
  return { kind: 'user_message', content, ts: 2 };
}

const message: FirstMessage = { content: 'Summarize the notes', shownAs: 'Summarize' };

describe('heldFirstMessageFate', () => {
  test.each([
    { kind: 'file', path: 'note.md', name: 'note.md' },
    { kind: 'path', path: 'note.md', name: 'note.md', attachmentKind: 'file', sizeBytes: 0 },
    { kind: 'image', path: 'photo.png', name: 'photo.png', data: 'AAAA', mimeType: 'image/png' },
  ] as const)('a $kind echo must come from the same folder as the draft', (part) => {
    const events = [status('auth_required'), status('ready')];
    const attempt = {
      message: { content: 'Review', attachments: [{ ...part, sourceRoot: '/A' }] },
      attemptFrom: events.length,
    };
    const echo = (sourceRoot: string) =>
      heldFirstMessageFate(
        [
          ...events,
          {
            kind: 'user_message',
            ts: 3,
            content: 'Review',
            attachments: [{ ...part, sourceRoot }],
          },
        ],
        attempt,
      );
    expect(echo('/B')).toBe('unsent');
    expect(echo('/A')).toBe('sent');
    if (part.kind === 'path')
      expect(heldFirstMessageFate([...events, sent('Review\n\nnote.md')], attempt)).toBe('unsent');
  });

  test('after this window sent it again, its echo marks it sent, path list and all', () => {
    const receipt = {
      kind: 'path',
      path: '/drafts/a1/receipt.pdf',
      name: 'receipt.pdf',
      attachmentKind: 'file',
      sizeBytes: 10,
    } as const;
    const withReceipt: FirstMessage = { ...message, attachments: [receipt] };
    const events = [status('auth_required'), status('ready')];
    const attempt = { message: withReceipt, attemptFrom: events.length };

    expect(heldFirstMessageFate(events, attempt)).toBe('unsent');
    expect(
      heldFirstMessageFate(
        [...events, sent(`${message.content}\n\n/drafts/a1/receipt.pdf`)],
        attempt,
      ),
    ).toBe('sent');
    expect(heldFirstMessageFate([...events, sent('Something else')], attempt)).toBe('unsent');
  });

  test.each([
    [
      'wording that names the file, without the file',
      {
        content: 'Review a.md',
        attachments: [{ kind: 'project-file', path: 'a.md', name: 'a.md' }],
      },
      { content: 'Review a.md' },
    ],
    [
      'another pasted image with the same name',
      {
        content: 'Look',
        attachments: [
          { kind: 'image', name: 'image.png', data: 'AAAA', mimeType: 'image/png', sizeBytes: 3 },
        ],
      },
      {
        content: 'Look',
        attachments: [
          { kind: 'image', name: 'image.png', data: 'BBBB', mimeType: 'image/png', sizeBytes: 3 },
        ],
      },
    ],
    [
      'a longer message that starts with the same words',
      { content: 'Review' },
      { content: 'Review tomorrow' },
    ],
  ] as const)('after this window sent it again, %s is not its echo', (_case, held, later) => {
    const events = [status('auth_required'), status('ready')];
    expect(
      heldFirstMessageFate([...events, { kind: 'user_message', ts: 3, ...later }], {
        message: held,
        attemptFrom: events.length,
      }),
    ).toBe('unsent');
  });

  test('after this window sent it again, the same pasted image is its echo', () => {
    const image = {
      kind: 'image',
      name: 'image.png',
      data: 'AAAA',
      mimeType: 'image/png',
      sizeBytes: 3,
    } as const;
    const events = [status('auth_required'), status('ready')];
    expect(
      heldFirstMessageFate(
        [...events, { kind: 'user_message', ts: 3, content: 'Look', attachments: [image] }],
        { message: { content: 'Look', attachments: [image] }, attemptFrom: events.length },
      ),
    ).toBe('sent');
  });

  test('after this window sent it again, the same wording with other files is not its echo', () => {
    const chosen = { kind: 'project-file', path: 'a.md', name: 'a.md' } as const;
    const staged = {
      kind: 'path',
      path: '/drafts/d1/receipt.pdf',
      name: 'receipt.pdf',
      attachmentKind: 'file',
      sizeBytes: 10,
    } as const;
    const withFiles: FirstMessage = { content: 'Review this', attachments: [chosen, staged] };
    const events = [status('auth_required'), status('ready')];
    const attempt = { message: withFiles, attemptFrom: events.length };
    const echo = (event: Omit<Extract<ThreadEvent, { kind: 'user_message' }>, 'kind' | 'ts'>) =>
      heldFirstMessageFate([...events, { kind: 'user_message', ts: 3, ...event }], attempt);

    expect(
      echo({
        content: 'Review this',
        attachments: [{ kind: 'project-file', path: 'b.md', name: 'b.md' }, staged],
      }),
    ).toBe('unsent');
    expect(echo({ content: 'Review this', attachments: [chosen] })).toBe('unsent');
    expect(echo({ content: 'Review this', attachments: [chosen, staged] })).toBe('sent');
    expect(
      echo({
        content: 'Review this\n\n/drafts/d1/receipt.pdf',
        attachments: [{ kind: 'file', path: 'a.md', name: 'a.md' }],
      }),
    ).toBe('sent');
  });
});

describe('what a held first message keeps and shows', () => {
  const generated = `${OK_THREAD_SURFACE_PREAMBLE} Read \`notes.md\`, then stop.`;
  const file = { kind: 'project-file', path: 'notes.md', name: 'notes.md' } as const;

  test('a typed or worded message is held and shown as the person wrote it', () => {
    expect(worthHolding({ content: 'Summarize the notes' })).toBe(true);
    expect(firstMessageWording({ content: ' Summarize the notes ' })).toBe('Summarize the notes');
    expect(
      firstMessageWording({
        content: `${OK_THREAD_SURFACE_PREAMBLE} Summarize.`,
        shownAs: 'Summarize',
      }),
    ).toBe('Summarize');
  });

  test('a prompt the app wrote is held only for the files the person chose, and never shown', () => {
    expect(worthHolding({ content: generated })).toBe(false);
    expect(worthHolding({ content: generated, attachments: [file] })).toBe(true);
    expect(firstMessageWording({ content: generated, attachments: [file] })).toBe('');
  });
});

describe('a held first message', () => {
  test('a manual launch still owns its message when a second recovery answers first', () => {
    holdFirstMessage('original', message);
    moveUnsentFirstMessage('original', 'recovered', []);
    expect(claimFirstMessageSend('recovered', 1)).toEqual(message);
    moveUnsentFirstMessage('recovered', 'replacement', []);
    expect(claimFirstMessageSend('replacement', 0)).toBeNull();
    settleFirstMessageSend('recovered', { kind: 'sent' });
    expect(heldFirstMessage('replacement')).toBeNull();
  });

  test('recovery retains an unanswered launch and its roster checkpoint', () => {
    holdFirstMessage('original', message);
    expect(claimFirstMessageSend('original', 1)).toEqual(message);
    moveUnsentFirstMessage('original', 'replacement', []);
    settleFirstMessageSend('original', { kind: 'unconfirmed', roster: 3, via: 'new-chat' });
    moveUnsentFirstMessage('replacement', 'next', []);
    const held = heldFirstMessage('next');
    expect(held).toMatchObject({
      message,
      sendingFrom: null,
      uncertain: 'new-chat',
      unconfirmedAtRoster: 3,
    });
    const offer = (rosterCount: number, transcriptCaughtUp: boolean) =>
      firstMessageView(
        held,
        {
          events: [status('ready')],
          archived: false,
          exited: false,
          transcriptCaughtUp,
          historyIncomplete: false,
          canPrompt: true,
          composerBusy: false,
          rosterCount: () => rosterCount,
          agentName: 'Echo',
        },
        i18n,
      ).unsent?.offer;
    expect(offer(3, true)).toBe('wait');
    expect(offer(4, false)).toBe('wait');
    expect(offer(4, true)).toBe('send');
  });

  test('goes to one send at a time, and comes back with what went wrong when that send is refused', () => {
    holdFirstMessage('chat-1', message);

    expect(claimFirstMessageSend('chat-1', 0)).toEqual(message);
    expect(claimFirstMessageSend('chat-1', 0)).toBeNull();

    settleFirstMessageSend('chat-1', { kind: 'refused', problem: { kind: 'busy' } });
    expect(heldFirstMessage('chat-1')).toMatchObject({
      sendingFrom: null,
      problem: { kind: 'busy' },
      uncertain: null,
      attemptFrom: null,
    });
    expect(claimFirstMessageSend('chat-1', 0)).toEqual(message);
  });

  test('sent again after an unanswered send, a refusal keeps the warning and the earlier send arriving later still counts', () => {
    const transcript = [status('auth_required'), status('ready')];
    holdFirstMessage('chat-1', message);
    claimFirstMessageSend('chat-1', transcript.length);
    settleFirstMessageSend('chat-1', { kind: 'unconfirmed', roster: 3, via: 'send' });
    expect(heldFirstMessage('chat-1')).toMatchObject({ unconfirmedAtRoster: 3 });

    const later = [...transcript, status('ready')];
    claimFirstMessageSend('chat-1', later.length);
    settleFirstMessageSend('chat-1', { kind: 'refused', problem: { kind: 'busy' } });

    const entry = heldFirstMessage('chat-1');
    expect(entry).toMatchObject({
      uncertain: 'send',
      problem: { kind: 'busy' },
      unconfirmedAtRoster: null,
    });
    expect(
      heldFirstMessageFate([...later, sent(message.content)], {
        message,
        attemptFrom: entry?.attemptFrom ?? null,
      }),
    ).toBe('sent');
  });

  test('is gone once a send is taken or the person discards it', () => {
    holdFirstMessage('chat-1', message);
    expect(claimFirstMessageSend('chat-1', 0)).toEqual(message);
    settleFirstMessageSend('chat-1', { kind: 'sent' });
    expect(isFirstMessageHeld('chat-1')).toBe(false);

    holdFirstMessage('chat-2', message);
    dropFirstMessage('chat-2');
    expect(isFirstMessageHeld('chat-2')).toBe(false);
  });

  test('does not outlive the brain it was written in', () => {
    holdFirstMessage('chat-1', message);

    switchBrainScope({ brainPath: '/brains/other' });

    expect(isFirstMessageHeld('chat-1')).toBe(false);
  });

  test('outlives a brain switch while the window holds its chat, and goes when the window lets that chat go', () => {
    const heldChats = new Set(['chat-held']);
    answerWhichChatsAreHeld((threadId) => heldChats.has(threadId));
    holdFirstMessage('chat-held', message);
    holdFirstMessage('chat-other', message);

    switchBrainScope({ brainPath: '/brains/other' });

    expect(isFirstMessageHeld('chat-held')).toBe(true);
    expect(isFirstMessageHeld('chat-other')).toBe(false);

    holdFirstMessage('chat-shown', message);
    heldChats.clear();
    announceHeldChatsReleased((threadId) => threadId === 'chat-held');

    expect(isFirstMessageHeld('chat-held')).toBe(false);
    expect(isFirstMessageHeld('chat-shown')).toBe(true);
  });

  test('sent in a new chat from a tab the window holds, it reaches its own brain even when the brain on screen changes while it is prepared', async () => {
    vi.stubGlobal('window', {});
    answerWhichChatsAreHeld((threadId) => threadId === 'chat-held');
    switchBrainScope({ brainPath: '/brains/shown' });
    holdFirstMessage('chat-held', message);
    const launched: ChatLaunchRequest[] = [];
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    const launch = async (request: ChatLaunchRequest): Promise<ChatLaunchResult> => {
      launched.push(request);
      answer();
      return { kind: 'started', chat: null };
    };
    const client = {
      promptAndConfirm: async () => ({ kind: 'sent' as const }),
      getRosterCount: () => 1,
      refreshThreads: async () => [],
      attachmentChannel: () => undefined,
    };
    const chat = {
      threadId: 'chat-held',
      agent: { source: 'registered', id: 'agent-1', name: 'Agent' },
      attachmentDraftId: undefined,
    } as unknown as Pick<ThreadInfo, 'threadId' | 'agent' | 'attachmentDraftId'>;

    sendHeldFirstMessageInNewChat(chat, client as never, launch, 0, {
      take: () => true,
      release: () => {},
    });
    switchBrainScope({ brainPath: '/brains/another' });
    await answered;

    expect(launched.map((request) => request.prompt)).toEqual([message.content]);
    expect(launched[0]?.stillWanted?.()).toBe(true);
  });

  test('a question whose files cannot be copied for a new chat is let go when another window has settled it', async () => {
    vi.stubGlobal('window', {});
    const path = `/uploads/${crypto.randomUUID()}/${'a'.repeat(64)}/plan.pdf`;
    const file = { kind: 'path', path, name: 'plan.pdf', attachmentKind: 'file', sizeBytes: 1 };
    holdFirstMessage('chat-1', { ...message, attachments: [file as AttachmentPart] });
    const client = {
      promptAndConfirm: async () => ({ kind: 'sent' as const }),
      getRosterCount: () => 1,
      refreshThreads: async () => [],
      attachmentChannel: () => ({
        dispatch: async ({ kind }: ChatAttachmentRequest): Promise<ChatAttachmentResult> =>
          kind === 'create'
            ? { ok: true, kind, draftId: 'new-draft', directory: '/drafts/new-draft' }
            : { ok: false, reason: 'unreadable' },
      }),
    };
    const chat = {
      threadId: 'chat-1',
      agent: { source: 'registered', id: 'agent-1', name: 'Agent' },
      attachmentDraftId: undefined,
    } as unknown as Pick<ThreadInfo, 'threadId' | 'agent' | 'attachmentDraftId'>;

    sendHeldFirstMessageInNewChat(chat, client as never, () => expect.unreachable(), 0, {
      take: () => expect.unreachable(),
      release: () => dropFirstMessage('chat-1'),
    });

    await vi.waitFor(() => expect(isFirstMessageHeld('chat-1')).toBe(false));
  });
});
