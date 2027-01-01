import type {
  AttachmentPart,
  ThreadEvent,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { stageThreadDraftContent } from '@/lib/acp/thread-draft-staging';
import { subscribeToAgentFollowRequests } from '@/presence/follow-target-store';
import {
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  receive,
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

const composer = page.getByRole('textbox', { name: 'Message Echo' });
const sendButton = page.getByRole('button', { name: 'Send', exact: true });
const waitingSendButton = page.getByRole('button', { name: 'Send when Echo is ready' });
const VIAS = {
  Send: { control: 'agent-thread-send', op: 'prompt' },
  'Steer now': { control: 'agent-thread-steer', op: 'steer' },
} as const;

const NOTES: AttachmentPart = {
  kind: 'blob',
  path: '/Downloads/notes.txt',
  name: 'notes.txt',
  mimeType: 'text/plain',
  data: 'original',
  textPayload: true,
  sizeBytes: 8,
};
const REFERENCE: AttachmentPart = {
  kind: 'project-file',
  path: 'notes/reference.md',
  name: 'Reference',
};
const PASSAGE: AttachmentPart = {
  kind: 'blob',
  name: 'pricing (selection)',
  mimeType: 'text/markdown',
  data: 'Plans start at $10.',
  textPayload: true,
  source: {
    docName: 'guides/pricing',
    selection: { kind: 'inline', markdown: 'Plans start at $10.' },
  },
};
const LONG_QUESTION = `${'Check every word of this. '.repeat(200)}At the end say BANANA`;
const REVIEW = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Review this ' },
        {
          type: 'composerMention',
          attrs: { path: 'notes/reference.md', label: 'Reference', mentionKind: 'file' },
        },
      ],
    },
  ],
};
const EMPTY = { type: 'doc', content: [{ type: 'paragraph' }] };

function fileChecks(): {
  readonly waiting: () => number;
  hold(): void;
  answer(result: 'exists' | 'missing'): void;
} {
  let holding = false;
  let answer: 'exists' | 'missing' = 'exists';
  const waiting: Array<(result: 'exists' | 'missing') => void> = [];
  vi.stubGlobal('okDesktop', {
    project: {
      checkTargetExists: () =>
        holding
          ? new Promise<'exists' | 'missing'>((resolve) => waiting.push(resolve))
          : Promise.resolve(answer),
    },
  });
  return {
    waiting: () => waiting.length,
    hold: () => {
      holding = true;
    },
    answer: (result) => {
      holding = false;
      answer = result;
      for (const resolve of waiting.splice(0)) resolve(result);
    },
  };
}

async function openThread(info: ThreadInfo, events?: ThreadEvent[]): Promise<ThreadInfo> {
  mountThread(info, events);
  await receive({
    op: 'threads',
    threads: [info],
    attachmentCapabilities: { pathOnly: true, projectFiles: true, sendAcknowledgements: true },
  });
  await expect.element(composer).toBeInTheDocument();
  return info;
}

function openRunningThread(): Promise<ThreadInfo> {
  return openThread(echoThread({ status: 'running' }), [{ kind: 'turn_started', ts: 1 }]);
}

function draft(
  info: ThreadInfo,
  doc: typeof REVIEW | typeof EMPTY,
  attachments: AttachmentPart[],
): Promise<void> {
  return act(async () => {
    stageThreadDraftContent(info.threadId, { doc, attachments });
  });
}

function accept(reqId: string): Promise<void> {
  return receive({ op: 'message_accepted', reqId });
}

async function settled(): Promise<void> {
  await expect.poll(() => threadRoot().getAttribute('data-composer-send-state')).toBe('idle');
}

function sendDomButton(locator = sendButton): HTMLElement {
  const button = locator.element();
  if (!(button instanceof HTMLElement)) throw new Error('Expected the Send button');
  return button;
}

function tap(button: HTMLElement): void {
  button.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }));
  button.click();
}

test.for([
  { how: 'a click', press: () => sendButton.click() },
  {
    how: 'the keyboard',
    press: () => {
      sendDomButton().focus();
      return userEvent.keyboard('{Enter}');
    },
  },
])('typing after Send with $how starts the next message', async ({ press }) => {
  await openThread(echoThread({}));
  await composer.click();
  await userEvent.keyboard('First question');
  await press();
  await accept(await nextFrame('prompt', 1));
  await expect.element(composer).toHaveTextContent('');
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard('Next question');
  expect(composer.element().textContent).toBe('Next question');
});

