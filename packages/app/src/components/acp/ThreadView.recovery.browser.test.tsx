import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  AFTER_EMPTY_FRAME,
  arrivalOf,
  recordLiveRegions,
} from '@/test-utils/live-region-frames.test-helper';
import { REQUESTS_TOGETHER_MS } from './chat-speech';
import { recordChatSpeech } from './chat-speech.test-helper';
import {
  connectThreads,
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  receive,
  renderThread,
  resetThreadView,
  sendAwaitingReceipt,
  showThread,
  threadRoot,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(resetThreadView);

const planEvent: ThreadEvent = {
  kind: 'session_update',
  ts: 1,
  update: {
    sessionUpdate: 'plan',
    entries: [
      { content: 'read the files', status: 'pending', priority: 'medium' },
      { content: 'write the fix', status: 'pending', priority: 'medium' },
    ],
  },
} as ThreadEvent;

test('a plan answer the agent turns down brings the approval back, so the plan can still be answered', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info, [planEvent]);

  await userEvent.click(await screen.findByTestId('agent-thread-plan-approval-approve'));
  const reqId = await nextFrame('prompt', 1);
  expect(screen.queryByTestId('agent-thread-plan-approval')).toBeNull();

  await receive({ op: 'error', code: 'not-ready', message: 'Echo is busy', reqId });

  expect((await screen.findByRole('alert')).textContent).toBe('Echo is busy');
  expect(screen.getByTestId('agent-thread-plan-approval')).toBeTruthy();
  expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('plan-answer-unsent');
  expect(document.activeElement).toBe(screen.getByTestId('agent-thread-plan-approval-approve'));
});

test('a message turned down for a named reason reads as written copy, and the thread names the reason', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info, [planEvent]);

  await userEvent.click(await screen.findByTestId('agent-thread-plan-approval-approve'));
  const reqId = await nextFrame('prompt', 1);
  await receive({
    op: 'error',
    code: 'not-ready',
    reason: 'retrying',
    message: 'the thread is starting over — wait for the retry',
    reqId,
  });

  expect((await screen.findByRole('alert')).textContent).toBe(
    "Echo is starting over. Try again once it's ready.",
  );
  expect(threadRoot().getAttribute('data-composer-send-state')).toBe('refused:not-ready:retrying');
});

test('a plan answer turned down late leaves focus where the person moved it', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info, [planEvent]);

  await userEvent.click(await screen.findByTestId('agent-thread-plan-approval-reject'));
  const reqId = await nextFrame('prompt', 1);
  const composer = screen.getByRole('textbox', { name: 'Message Echo' });
  await userEvent.click(composer);

  await receive({ op: 'error', code: 'not-ready', message: 'Echo is busy', reqId });

  expect(screen.getByTestId('agent-thread-plan-approval')).toBeTruthy();
  expect(document.activeElement).toBe(composer);
  await userEvent.keyboard(' ');
  expect(framesOf('prompt')).toHaveLength(1);
});

test('a plan answer whose whole turn arrives in one frame brings the approval back', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info, [planEvent]);

  await userEvent.click(await screen.findByTestId('agent-thread-plan-approval-approve'));
  const reqId = await nextFrame('prompt', 1);
  await receive({ op: 'message_accepted', reqId });
  expect(screen.queryByTestId('agent-thread-plan-approval')).toBeNull();

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [
      { kind: 'turn_started', ts: 2 },
      { kind: 'turn_ended', ts: 3 },
    ],
  });

  expect(await screen.findByTestId('agent-thread-plan-approval')).toBeTruthy();
  expect(threadRoot().getAttribute('data-thread-turn-request-state')).toBe('idle');
});

const SIGN_IN_HEADLINE = 'Sign in to Echo to continue.';

function words(text: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: {
      sessionUpdate: 'agent_message_chunk',
      messageId: `message-${ts}`,
      content: { type: 'text', text },
    },
    ts,
  } as ThreadEvent;
}

function signInStop(ts = 2): ThreadEvent {
  return {
    kind: 'status',
    status: 'auth_required',
    detail: 'sign in required: Authentication required',
    failure: {
      reason: 'auth-required',
      agentMessage: 'Authentication required',
      authMethods: [{ id: 'login', name: 'Log in' }],
    },
    ts,
  } satisfies ThreadEvent;
}

function recordRequests() {
  const spoken = recordChatSpeech();
  const read = recordLiveRegions();
  const requests = () =>
    read().filter(
      ({ kind, element, state }) =>
        kind === 'write' && element.getAttribute('aria-live') === 'assertive' && state.text !== '',
    );
  return { read, requests, spoken, heard: () => requests().map(({ state }) => state.text) };
}

function settleFrames(): Promise<void> {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, REQUESTS_TOGETHER_MS));
    for (let frame = 0; frame < 3; frame += 1)
      await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