test.for(['Send', 'Steer now'] as const)(
  'typing immediately after clicking %s goes into the next message',
  async (via) => {
    if (via === 'Send') await openThread(echoThread({}));
    else await openRunningThread();
    await composer.click();
    await userEvent.keyboard('First question');
    const { control, op } = VIAS[via];
    let focusedAtClick: Element | null = null;
    document.addEventListener(
      'click',
      () => {
        focusedAtClick = document.activeElement;
      },
      { once: true },
    );

    await page.getByTestId(control).click();
    await userEvent.keyboard('Next question');
    await accept(await nextFrame(op, 1));

    expect.soft(focusedAtClick).toBe(composer.element());
    expect(composer.element().textContent).toBe('Next question');
  },
);

test.for([
  { via: 'Enter', outcome: 'succeeds' },
  { via: 'click', outcome: 'succeeds' },
  { via: 'Enter', outcome: 'fails' },
  { via: 'click', outcome: 'fails' },
])(
  'typing after $via stays in the draft when resuming a chat $outcome',
  async ({ via, outcome }) => {
    const info = echoThread({ status: 'exited', archived: true, resumable: true, lastSeq: 0 });
    mountThread(info, [{ kind: 'user_message', content: 'Plan a trip', ts: 1 }]);
    await composer.click();
    await userEvent.keyboard('Check the ferry.');
    const blur = vi.fn();
    composer.element().addEventListener('blur', blur, { once: true });
    if (via === 'Enter') await userEvent.keyboard('{Enter}');
    else await sendButton.click();
    const reqId = await nextFrame('resume', 1);

    await userEvent.keyboard(' Next{Enter}');
    expect(composer.element().textContent).toBe('Check the ferry. Next');
    await expect.element(sendButton).toBeDisabled();
    await expect.element(page.getByTestId('agent-thread-add-to-prompt')).toBeDisabled();

    if (outcome === 'succeeds') {
      await receive({ op: 'info', info: { ...info, archived: false } });
      await userEvent.keyboard(' trip');
      await receive({ op: 'info', info: { ...info, archived: false, status: 'spawning' } });
      await userEvent.keyboard('{Enter}');
      expect(page.getByTestId('agent-thread-send-held').query()).toBeNull();
      await receive({
        op: 'resumed',
        reqId,
        info: { ...info, archived: false, status: 'running' },
      });
      await settled();
      expect(composer.element().textContent).toBe('Next trip');
    } else {
      await receive({
        op: 'error',
        reqId,
        threadId: info.threadId,
        code: 'capacity',
        message: 'at capacity',
      });
      await expect
        .element(page.getByTestId('agent-thread-resume-failed'))
        .toMatchTextContent("Couldn't resume this chat: at capacity");
      expect(composer.element().textContent).toBe('Check the ferry. Next');
    }
    expect(blur).not.toHaveBeenCalled();
    expect(framesOf('resume')).toMatchObject([{ prompt: 'Check the ferry.' }]);
    expect(framesOf('prompt')).toHaveLength(0);
  },
);

test('a touch on Send leaves the box without the keyboard', async () => {
  const info = await openThread(echoThread({}));
  await typeDraft(info.threadId, 'First question');
  expect(composer.element()).not.toHaveFocus();

  tap(sendDomButton());
  await accept(await nextFrame('prompt', 1));
  await expect.element(composer).toHaveTextContent('');

  expect(composer.element()).not.toHaveFocus();
});

test.each([
  { by: 'click', send: () => waitingSendButton.click() },
  { by: 'tap', send: () => tap(sendDomButton(waitingSendButton)) },
])(
  'words typed after a $by on Send while the agent still starts do not go along',
  async ({ send }) => {
    const info = echoThread({ status: 'spawning' });
    mountThread(info);
    await composer.click();
    await userEvent.keyboard('First question');
    const holdsSelection = () =>
      composer.element().contains(document.getSelection()?.anchorNode ?? null);
    expect(holdsSelection()).toBe(true);
    await expect.element(waitingSendButton).toBeEnabled();
    await send();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(composer.element()).not.toHaveFocus();
    expect(holdsSelection()).toBe(false);
    await userEvent.keyboard('AndMore');

    await receive({ op: 'info', info: { ...info, status: 'ready' } });

    await nextFrame('prompt', 1);
    expect(framesOf('prompt')[0]?.content).toBe('First question');
  },
);