test('a start that stops for sign-in announces the sign-in card once its methods arrive, and only once', async () => {
  const info = echoThread({ status: 'spawning' });
  const { heard } = recordRequests();
  mountThread(info);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await waitFor(() =>
    expect(screen.getByTestId('chat-announcements').textContent).toContain('Starting Echo…'),
  );
  await receive({ op: 'info', info: { ...info, status: 'auth_required', lastSeq: 0 } });
  await settleFrames();
  expect(heard()).toEqual([]);
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events: [signInStop()] });
  await waitFor(() => expect(heard()).toEqual([SIGN_IN_HEADLINE]));
});

test('a chat already waiting for sign-in when its view opens announces into an empty region', async () => {
  const { heard, requests, read } = recordRequests();
  const info = echoThread({ status: 'auth_required', lastSeq: 0 });
  mountThread(info, [signInStop()]);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await waitFor(() => expect(heard()).toEqual([SIGN_IN_HEADLINE]));
  expect(arrivalOf(read(), requests()[0].element, SIGN_IN_HEADLINE)).toBe(AFTER_EMPTY_FRAME);
});

test.each(['hidden', 'inert'])(
  'a %s chat names the waiting chat once, even across a redraw and a rename',
  async (mode) => {
    const info = echoThread({ status: 'auth_required', lastSeq: 0 });
    const { heard } = recordRequests();
    mountThread(info, [signInStop()], mode !== 'hidden');
    if (mode === 'inert') threadRoot().setAttribute('inert', '');
    await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
    await waitFor(() => expect(heard()).toEqual(['Chat: Echo waits for you']));
    threadRoot().removeAttribute('inert');
    showThread(info.threadId, true);
    await settleFrames();
    await receive({ op: 'info', info: { ...info, title: 'Renamed', lastSeq: 1 } });
    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: 1,
      events: [{ kind: 'title_changed', title: 'Renamed', ts: 3 }],
    });
    await settleFrames();
    cleanup();
    renderThread(info.threadId);
    await settleFrames();
    expect(heard()).toEqual(['Chat: Echo waits for you']);
  },
);

test('a retry that stops for sign-in again is announced again, and a reopen after it stays quiet', async () => {
  const info = echoThread({ status: 'auth_required', lastSeq: 0 });
  const { heard } = recordRequests();
  mountThread(info, [signInStop()]);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await waitFor(() => expect(heard()).toEqual([SIGN_IN_HEADLINE]));
  showThread(info.threadId, false);
  await settleFrames();
  showThread(info.threadId, true);
  await settleFrames();
  await receive({ op: 'info', info: { ...info, status: 'spawning', lastSeq: 1 } });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [{ kind: 'status', status: 'spawning', ts: 3 }],
  });
  await waitFor(() =>
    expect(screen.getByTestId('chat-announcements').textContent).toContain('Starting Echo…'),
  );
  await receive({ op: 'info', info: { ...info, status: 'auth_required', lastSeq: 2 } });
  expect(heard()).toEqual([SIGN_IN_HEADLINE]);
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 2, events: [signInStop(4)] });
  await waitFor(() => expect(heard()).toEqual([SIGN_IN_HEADLINE, SIGN_IN_HEADLINE]));
  cleanup();
  renderThread(info.threadId);
  await settleFrames();
  expect(heard()).toEqual([SIGN_IN_HEADLINE, SIGN_IN_HEADLINE]);
});

test('a chat whose replay passes an old sign-in stop stays quiet while replay catches up', async () => {
  const info = echoThread({ status: 'ready', lastSeq: 1 });
  mountThread(info);
  const { heard } = recordRequests();

  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events: [signInStop()] });
  expect((await screen.findByTestId('agent-thread-auth-method')).textContent).toContain('Log in');
  await settleFrames();
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [{ kind: 'status', status: 'ready', ts: 3 } satisfies ThreadEvent],
  });
  await waitFor(() => expect(screen.queryByTestId('agent-thread-auth-method')).toBeNull());
  await settleFrames();
  expect(heard()).toEqual([]);
});

test('a saved chat stays quiet when its old sign-in stop replays after it opens', async () => {
  const info = echoThread({ status: 'exited', archived: true, lastSeq: 0 });
  mountThread(info);
  const { heard } = recordRequests();

  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events: [signInStop()] });
  await settleFrames();
  expect(heard()).toEqual([]);
});

test('a retry refused for a named reason shows that reason as written copy behind the disclosure', async () => {
  const info = echoThread({ status: 'auth_required' });
  mountThread(info);

  await userEvent.click(await screen.findByTestId('agent-thread-auth-action'));
  const reqId = await nextFrame('retry', 1);
  await receive({
    op: 'error',
    code: 'not-ready',
    reason: 'signing-in',
    message: 'a sign-in is in progress',
    reqId,
    threadId: info.threadId,
  });

  const failed = await screen.findByTestId('agent-thread-retry-failed');
  await userEvent.click(within(failed).getByRole('button', { name: 'Show details' }));
  expect(screen.getByTestId('agent-thread-retry-failed-details').textContent).toBe(
    'A sign-in is still in progress. Try again once it finishes.',
  );
});