test.for([
  { via: 'Send', during: 'the file check' },
  { via: 'Send', during: 'the wait for an answer' },
  { via: 'Steer now', during: 'the file check' },
  { via: 'Steer now', during: 'the wait for an answer' },
] as const)(
  'a message sent with $via goes once, and text typed during $during stays for the next one',
  async ({ via, during }) => {
    const { control, op } = VIAS[via];
    const checks = fileChecks();
    const info = await openRunningThread();
    await draft(info, REVIEW, [NOTES]);
    if (during === 'the file check') checks.hold();

    await page.getByTestId(control).click();
    if (during === 'the file check') await expect.poll(() => checks.waiting()).toBe(1);
    else await nextFrame(op, 1);
    await expect
      .element(page.getByTestId('composer-submission-status'))
      .toHaveTextContent('Sending');
    await expect
      .element(page.getByTestId('composer-submission-status'))
      .toHaveAttribute('role', 'status');
    if (via === 'Send') {
      await composer.click();
      await userEvent.keyboard('{Enter}');
    } else await page.getByTestId(control).click();
    await composer.fill('Newer text');
    await act(async () => checks.answer('exists'));

    const reqId = await nextFrame(op, 1);
    expect(framesOf(op)[0]?.content).toContain('Review this');
    expect(framesOf(op)[0]?.attachments).toEqual([REFERENCE, NOTES]);
    await accept(reqId);
    await settled();
    expect(framesOf(op)).toHaveLength(1);
    await expect.element(composer).toHaveTextContent('Newer text');

    await page.getByTestId(control).click();
    const next = await nextFrame(op, 2);
    expect(framesOf(op)[1]).toMatchObject({ content: 'Newer text' });
    await accept(next);
    await expect.element(composer).toHaveTextContent('');
  },
);

test('switching away and back during a file check cancels automatic follow, not the send', async () => {
  const checks = fileChecks();
  const info = await openRunningThread();
  const follow = vi.fn();
  onTestFinished(subscribeToAgentFollowRequests(follow));
  await draft(info, REVIEW, [NOTES]);
  checks.hold();
  await page.getByTestId('agent-thread-send').click();
  await expect.poll(() => checks.waiting()).toBe(1);
  showThread(info.threadId, false);
  showThread(info.threadId, true);
  await act(async () => checks.answer('exists'));
  await accept(await nextFrame('prompt', 1));
  await settled();
  expect(follow).not.toHaveBeenCalled();
  await expect.element(composer).toHaveTextContent('');
});

test('a message left with nothing to send, because its only file is gone, does not block the next one', async () => {
  const checks = fileChecks();
  const info = await openRunningThread();
  await draft(info, EMPTY, [NOTES]);
  checks.answer('missing');

  await page.getByTestId('agent-thread-send').click();
  await expect
    .element(page.getByRole('alert'))
    .toMatchTextContent('This file is no longer available. Attach it again.');
  await settled();
  expect(framesOf('prompt')).toHaveLength(0);

  checks.answer('exists');
  await draft(info, REVIEW, [NOTES]);
  await page.getByTestId('agent-thread-send').click();
  await accept(await nextFrame('prompt', 1));
  await expect.element(composer).toHaveTextContent('');
});

test.for([
  {
    changed: 'text',
    next: {
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Steer instead' }] }],
      },
      attachments: [],
    },
    sent: { content: 'Steer instead' },
  },
  {
    changed: 'files',
    next: { attachments: [NOTES] },
    sent: { content: expect.stringContaining('Review this'), attachments: [REFERENCE, NOTES] },
  },
  {
    changed: 'passages, by one with a question too long for its card,',
    next: { attachments: [{ ...PASSAGE, note: LONG_QUESTION }] },
    sent: {
      content: expect.stringMatching(/Review this.*BANANA$/s),
      attachments: [REFERENCE, PASSAGE],
    },
  },
])(
  'Steer now takes a draft whose $changed changed while the earlier message waits for its answer',
  async ({ next, sent }) => {
    const info = await openRunningThread();
    await draft(info, REVIEW, []);
    await page.getByTestId('agent-thread-send').click();
    const waiting = await nextFrame('prompt', 1);

    await act(async () => {
      stageThreadDraftContent(info.threadId, next);
    });
    await page.getByTestId('agent-thread-steer').click();
    await page.getByTestId('agent-thread-steer').click();
    await accept(waiting);

    const steered = await nextFrame('steer', 1);
    expect(framesOf('steer')[0]).toMatchObject(sent);
    await accept(steered);
    await expect.element(composer).toHaveTextContent('');
    await settled();
    expect(framesOf('steer')).toHaveLength(1);
    expect(framesOf('prompt')).toHaveLength(1);
  },
);