test('a retry still in flight stays busy when an earlier retry answers late', async () => {
  const { spoken } = recordRequests();
  const info = echoThread({ status: 'auth_required' });
  mountThread(info);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  const retry = async () => {
    const offer = await screen.findByTestId('agent-thread-auth-action');
    expect(offer.getAttribute('data-auth-offer-kind')).toBe('retry');
    return offer;
  };

  await userEvent.click(await retry());
  const first = await nextFrame('retry', 1);
  await waitFor(() => expect(spoken()).toContain('Retrying'));
  await receive({ op: 'info', info: { ...info, status: 'spawning' } });
  await receive({ op: 'info', info: { ...info, status: 'auth_required' } });
  await waitFor(async () => expect((await retry()).hasAttribute('disabled')).toBe(false));

  await userEvent.click(await retry());
  const second = await nextFrame('retry', 2);
  await receive({ op: 'error', code: 'spawn-failed', message: 'first spawn failed', reqId: first });

  expect((await retry()).hasAttribute('disabled')).toBe(true);
  expect((await retry()).getAttribute('aria-busy')).toBe('true');
  await waitFor(() => expect(spoken().filter((text) => text === 'Retrying')).toHaveLength(2));
  expect(threadRoot().getAttribute('data-thread-recovery-state')).toBe('retrying');

  await receive({ op: 'retried', reqId: second, info: { ...info, status: 'auth_required' } });
  await waitFor(async () => expect((await retry()).hasAttribute('disabled')).toBe(false));
  expect(framesOf('retry')).toHaveLength(2);
});

test('a preview sign-in retry never resends the completed request ahead of held input', async () => {
  const info = echoThread({
    acpPreview: 'v2',
    status: 'auth_required',
    lastSeq: 3,
    queue: [{ id: 'held', content: 'wait', ts: 3, held: true }],
  });
  mountThread(info, [
    { kind: 'user_message', content: 'completed request', ts: 1 },
    { kind: 'turn_started', ts: 1 },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 2 },
    { kind: 'status', status: 'auth_required', failure: { reason: 'auth-required' }, ts: 3 },
  ]);
  await userEvent.click(await screen.findByTestId('agent-thread-retry'));
  const reqId = await nextFrame('retry', 1);
  const ready = { ...info, status: 'ready' as const };
  await receive({ op: 'info', info: ready });
  await receive({ op: 'retried', reqId, info: ready });
  expect(framesOf('prompt')).toEqual([]);
});

test('only the latest retry can resend the message stranded at sign-in', async () => {
  const info = echoThread({ status: 'auth_required', lastSeq: 1 });
  mountThread(info, [
    { kind: 'user_message', content: 'Continue', ts: 1 },
    { kind: 'status', status: 'auth_required', failure: { reason: 'auth-required' }, ts: 2 },
  ]);
  await userEvent.click(await screen.findByTestId('agent-thread-retry'));
  const first = await nextFrame('retry', 1);
  await receive({ op: 'info', info: { ...info, status: 'spawning' } });
  await receive({ op: 'info', info });
  await userEvent.click(await screen.findByTestId('agent-thread-retry'));
  const second = await nextFrame('retry', 2);
  const ready = { ...info, status: 'ready' };
  await receive({ op: 'retried', reqId: second, info: ready });
  const resend = await nextFrame('prompt', 1);
  await receive({ op: 'message_accepted', reqId: resend });
  await receive({ op: 'retried', reqId: first, info: ready });
  expect(framesOf('prompt')).toMatchObject([{ content: 'Continue', resendOfSeq: 0 }]);
});

const STOPPED_REQUEST: ThreadEvent[] = [
  { kind: 'user_message', content: 'Check the totals', ts: 1 },
  { kind: 'turn_started', ts: 2 },
  { kind: 'status', status: 'exited', ts: 3 },
  { kind: 'turn_ended', stopReason: 'cancelled', ts: 4 },
  { kind: 'status', status: 'error', failure: { reason: 'prompt' }, ts: 5 },
];

const NO_SESSION = {
  op: 'error',
  code: 'not-ready',
  reason: 'no-session',
  message: 'thread has no live agent session',
} as const;

async function askAgainAfterStop() {
  const info = echoThread({ status: 'error', lastSeq: STOPPED_REQUEST.length - 1 });
  mountThread(info, STOPPED_REQUEST);
  await userEvent.click(await screen.findByRole('button', { name: 'Edit and resend' }));
  const composer = screen.getByRole('textbox', { name: 'Message Echo' });
  await waitFor(() => expect(document.activeElement).toBe(composer));
  await userEvent.keyboard(' for July');
  const refused = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  await receive({ ...NO_SESSION, reqId: refused });
  return { info, composer, restart: await nextFrame('retry', 1) };
}

test('Enter after an agent stops starts it again and sends the submitted words, keeping newer edits', async () => {
  const { info, composer, restart } = await askAgainAfterStop();
  await receive({ op: 'info', info: { ...info, status: 'spawning' } });
  await userEvent.keyboard('{Enter}');
  expect(screen.queryByRole('button', { name: 'Keep as draft' })).toBeNull();
  await userEvent.keyboard('Next question');
  await receive({ op: 'retried', reqId: restart, info: { ...info, status: 'ready' } });
  const sent = await nextFrame('prompt', 2);
  expect(framesOf('prompt')[1]?.content).toBe('Check the totals for July');
  await receive({ op: 'message_accepted', reqId: sent });
  await waitFor(() => expect(composer.textContent).toBe('Next question'));
});

test('a message goes out to an agent that comes back with a question of its own', async () => {
  const { info, composer, restart } = await askAgainAfterStop();
  await receive({
    op: 'retried',
    reqId: restart,
    info: { ...info, status: 'awaiting_permission' },
  });
  const sent = await nextFrame('prompt', 2);
  expect(framesOf('prompt')[1]?.content).toBe('Check the totals for July');
  await receive({ op: 'message_accepted', reqId: sent });
  await waitFor(() => expect(composer.textContent).toBe(''));
});

test.for([
  { ends: 'before the agent begins to start', begins: false, reason: "Couldn't restart Echo." },
  { ends: 'while the agent starts', begins: true, reason: 'no room' },
])(
  'when the restart for a message fails $ends, the message stays in the input and the reason stands there',
  async ({ begins, reason }) => {
    const { info, composer, restart } = await askAgainAfterStop();
    if (begins) await receive({ op: 'info', info: { ...info, status: 'spawning' } });
    await receive({ op: 'error', code: 'capacity', message: 'no room', reqId: restart });

    expect(await screen.findByText(reason)).toBeVisible();
    expect(composer.textContent).toBe('Check the totals for July');
    expect(framesOf('prompt')).toHaveLength(1);
  },
);

test('approval stays with the agent that made the plan and a fresh start is visible', async () => {
  const info = echoThread({ status: 'error', lastSeq: 5 });
  mountThread(info, [
    { kind: 'user_message', content: 'Plan the update', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    planEvent,
    { kind: 'status', status: 'exited', ts: 3 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: 4 },
    { kind: 'status', status: 'error', failure: { reason: 'prompt' }, ts: 5 },
  ]);

  const approve = () => screen.queryByRole('button', { name: 'Approve & proceed' });
  await waitFor(() => expect(approve()).toBeVisible());
  const reqId = await sendAwaitingReceipt('prompt', async () => approve()?.click());
  await receive({ ...NO_SESSION, reqId });
  expect(framesOf('retry')).toHaveLength(0);
  expect(approve()).toBeVisible();

  await typeDraft(info.threadId, 'Leave the totals');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  await receive({ ...NO_SESSION, reqId: await nextFrame('prompt', 2) });
  const restart = await nextFrame('retry', 1);
  await waitFor(() => expect(approve()).toBeNull());

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 6,
    events: [{ kind: 'agent_started_over', ts: 6 }],
  });
  expect(screen.getByRole('log').textContent).toContain(
    "The agent started over and doesn't have the earlier messages",
  );
  expect(screen.getByText('write the fix')).toBeVisible();
  await receive({ op: 'retried', reqId: restart, info: { ...info, status: 'ready', lastSeq: 6 } });
  await nextFrame('prompt', 3);
  expect(approve()).toBeNull();

  await receive({ op: 'events', threadId: info.threadId, fromSeq: 7, events: [planEvent] });
  await waitFor(() => expect(approve()).toBeVisible());
});