test.for(['Send', 'Steer now'] as const)(
  'a file taken off while %s is still checking it does not go with the message',
  async (via) => {
    const { control, op } = VIAS[via];
    const checks = fileChecks();
    const info = await openRunningThread();
    await draft(info, REVIEW, [NOTES]);
    checks.hold();
    await page.getByTestId(control).click();
    await expect.poll(() => checks.waiting()).toBe(1);

    await page.getByRole('button', { name: 'Remove notes.txt' }).click();
    await act(async () => checks.answer('exists'));

    await nextFrame(op, 1);
    expect(framesOf(op)[0]?.content).toContain('Review this');
    expect(framesOf(op)[0]?.attachments).toEqual([REFERENCE]);
  },
);

test('Steer now and Send pressed on one draft send it once', async () => {
  const checks = fileChecks();
  const info = await openRunningThread();
  await draft(info, REVIEW, [NOTES]);
  checks.hold();
  const press = async () => {
    await page.getByTestId('agent-thread-steer').click();
    await composer.click();
    await userEvent.keyboard('{Enter}');
  };

  await press();
  expect(checks.waiting()).toBe(1);
  await act(async () => checks.answer('exists'));
  const reqId = await nextFrame('steer', 1);
  await press();

  await accept(reqId);
  await expect.element(composer).toHaveTextContent('');
  await settled();
  expect(framesOf('steer')).toHaveLength(1);
  expect(framesOf('prompt')).toHaveLength(0);
});

test.for(['Send', 'Steer now'] as const)(
  '%s leaves the follow-up and its cursor in place when the receipt arrives',
  async (via) => {
    const { control, op } = VIAS[via];
    const info = await openRunningThread();
    await draft(info, REVIEW, [NOTES]);
    const reqId = await sendAwaitingReceipt(op, () => page.getByTestId(control).click());
    await composer.click();
    await userEvent.keyboard('{End}Lest{ArrowLeft}{ArrowLeft}{ArrowLeft}a');
    await expect.element(composer).toMatchTextContent('Laest');
    await act(async () => stageThreadDraftContent(info.threadId, { attachments: [PASSAGE] }));
    await accept(reqId);
    await settled();

    await userEvent.keyboard('t');
    expect(composer.element().textContent).toBe('Latest');
    await page.getByTestId(control).click();
    await nextFrame(op, 2);
    expect(framesOf(op)[1]).toMatchObject({ content: 'Latest', attachments: [PASSAGE] });
  },
);

test('Steer now, pressed twice on a follow-up around the first receipt, sends it once and leaves an empty box', async () => {
  const checks = fileChecks();
  const info = await openRunningThread();
  await composer.click();
  await userEvent.keyboard('Report');
  const first = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  await userEvent.keyboard(' later');
  await act(async () => stageThreadDraftContent(info.threadId, { attachments: [NOTES] }));
  checks.hold();
  await page.getByTestId('agent-thread-steer').click();
  await expect.poll(() => checks.waiting()).toBe(1);

  await accept(first);
  await page.getByTestId('agent-thread-steer').click();
  expect(checks.waiting()).toBe(1);

  await act(async () => checks.answer('exists'));
  const steered = await nextFrame('steer', 1);
  expect(framesOf('steer')[0]).toMatchObject({ content: 'Report later', attachments: [NOTES] });
  await accept(steered);
  await settled();
  expect(composer.element().textContent).toBe('');
  expect(framesOf('steer')).toHaveLength(1);
});

test.for(['Send', 'Steer now'] as const)(
  'a message refused after %s stays in the box together with what was typed behind it',
  async (via) => {
    const { control, op } = VIAS[via];
    await openRunningThread();
    await composer.click();
    await userEvent.keyboard('Report');
    const reqId = await sendAwaitingReceipt(op, () => page.getByTestId(control).click());
    if (via === 'Steer now') await composer.click();
    await expect.element(composer).toHaveFocus();
    await userEvent.keyboard('{End} later');
    await receive({ op: 'error', reqId, code: 'capacity', message: 'at capacity' });
    await expect
      .poll(() => threadRoot().getAttribute('data-composer-send-state'))
      .toBe('refused:capacity');
    expect(composer.element().textContent).toBe('Report later');
  },
);