test('a message sent to a saved chat that cannot resume stays in the chat, which says so and takes no other message while a new chat starts', async () => {
  const info = echoThread({ status: 'exited', archived: true, resumable: true, lastSeq: 2 });
  mountThread(info, [
    { kind: 'user_message', content: 'plan the migration', ts: 1 },
    { kind: 'turn_started', ts: 1 },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 1 },
  ]);

  await typeDraft(info.threadId, 'finish the migration');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const resume = await nextFrame('resume', 1);
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 3,
    events: [
      { kind: 'user_message', content: 'finish the migration', ts: 2 },
      { kind: 'status', status: 'exited', detail: 'resume failed', ts: 3 },
    ] satisfies ThreadEvent[],
  });
  await receive({
    op: 'error',
    code: 'capacity',
    message: 'maximum of 8 concurrent agent threads',
    reqId: resume,
    threadId: info.threadId,
  });
  const banner = await screen.findByTestId('agent-thread-resume-failed');
  expect(banner.textContent).toContain('maximum of 8 concurrent agent threads');
  expect(
    screen.getAllByTestId('agent-thread-user-message').map((message) => message.textContent),
  ).toEqual([
    expect.stringContaining('plan the migration'),
    expect.stringContaining('finish the migration'),
  ]);

  const newChat = screen.getByTestId('agent-thread-resume-fallback-new');
  await userEvent.click(newChat);
  const create = await nextFrame('create', 1);

  expect(threadRoot().getAttribute('data-thread-recovery-state')).toBe('starting-new-chat');
  expect(screen.getByTestId('agent-thread-resume-failed').textContent).toContain(
    'maximum of 8 concurrent agent threads',
  );
  expect(screen.getByTestId('agent-thread-resume-fallback-new')).toBe(newChat);
  expect(newChat.getAttribute('aria-busy')).toBe('true');
  expect(newChat.hasAttribute('disabled')).toBe(true);
  await waitFor(() =>
    expect(screen.getByTestId('chat-announcements').textContent).toContain('Starting Echo…'),
  );
  expect(screen.getByRole('textbox', { name: 'Message Echo' }).getAttribute('aria-disabled')).toBe(
    'true',
  );
  expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(true);

  await receive({ op: 'created', reqId: create, info: echoThread({ status: 'spawning' }) });
  await waitFor(() =>
    expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(false),
  );
  expect(threadRoot().getAttribute('data-thread-recovery-state')).toBe('idle');
  expect(framesOf('resume')).toHaveLength(1);
});

test('a resume that fails before the saved chat has loaded is still heard, and not again once it has', async () => {
  const info = echoThread({ status: 'exited', archived: true, resumable: true, lastSeq: 2 });
  const { spoken } = recordRequests();
  connectThreads([info]);
  getAgentThreadClient().openArchivedThread(info.threadId);
  renderThread(info.threadId);
  await typeDraft(info.threadId, 'carry on');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const resume = await nextFrame('resume', 1);
  await receive({
    op: 'error',
    code: 'capacity',
    message: 'maximum of 8 concurrent agent threads',
    reqId: resume,
    threadId: info.threadId,
  });
  const failure = "Couldn't resume this chat: maximum of 8 concurrent agent threads";
  await waitFor(() => expect(spoken().at(-1)).toBe(failure));

  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [
      { kind: 'user_message', content: 'plan the migration', ts: 1 },
      { kind: 'turn_started', ts: 1 },
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 1 },
    ],
  });
  await settleFrames();
  expect(spoken().filter((text) => text !== 'Resuming the chat')).toEqual([failure]);
});

test('a reply that finished while another brain was open stays quiet on return, and the next one is heard', async () => {
  const info = echoThread({ status: 'running', lastSeq: 0 });
  const { spoken } = recordRequests();
  mountThread(info, [{ kind: 'turn_started', ts: 1 }]);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await settleFrames();
  cleanup();

  const client = getAgentThreadClient();
  client.keepWhileUnfinished();
  switchBrainScope({ brainPath: '/other' });
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 1,
    events: [
      words('Finished meanwhile.', 2),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 3 },
    ],
  });
  switchBrainScope({ brainPath: null });
  client.showAt('ws://thread-view/collab/thread');
  await receive({ op: 'threads', threads: [{ ...info, status: 'ready', lastSeq: 2 }] });
  renderThread(info.threadId);
  await settleFrames();
  expect(spoken()).toEqual([]);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 3,
    events: [
      { kind: 'turn_started', ts: 4 },
      words('Here now.', 5),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 6 },
    ],
  });
  await waitFor(() => expect(spoken()).toEqual(['Echo replied. Here now.']));
});

const STOPPED_FOR_SIGN_IN: ThreadEvent[] = [
  { kind: 'user_message', content: 'Update the totals', ts: 1 },
  { kind: 'turn_started', ts: 2 },
  planEvent,
  { kind: 'turn_ended', stopReason: 'cancelled', ts: 3 },
  signInStop(4),
];

test.for([
  { stops: 'one stop', again: [] },
  { stops: 'two stops', again: [{ kind: 'status', status: 'spawning', ts: 5 }, signInStop(6)] },
] satisfies {
  stops: string;
  again: ThreadEvent[];
}[])(
  'after $stops for a sign-in, work already reported stays for review until the person edits and resends',
  async ({ again }) => {
    const log = [...STOPPED_FOR_SIGN_IN, ...again];
    const info = echoThread({ status: 'auth_required', lastSeq: log.length - 1 });
    mountThread(info, log);

    await userEvent.click(await screen.findByTestId('agent-thread-retry'));
    const reqId = await nextFrame('retry', 1);
    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: log.length,
      events: [{ kind: 'status', status: 'ready', ts: 7 }],
    });
    await receive({
      op: 'retried',
      reqId,
      info: { ...info, status: 'ready', lastSeq: log.length },
    });

    expect(framesOf('prompt')).toHaveLength(0);
    expect(screen.getByTestId('agent-thread-notice').textContent).toContain(
      'Check what it did before you send this message again.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Edit and resend' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox')));
    await userEvent.keyboard(' for June{Enter}');
    const resend = await nextFrame('prompt', 1);
    expect(framesOf('prompt')).toMatchObject([{ content: 'Update the totals for June' }]);
    await receive({ op: 'message_accepted', reqId: resend });
  },
);

function answered(sentAgain: { content?: string; resendOfSeq?: number }): ThreadEvent[] {
  return [
    ...STOPPED_FOR_SIGN_IN,
    { kind: 'status', status: 'ready', ts: 5 },
    { kind: 'user_message', content: 'Update the totals', ...sentAgain, ts: 6 },
    { kind: 'turn_started', ts: 7 },
    words('Updated.', 8),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 9 },
  ];
}

test.for([
  { chat: 'where the app sent it again after the sign-in', log: answered({ resendOfSeq: 0 }) },
  {
    chat: 'where the person sent it again with other words',
    log: answered({ content: 'Update the totals for June' }),
  },
  {
    chat: 'that somebody opened again with a message',
    log: [
      ...STOPPED_FOR_SIGN_IN,
      { kind: 'user_message', content: 'Update the totals', ts: 5 },
      { kind: 'status', status: 'ready', ts: 6 },
      { kind: 'turn_started', ts: 7 },
      words('Updated.', 8),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 9 },
    ],
  },
  {
    chat: 'whose agent stopped for a sign-in in a turn of its own',
    log: [
      { kind: 'user_message', content: 'Update the totals', ts: 1 },
      { kind: 'turn_started', ts: 2 },
      words('Updated.', 3),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
      { kind: 'turn_started', agentInitiated: true, ts: 5 },
      words('Checking once more.', 6),
      { kind: 'turn_ended', stopReason: 'cancelled', ts: 7 },
      signInStop(8),
      { kind: 'status', status: 'ready', ts: 9 },
    ],
  },
] satisfies { chat: string; log: ThreadEvent[] }[])(
  'an answered request is not offered again in a chat $chat',
  async ({ log }) => {
    mountThread(echoThread({ status: 'ready', lastSeq: log.length - 1 }), log);
    expect(await screen.findByText('Updated.')).toBeVisible();
    expect(screen.queryByTestId('agent-thread-notice')).toBeNull();
  },
);

test.for([
  {
    turn: 'that goes on after an update',
    start: [
      { kind: 'user_message', content: 'Update the totals', ts: 1 },
      { kind: 'turn_started', ts: 2 },
      { kind: 'continued_after_update', ts: 3 },
      { kind: 'turn_started', ts: 4 },
    ],
  },
  {
    turn: 'that the agent began itself',
    start: [{ kind: 'turn_started', agentInitiated: true, ts: 4 }],
  },
] satisfies { turn: string; start: ThreadEvent[] }[])(
  'a message steered into a turn $turn is not sent again by itself after a sign-in',
  async ({ start }) => {
    const log: ThreadEvent[] = [
      ...start,
      { kind: 'user_message', content: 'Add June, too', ts: 5 },
      words('Adding June.', 6),
      { kind: 'turn_ended', stopReason: 'cancelled', ts: 7 },
      signInStop(8),
    ];
    const info = echoThread({ status: 'auth_required', lastSeq: log.length - 1 });
    mountThread(info, log);

    await userEvent.click(await screen.findByTestId('agent-thread-retry'));
    const reqId = await nextFrame('retry', 1);
    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: log.length,
      events: [{ kind: 'status', status: 'ready', ts: 9 }],
    });
    await receive({
      op: 'retried',
      reqId,
      info: { ...info, status: 'ready', lastSeq: log.length },
    });

    expect(framesOf('prompt')).toHaveLength(0);
    expect(screen.getByTestId('agent-thread-notice').textContent).toContain(
      'Check what it did before you send this message again.',
    );
  },
);

test('a launch message stranded by sign-in goes back to the agent whole while the chat shows the words typed', async () => {
  const typed = 'can we do some research about dragons here';
  const launchPrompt = `You're an agent working inside OpenKnowledge. Let's work on @dragons.md using OpenKnowledge.\n\n> ${typed}`;
  const info = echoThread({ status: 'auth_required' });
  mountThread(info, [
    { kind: 'user_message', content: launchPrompt, shownAs: typed, ts: 1 },
    { kind: 'status', status: 'auth_required', failure: { reason: 'auth-required' }, ts: 2 },
  ]);

  await userEvent.click(await screen.findByTestId('agent-thread-retry'));
  const reqId = await nextFrame('retry', 1);
  await receive({ op: 'retried', reqId, info: { ...info, status: 'ready' } });

  await waitFor(() => expect(framesOf('prompt')).toHaveLength(1));
  expect(framesOf('prompt')[0]).toMatchObject({
    content: launchPrompt,
    shownAs: typed,
    resendOfSeq: 0,
  });

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 2,
    events: [
      { kind: 'user_message', content: launchPrompt, shownAs: typed, resendOfSeq: 0, ts: 3 },
    ],
  });
  const shown = await screen.findByTestId('agent-thread-user-message');
  expect(shown.textContent).toContain(typed);
  expect(shown.textContent).not.toContain("You're an agent working inside OpenKnowledge");
});

test('a first message resent after sign-in shows once, in the chat that resent it and when the chat is opened again', async () => {
  const prompt = 'Help me migrate from my earlier OpenKnowledge.';
  const info = echoThread({ status: 'auth_required', lastSeq: 8 });
  const log: ThreadEvent[] = [
    { kind: 'status', status: 'spawning', ts: 1 },
    { kind: 'status', status: 'spawning', ts: 2 },
    { kind: 'status', status: 'ready', ts: 3 },
    { kind: 'title_changed', title: 'Migrate from my earlier OpenKnowledge.', ts: 4 },
    { kind: 'user_message', content: prompt, ts: 4 },
    { kind: 'turn_started', ts: 4 },
    { kind: 'status', status: 'running', ts: 4 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: 4 },
    {
      kind: 'status',
      status: 'auth_required',
      detail: 'sign in required: Authentication required',
      failure: {
        reason: 'auth-required',
        agentMessage: 'Authentication required',
        authMethods: [],
      },
      ts: 4,
    },
  ];
  mountThread(info, log);
  const append = async (events: ThreadEvent[]): Promise<void> => {
    await receive({ op: 'events', threadId: info.threadId, fromSeq: log.length, events });
    log.push(...events);
  };

  await userEvent.click(await screen.findByTestId('agent-thread-retry'));
  const retry = await nextFrame('retry', 1);
  await append([
    { kind: 'status', status: 'spawning', ts: 5 },
    { kind: 'status', status: 'spawning', ts: 6 },
    { kind: 'status', status: 'ready', ts: 7 },
  ]);
  await receive({ op: 'retried', reqId: retry, info: { ...info, status: 'ready', lastSeq: 11 } });

  const resend = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]).toMatchObject({ content: prompt, resendOfSeq: 4 });
  await receive({ op: 'message_accepted', reqId: resend });
  await append([
    { kind: 'user_message', content: prompt, resendOfSeq: 4, ts: 8 },
    { kind: 'turn_started', ts: 8 },
    { kind: 'status', status: 'running', ts: 8 },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 9 },
    { kind: 'status', status: 'ready', ts: 9 },
  ]);
  await receive({ op: 'info', info: { ...info, status: 'ready', lastSeq: log.length - 1 } });
  await waitFor(() => expect(screen.queryAllByTestId('agent-thread-user-message')).toHaveLength(1));

  resetThreadView();
  mountThread(echoThread({ ...info, status: 'ready', lastSeq: log.length - 1 }), log);
  const reopened = await screen.findAllByTestId('agent-thread-user-message');
  expect(reopened.map((message) => message.textContent)).toEqual([expect.stringContaining(prompt)]);
});

test.for([
  ['after the agent was ready again', [{ kind: 'status', status: 'ready', ts: 7 }]],
  ['while the chat still waited for sign-in', []],
] satisfies [string, ThreadEvent[]][])(
  'Try again after sign-in turns down a message sent again %s sends that message, not the one shown before it',
  async ([, between]) => {
    const log: ThreadEvent[] = [
      { kind: 'status', status: 'ready', ts: 1 },
      { kind: 'user_message', content: 'first', ts: 2 },
      { kind: 'turn_started', ts: 2 },
      { kind: 'turn_ended', stopReason: 'cancelled', ts: 2 },
      signInStop(3),
      { kind: 'status', status: 'ready', ts: 4 },
      { kind: 'user_message', content: 'second', ts: 5 },
      { kind: 'turn_started', ts: 5 },
      { kind: 'turn_ended', stopReason: 'cancelled', ts: 5 },
      signInStop(6),
      ...between,
      { kind: 'user_message', content: 'first', resendOfSeq: 1, ts: 8 },
      { kind: 'turn_started', ts: 8 },
      { kind: 'turn_ended', stopReason: 'cancelled', ts: 8 },
      signInStop(9),
    ];
    const info = echoThread({ status: 'auth_required', lastSeq: log.length - 1 });
    mountThread(info, log);
    const shownMessages = () =>
      screen.queryAllByTestId('agent-thread-user-message').map((message) => message.textContent);

    await userEvent.click(await screen.findByTestId('agent-thread-retry'));
    const retry = await nextFrame('retry', 1);
    await receive({ op: 'retried', reqId: retry, info: { ...info, status: 'ready' } });

    await waitFor(() => expect(framesOf('prompt')).toHaveLength(1));
    expect(framesOf('prompt')[0]).toMatchObject({ content: 'first', resendOfSeq: 1 });
    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: log.length,
      events: [{ kind: 'user_message', content: 'first', resendOfSeq: 1, ts: 10 }],
    });
    await waitFor(() =>
      expect(shownMessages()).toEqual([
        expect.stringContaining('first'),
        expect.stringContaining('second'),
      ]),
    );
  },
);

test('Edit and resend keeps the failed message out of the chat after an earlier sign-in notice clears', async () => {
  const failed = 'give me a haiku about tokens';
  const info = echoThread({ status: 'error' });
  mountThread(info, [
    signInStop(1),
    { kind: 'user_message', content: failed, ts: 2 },
    {
      kind: 'status',
      status: 'error',
      failure: { reason: 'prompt', agentMessage: 'the agent stopped' },
      ts: 3,
    },
  ]);
  expect((await screen.findByTestId('agent-thread-user-message')).textContent).toContain(failed);
  expect(screen.getAllByTestId('agent-thread-notice')).toHaveLength(2);

  await userEvent.click(await screen.findByTestId('agent-thread-restore'));
  expect(screen.getByRole('textbox', { name: 'Message Echo' }).textContent).toContain(failed);
  expect(screen.queryByTestId('agent-thread-user-message')).toBeNull();
  expect(screen.getAllByTestId('agent-thread-notice')).toHaveLength(1);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 3,
    events: [{ kind: 'status', status: 'ready', ts: 4 }],
  });
  await waitFor(() => expect(screen.queryAllByTestId('agent-thread-notice')).toHaveLength(0));
  expect(screen.queryByTestId('agent-thread-user-message')).toBeNull();
});

const queuedLaunch = {
  id: 'queued-launch',
  content:
    "You're an agent working inside OpenKnowledge. Let's work on @dragons.md.\n\n> what lives in the north",
  shownAs: 'what lives in the north',
  ts: 1,
};

test('a queued launch message shows the words typed, and editing it starts from them', async () => {
  mountThread(echoThread({ status: 'running', queue: [queuedLaunch] }), [
    { kind: 'turn_started', ts: 1 },
  ]);
  const row = await screen.findByTestId('agent-thread-queued');
  expect(row.textContent).toContain(queuedLaunch.shownAs);
  expect(row.textContent).not.toContain('@dragons.md');

  await userEvent.click(screen.getByTestId('agent-thread-queued-edit'));
  expect(screen.getByTestId<HTMLTextAreaElement>('agent-thread-queued-input').value).toBe(
    queuedLaunch.shownAs,
  );
  await userEvent.click(screen.getByTestId('agent-thread-queued-save'));
  expect(framesOf('queue_edit')).toEqual([]);

  await userEvent.click(screen.getByTestId('agent-thread-queued-edit'));
  await userEvent.fill(screen.getByTestId('agent-thread-queued-input'), 'what lives in the south');
  await userEvent.click(screen.getByTestId('agent-thread-queued-save'));
  await nextFrame('queue_edit', 1);
  expect(framesOf('queue_edit').map((frame) => frame.content)).toEqual(['what lives in the south']);
});

test('a steer and a queued message from a launch show the words typed, and Stop leaves them out of the composer', async () => {
  mountThread(
    echoThread({
      status: 'running',
      steer: {
        content:
          "You're an agent working inside OpenKnowledge. Let's work on @dragons.md.\n\n> look closer",
        shownAs: 'look closer',
        ts: 2,
      },
      queue: [queuedLaunch],
    }),
    [{ kind: 'turn_started', ts: 1 }],
  );
  const steer = await screen.findByTestId('agent-thread-steer-pending');
  expect(steer.textContent).toContain('look closer');
  expect(steer.textContent).not.toContain('@dragons.md');

  await userEvent.click(screen.getByTestId('agent-thread-cancel'));

  await waitFor(() => expect(framesOf('cancel')).toHaveLength(1));
  expect(screen.getByRole('textbox', { name: 'Message Echo' }).textContent).toBe('');
  expect(screen.getByTestId('agent-thread-steer-pending').textContent).toContain('look closer');
  const row = screen.getByTestId('agent-thread-queued');
  expect(row.textContent).toContain(queuedLaunch.shownAs);
  expect(row.textContent).not.toContain('@dragons.md');
});
