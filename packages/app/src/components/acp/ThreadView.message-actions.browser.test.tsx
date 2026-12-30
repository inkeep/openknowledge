import type { AttachmentPart, ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageListContextBridge } from '@/components/PageListContext';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { commentPassageAttachment } from '@/lib/acp/passage-attachment';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { toast } from '@/lib/toast';
import {
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  receive,
  resetThreadView,
  threadRoot,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

const CODEX = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;
const ECHO = { source: 'custom', id: 'echo', name: 'Echo' } as const;
const SHOT: AttachmentPart = {
  kind: 'image',
  name: 'shot.png',
  mimeType: 'image/png',
  data: 'iVBORw0KGgo=',
};

const actions = page.getByTestId('agent-thread-user-message-actions');
const editButton = page.getByRole('button', { name: 'Edit and send again' });
const field = page.getByRole('textbox', { name: 'Edit and send again' });
const editor = page.getByTestId('agent-thread-user-message-editor');
const send = editor.getByTestId('agent-thread-user-message-edit-send');

beforeEach(() => {
  registerAgent(ECHO);
  registerAgent(CODEX);
});

afterEach(() => {
  resetThreadView();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

function answered(
  content: string,
  extra: Partial<Extract<ThreadEvent, { kind: 'user_message' }>> = {},
): ThreadEvent[] {
  return [
    { kind: 'user_message', content, ts: 1, ...extra },
    { kind: 'turn_started', ts: 1 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'here you go' },
      },
      ts: 2,
    },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 2 },
  ];
}

function mountAnswered(extra?: Partial<Extract<ThreadEvent, { kind: 'user_message' }>>) {
  const events = answered('explain this to me', extra);
  const info = echoThread({ lastSeq: events.length - 1 });
  mountThread(info, events);
  return { info, events };
}

async function revise(text: string): Promise<void> {
  await editButton.click();
  await expect.element(field).toHaveFocus();
  await field.fill(text);
}

async function sendTo(agent: string): Promise<void> {
  await editor.getByRole('button', { name: 'Choose where to send this message' }).click();
  await page.getByRole('menuitem', { name: agent, exact: true }).click();
}

test('a sent message carries its time, Copy and Edit, also once its agent stopped and an edit there is cancelled, and a reply carries only Copy', async () => {
  const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  onTestFinished(() => copied.mockRestore());
  const { info } = mountAnswered();

  await expect.element(page.getByRole('button', { name: 'Copy reply' })).toBeInTheDocument();
  await expect
    .element(page.getByTestId('agent-thread-user-message-sent-at'))
    .toHaveAttribute('datetime', new Date(1).toISOString());
  await receive({ op: 'info', info: { ...info, status: 'exited' } });

  await editButton.click();
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(editButton).toBeInTheDocument();
  await actions.getByRole('button', { name: 'Copy message' }).click();
  expect(copied).toHaveBeenCalledWith('explain this to me');
});

test('Cancel leaves the message as it was and hands focus back to Edit, and an emptied revision cannot be sent', async () => {
  mountAnswered();

  await editButton.click();
  await expect.element(field).toHaveTextContent('explain this to me');
  await expect.element(field).toHaveFocus();
  await field.fill('');
  await expect.element(send).toBeDisabled();
  await editor.getByRole('button', { name: 'Cancel' }).click();

  await expect.element(editor).not.toBeInTheDocument();
  await expect.element(editButton).toHaveFocus();
  await expect
    .element(page.getByTestId('agent-thread-user-message'))
    .toMatchTextContent('explain this to me');
  expect(framesOf('prompt')).toEqual([]);
});

const garden = commentPassageAttachment('Garden.md', 'Plant the bulbs in October.');
const schedule = {
  ...garden,
  note: 'Which bulbs?',
};
const supplies = {
  ...commentPassageAttachment('Supplies.md', 'Order two trays.'),
  note: 'Which size?',
};

test.for(['', 'Compare the dates.'])(
  'Copy message includes only the questions after "%s"',
  async (content) => {
    const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => copied.mockRestore());
    mountAnswered({
      content,
      attachments: [
        schedule,
        {
          ...supplies,
          data: 'Order two trays.\nUse **large** ones.',
          note: 'Ask <@usr_7km2xp9qa4ls> about [[Plan.md]].',
          noteMentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Sam' }],
        },
      ],
    });
    await actions.getByRole('button', { name: 'Copy message' }).click();
    expect(copied.mock.calls).toEqual([
      [[content, 'Which bulbs?', 'Ask Sam about Plan.'].filter(Boolean).join('\n\n')],
    ]);
  },
);

test.for([SHOT, garden])(
  'Copy message leaves the clipboard alone for a $kind with no words',
  (attachment) => {
    mountAnswered({ content: '', attachments: [attachment] });
    expect(actions.getByRole('button', { name: 'Copy message' }).element()).toBeDisabled();
  },
);

test('editing a passage question replaces it once and keeps the other question on its passage', async () => {
  mountAnswered({ content: '', attachments: [schedule, supplies] });
  await editButton.click();
  expect(field.element().textContent).toBe('Which bulbs?');
  await expect.element(field).toHaveFocus();
  await field.fill('Which varieties?');
  await send.click();
  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.content).toBe('Which varieties?');
  expect(framesOf('prompt')[0]?.attachments).toEqual([garden, supplies]);
  await receive({ op: 'message_accepted', reqId });
  await expect.element(page.getByText('Which bulbs?')).toBeVisible();
});

test('editing a passage question keeps literal brackets as typed', async () => {
  mountAnswered({ content: '', attachments: [{ ...schedule, note: 'What is \\[[Plan.md]]?' }] });
  await editButton.click();
  expect(field.element().textContent).toBe('What is [[Plan.md]]?');
  await expect.element(field).toHaveFocus();
  await field.fill('What is [[Guide.md]]?');
  await send.click();
  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')).toMatchObject([
    { content: 'What is [[Guide.md]]?', attachments: [garden] },
  ]);
  await receive({ op: 'message_accepted', reqId });
});

test('a passage question sent to a new chat changes only on the new copy', async () => {
  mountAnswered({
    content: '',
    attachments: [
      {
        ...schedule,
        note: 'Ask <@usr_7km2xp9qa4ls> about [Plan](/notes/plan.md).',
        noteMentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Sam' }],
      },
    ],
  });
  await editButton.click();
  await expect.element(field).toHaveFocus();
  expect(field.element().textContent).toBe('Ask Sam about @notes/plan.md.');
  await userEvent.keyboard(' How deep?');
  await sendTo('Codex');
  const reqId = await nextFrame('create', 1);
  expect(framesOf('create')).toMatchObject([{ prompt: 'Ask Sam about @notes/plan.md. How deep?' }]);
  expect(framesOf('create')[0]?.attachments).toEqual([garden]);
  await receive({ op: 'created', reqId, info: echoThread({ status: 'spawning' }) });
  await expect.element(page.getByText('Sam', { exact: true })).toBeVisible();
});

test.for(['queued', 'failed'])(
  'a %s revision of a passage question can be edited again',
  async (outcome) => {
    const events = answered('', { attachments: [schedule] });
    if (outcome === 'queued') events.push({ kind: 'turn_started', ts: 3 });
    const info = echoThread({
      status: outcome === 'queued' ? 'running' : 'ready',
      lastSeq: events.length - 1,
    });
    mountThread(info, events);
    await revise('How many?');
    await send.click();
    const reqId = await nextFrame('prompt', 1);
    const [prompt] = framesOf('prompt');
    if (prompt?.content === undefined) throw new Error('no prompt text');
    const message = { content: prompt.content, attachments: prompt.attachments, ts: 4 };
    await receive({ op: 'message_accepted', reqId });
    if (outcome === 'queued') {
      await receive({ op: 'info', info: { ...info, queue: [{ ...message, id: 'q' }] } });
      await expect.element(page.getByTestId('agent-thread-queued')).toHaveTextContent('How many?');
      await page.getByTestId('agent-thread-queued-edit').click();
      const input = page.getByTestId('agent-thread-queued-input');
      await expect.element(input).toHaveValue('How many?');
      await input.fill('How many per tray?');
      await page.getByTestId('agent-thread-queued-save').click();
      await nextFrame('queue_edit', 1);
      expect(framesOf('queue_edit')).toMatchObject([{ content: 'How many per tray?' }]);
    } else {
      await receive({
        op: 'events',
        threadId: info.threadId,
        fromSeq: events.length,
        events: [
          { kind: 'user_message', ...message },
          {
            kind: 'status',
            status: 'error',
            failure: { reason: 'prompt', agentMessage: 'The agent stopped' },
            ts: 5,
          },
        ],
      });
      await page.getByTestId('agent-thread-restore').click();
      await expect
        .element(page.getByTestId('agent-thread-composer'))
        .toHaveTextContent('How many?');
    }
  },
);

const currentPage: AttachmentPart = {
  kind: 'project-file',
  path: 'Calendar.md',
  name: 'Calendar',
  open: true,
};
const seedList: AttachmentPart = {
  kind: 'blob',
  name: 'seeds.txt',
  mimeType: 'text/plain',
  textPayload: true,
  data: 'Beans and peas',
};

test('Edit and resend restores the chosen files without pinning the previous current page', async () => {
  const files: AttachmentPart[] = [
    SHOT,
    seedList,
    { kind: 'file', path: 'garden.txt', name: 'garden.txt' },
    { kind: 'folder', path: 'Plans', name: 'Plans' },
    { kind: 'project-file', path: 'Soil.md', name: 'Soil' },
    { kind: 'path', path: 'map.pdf', name: 'map.pdf', attachmentKind: 'file', sizeBytes: 42 },
  ];
  const info = echoThread({ lastSeq: 1 });
  mountThread(info, [
    { kind: 'user_message', content: 'Check these', attachments: [currentPage, ...files], ts: 1 },
    {
      kind: 'status',
      status: 'error',
      failure: { reason: 'prompt', agentMessage: 'The agent stopped' },
      ts: 2,
    },
  ]);
  await receive({
    op: 'threads',
    threads: [info],
    attachmentCapabilities: {
      pathOnly: true,
      projectFiles: true,
      sendAcknowledgements: true,
      maxFrameBytes: 1024 * 1024,
    },
  });
  await page.getByTestId('agent-thread-restore').click();
  await expect.element(page.getByRole('button', { name: 'Remove shot.png' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Remove seeds.txt' })).toBeVisible();
  await expect.element(page.getByTestId('agent-thread-composer')).toHaveFocus();
  await page.getByTestId('agent-thread-send').click();
  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.attachments).toEqual(files);
  await receive({ op: 'message_accepted', reqId });
});

test('when an earlier message fails on retry, Edit and resend gets its own words and file', async () => {
  const first = { kind: 'user_message', content: 'First', attachments: [SHOT], ts: 1 } as const;
  mountThread(echoThread({ lastSeq: 3 }), [
    first,
    { kind: 'user_message', content: 'Second', attachments: [seedList], ts: 2 },
    { ...first, resendOfSeq: 0, ts: 3 },
    {
      kind: 'status',
      status: 'error',
      failure: { reason: 'prompt', agentMessage: 'The agent stopped' },
      ts: 4,
    },
  ]);
  await page.getByTestId('agent-thread-restore').click();
  expect(page.getByTestId('agent-thread-user-message').element().textContent).toContain('Second');
  await expect.element(page.getByTestId('agent-thread-composer')).toHaveTextContent('First');
  await expect.element(page.getByRole('button', { name: 'Remove shot.png' })).toBeVisible();
});

test('waiting messages with no words show the file names without putting them in the editor', async () => {
  const info = echoThread({ status: 'running', lastSeq: 0 });
  mountThread(info, [{ kind: 'turn_started', ts: 1 }]);
  const disguised = { ...seedList, name: 'invoice\u202egpj.exe' };
  const waiting = { content: '', attachments: [currentPage, SHOT, disguised], ts: 2 };
  await receive({
    op: 'info',
    info: {
      ...info,
      steer: { ...waiting, attachments: [seedList] },
      queue: [{ ...waiting, id: 'q1' }],
    },
  });
  const queued = page.getByTestId('agent-thread-queued');
  await expect.element(queued).toBeVisible();
  expect(queued.element().textContent).toBe('shot.png, invoice\\u202egpj.exe');
  expect(page.getByTestId('agent-thread-steer-pending').element().textContent).toContain(
    'seeds.txt',
  );
  await queued.getByRole('button', { name: 'Edit queued message' }).click();
  await expect.element(page.getByTestId('agent-thread-queued-input')).toHaveValue('');
});

test('a passage question that waits shows its words, and offers no edit that would ask it twice', async () => {
  const events: ThreadEvent[] = [{ kind: 'turn_started', ts: 1 }];
  const info = echoThread({ status: 'running', lastSeq: 0 });
  mountThread(info, events);
  const waiting = { content: '', attachments: [schedule, supplies], ts: 2 };
  const words = { content: 'Compare the dates.', attachments: [schedule], ts: 3 };
  await receive({
    op: 'info',
    info: {
      ...info,
      steer: waiting,
      queue: [
        { ...waiting, id: 'q1' },
        { ...words, id: 'q2' },
      ],
    },
  });
  const steer = page.getByTestId('agent-thread-steer-pending');
  await expect.element(steer).toBeVisible();
  expect(steer.element().textContent).toContain('Which bulbs?\n\nWhich size?');
  const [question, message] = page.getByTestId('agent-thread-queued').elements();
  expect(question?.textContent).toContain('Which bulbs?');
  expect(message?.textContent).toBe('Compare the dates.');
  const edits = page.getByRole('button', { name: 'Edit queued message' }).elements();
  expect(edits.map((edit) => message?.contains(edit))).toEqual([true]);
});

test.for([
  { content: '', box: 'Which bulbs?', attachments: [garden, supplies] },
  { content: 'Compare them.', box: 'Compare them.', attachments: [schedule, supplies] },
])(
  'Edit and resend after a failure brings back "$box" with its passages, once each',
  async ({ content, box, attachments }) => {
    const events: ThreadEvent[] = [
      { kind: 'user_message', content, attachments: [schedule, supplies], ts: 1 },
      {
        kind: 'status',
        status: 'error',
        failure: { reason: 'prompt', agentMessage: 'The agent stopped' },
        ts: 2,
      },
    ];
    mountThread(echoThread({ status: 'ready', lastSeq: 1 }), events);
    await page.getByTestId('agent-thread-restore').click();
    await expect.element(page.getByTestId('agent-thread-composer')).toHaveTextContent(box);
    await page.getByTestId('agent-thread-send').click();
    const reqId = await nextFrame('prompt', 1);
    expect(framesOf('prompt')[0]?.content).toBe(box);
    expect(framesOf('prompt')[0]?.attachments).toEqual(attachments);
    await receive({ op: 'message_accepted', reqId });
  },
);

test('editing separate text leaves each passage question with its passage', async () => {
  const attachments = [schedule, supplies];
  mountAnswered({ attachments });
  await editButton.click();
  expect(field.element().textContent).toBe('explain this to me');
  await expect.element(field).toHaveFocus();
  await field.fill('Make a checklist.');
  await send.click();
  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')).toMatchObject([{ content: 'Make a checklist.', attachments }]);
  await receive({ op: 'message_accepted', reqId });
});

test('a new agent gets only the attachments left in the edit box', async () => {
  mountAnswered({ attachments: [SHOT, seedList, garden] });
  await revise('List the varieties.');

  const removeFile = editor.getByRole('button', { name: 'Remove seeds.txt' });
  await expect.element(editor.getByRole('img', { name: 'shot.png' })).toBeVisible();
  expect(editor.getByText('seeds.txt', { exact: true }).element()).toBeVisible();
  await editor.getByRole('button', { name: 'Remove shot.png' }).click();
  await editor.getByRole('button', { name: 'Remove the passage from Garden' }).click();
  await expect.element(field).toHaveFocus();
  await sendTo('Codex');

  const reqId = await nextFrame('create', 1);
  expect(framesOf('create')[0]?.attachments).toEqual([seedList]);
  await expect.element(removeFile).toBeDisabled();
  await receive({ op: 'created', reqId, info: echoThread({ status: 'spawning' }) });
  await expect.element(editor).not.toBeInTheDocument();
  await expect.element(page.getByRole('img', { name: 'shot.png' })).toBeVisible();
});

test('signing back in restores an edit with just the files left in it', async () => {
  const { info, events } = mountAnswered({ attachments: [SHOT, seedList] });
  await revise('Only');
  await editor.getByRole('button', { name: 'Remove shot.png' }).click();
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('{End} the list');

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      {
        kind: 'status',
        status: 'auth_required',
        failure: {
          reason: 'auth-required',
          authMethods: [{ id: 'login', name: 'Log in' }],
        },
        ts: 3,
      },
    ],
  });
  await expect.element(editor).not.toBeInTheDocument();
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length + 1,
    events: [{ kind: 'status', status: 'ready', ts: 4 }],
  });

  await expect.element(field).toHaveTextContent('Only the list');
  await send.click();
  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.attachments).toEqual([seedList]);
  await receive({ op: 'message_accepted', reqId });
});

test('a revision goes to the same chat with the attachments of its message, which stays as it was', async () => {
  const { info } = mountAnswered({ attachments: [SHOT] });

  await revise('explain this to me, briefly');
  await send.click();

  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]).toMatchObject({
    threadId: info.threadId,
    content: 'explain this to me, briefly',
    attachments: [SHOT],
  });
  await receive({ op: 'message_accepted', reqId });
  await expect.element(editButton).toHaveFocus();
  await expect
    .element(page.getByTestId('agent-thread-user-message'))
    .toHaveTextContent('explain this to me');
  expect(framesOf('create')).toEqual([]);
});

test.each([
  { to: 'Echo', agent: { source: 'custom', id: 'echo' }, setUp: 'only Echo', enabled: [ECHO] },
  {
    to: 'Codex',
    agent: { source: CODEX.source, id: CODEX.id },
    setUp: 'Echo and Codex',
    enabled: [ECHO, CODEX],
  },
])(
  'with $setUp set up, a revision sent to a new chat with $to starts that agent on it once, attachments included, and leaves this chat alone',
  async ({ to, agent, enabled }) => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
    for (const each of enabled) registerAgent(each);
    mountAnswered({ attachments: [SHOT] });

    await revise('try again from scratch');
    await editor.getByRole('button', { name: 'Choose where to send this message' }).click();
    const offered = ['Send in this chat', ...enabled.map(({ name }) => name)];
    for (const name of offered)
      await expect.element(page.getByRole('menuitem', { name, exact: true })).toBeVisible();
    expect(page.getByRole('menuitem').elements()).toHaveLength(offered.length);
    await page.getByRole('menuitem', { name: to, exact: true }).click();

    const reqId = await nextFrame('create', 1);
    expect(framesOf('create')[0]).toMatchObject({
      agent,
      prompt: 'try again from scratch',
      attachments: [SHOT],
    });
    await expect.element(editor.getByRole('status')).toHaveTextContent('Sending…');
    await expect.element(send).toBeDisabled();
    await field.click();
    await userEvent.keyboard('{Enter}');

    await receive({ op: 'created', reqId, info: echoThread({ status: 'spawning' }) });
    await expect.element(editor).not.toBeInTheDocument();
    expect(framesOf('create')).toHaveLength(1);
    expect(framesOf('prompt')).toEqual([]);
    await expect.element(editButton).not.toHaveFocus();
  },
);

test('a revision typed after an earlier one was given up on stays, whether its own send is turned away as too soon or the earlier one arrives', async () => {
  const shown = vi.spyOn(toast, 'show');
  onTestFinished(() => shown.mockRestore());
  mountAnswered();

  await revise('revision A');
  await sendTo('Codex');
  const reqId = await nextFrame('create', 1);
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await revise('revision B');
  await sendTo('Codex');

  await expect
    .poll(() => shown.mock.calls.map(([notice]) => notice.title))
    .toEqual(['Already starting a chat with this agent — try again in a moment.']);
  await expect.element(send).toHaveTextContent('Send');
  await expect.element(field).toHaveTextContent('revision B');

  await receive({ op: 'created', reqId, info: echoThread({ status: 'spawning' }) });
  await expect.element(field).toHaveTextContent('revision B');
  expect(framesOf('create')).toHaveLength(1);
});

test('an agent that stops during an edit leaves the words in place and closes only its own chat as a destination', async () => {
  const { info } = mountAnswered();
  await revise('the agent here crashed, you try');

  await receive({ op: 'info', info: { ...info, status: 'exited' } });

  await expect.element(send).toBeDisabled();
  await expect.element(field).toHaveTextContent('the agent here crashed, you try');
  await editor.getByRole('button', { name: 'Choose where to send this message' }).click();
  await expect
    .element(page.getByRole('menuitem', { name: 'Send in this chat' }))
    .toHaveAttribute('aria-disabled', 'true');
  await page.getByRole('menuitem', { name: 'Codex', exact: true }).click();
  await nextFrame('create', 1);
  expect(framesOf('create')[0]).toMatchObject({ prompt: 'the agent here crashed, you try' });
});

test('a revision of a saved chat that cannot resume stays in the field, and the new chat offered instead does not take it', async () => {
  const events = answered('explain this to me');
  const info = echoThread({
    status: 'exited',
    archived: true,
    resumable: true,
    lastSeq: events.length - 1,
  });
  mountThread(info, events);

  await revise('words that must survive');
  await send.click();
  const reqId = await nextFrame('resume', 1);
  await receive({
    op: 'error',
    code: 'spawn-failed',
    message: 'no agent',
    reqId,
    threadId: info.threadId,
  });

  const fallback = page.getByTestId('agent-thread-resume-fallback-new');
  await expect.element(fallback).toBeVisible();
  await expect.element(field).toHaveTextContent('words that must survive');
  await fallback.click();
  await nextFrame('create', 1);
  expect(framesOf('create')[0]).not.toHaveProperty('prompt');
  await expect.element(field).toHaveTextContent('words that must survive');
});

test('a notice that clears above an open edit leaves the words being typed', async () => {
  const events: ThreadEvent[] = [
    {
      kind: 'status',
      status: 'error',
      failure: { reason: 'connect', agentMessage: 'spawn failed' },
      ts: 1,
    },
    ...answered('explain this to me'),
  ];
  const info = echoThread({ lastSeq: events.length - 1 });
  mountThread(info, events);
  await expect.element(page.getByTestId('agent-thread-notice')).toBeInTheDocument();

  await revise('typed while the notice was still there');
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [{ kind: 'status', status: 'ready', ts: 3 }],
  });

  await expect.element(page.getByTestId('agent-thread-notice')).not.toBeInTheDocument();
  await expect.element(field).toHaveTextContent('typed while the notice was still there');
});

test('a file sent with a message links to the page listed at exactly its path, and to nothing before pages are listed, and a passage shows as its card with its note', async () => {
  const pages = pageListDouble({
    pages: new Set(['intro.md', 'docs/intro.md', 'guides/intro.mdx', 'archive/notes.md']),
  });
  const files = ['docs/intro.md', 'guides/intro.mdx', 'notes.md', 'docs/intro.png'];
  const events = answered('look at these', {
    attachments: [
      ...files.map((path) => ({ kind: 'file', path, name: path }) as const),
      { kind: 'folder', path: 'docs', name: 'docs' },
      {
        kind: 'blob',
        data: 'Plans start at $10.',
        textPayload: true,
        mimeType: 'text/markdown',
        name: 'guides/pricing.md (selection)',
        source: {
          docName: 'guides/pricing.md',
          selection: { kind: 'inline', markdown: 'Plans start at $10.' },
        },
        note: 'Ask <@usr_7km2xp9qa4ls> about [Plan](/notes/plan.md)',
        noteMentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' }],
      },
    ],
  });
  const info = echoThread({ lastSeq: events.length - 1 });
  const links = () =>
    [...threadRoot().querySelectorAll('[data-testid="agent-thread-user-message"] a')].map(
      (link) => [link.textContent, link.getAttribute('href')],
    );

  for (const [value, expected] of [
    [pageListDouble({ loading: true }), []],
    [
      pages,
      [
        ['@docs/intro.md', '#/docs/intro.md'],
        ['@guides/intro.mdx', '#/guides/intro.mdx'],
      ],
    ],
  ] as const) {
    mountThread(info, events, true, (tree) => (
      <PageListContextBridge value={value} listedFilenames={undefined}>
        {tree}
      </PageListContextBridge>
    ));
    await expect.element(page.getByText('@docs', { exact: true })).toBeVisible();
    expect(links()).toEqual(expected);
    await expect
      .element(page.getByRole('button', { name: 'Go to the passage in pricing' }))
      .toHaveAccessibleDescription('Plans start at $10. Ask Dana Scully about Plan');
    resetThreadView();
  }
});

test('Undo after the first keystroke keeps the original passage question', async () => {
  mountAnswered({ content: '', attachments: [schedule] });
  await editButton.click();
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('!');
  expect(field.element().textContent).toBe('Which bulbs?!');
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(field.element().textContent).toBe('Which bulbs?');
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  expect(field.element().textContent).toBe('Which bulbs?!');
});

test('comment-request turn renders shownAs and its passage card, and editing keeps prompt empty while updating the structured request', async () => {
  const commentAttachment: AttachmentPart = {
    kind: 'comment-request',
    name: 'Garden.md',
    threadId: 'cmt_1',
    docPath: 'Garden.md',
    docTitle: 'Garden',
    docLink: null,
    request: { author: 'Alice', body: 'Check @/etc/passwd and $123' },
    earlier: [],
    passage: { kind: 'current', text: 'Plant the bulbs near $HOME.' },
  };
  const { info } = mountAnswered({
    content: '',
    shownAs: 'Check @/etc/passwd and $123',
    attachments: [commentAttachment],
  });
  await receive({
    op: 'threads',
    threads: [info],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1_048_576, commentRequests: true },
  });

  await expect.element(page.getByText('Check @/etc/passwd and $123')).toBeVisible();
  await expect
    .element(page.getByRole('button', { name: 'Go to the passage in Garden' }))
    .toBeVisible();

  await revise('Update @/etc/passwd and $123');
  await send.click();
  await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]).toMatchObject({
    content: '',
    shownAs: 'Update @/etc/passwd and $123',
    attachments: [
      {
        ...commentAttachment,
        request: { author: 'Alice', body: 'Update @/etc/passwd and $123' },
      },
    ],
  });
});

test('comment-request turn edited and sent to another agent keeps prompt empty, shows doc chip without passage, and falls back when host lacks commentRequests', async () => {
  const commentAttachment: AttachmentPart = {
    kind: 'comment-request',
    name: 'Garden.md',
    threadId: 'cmt_2',
    docPath: 'Garden.md',
    docTitle: 'Garden',
    docLink: null,
    request: { author: 'Alice', body: 'Inspect @/etc/passwd and $123' },
    earlier: [],
    passage: { kind: 'none' },
  };
  const { info } = mountAnswered({
    content: '',
    shownAs: 'Inspect @/etc/passwd and $123',
    attachments: [commentAttachment],
  });
  await receive({
    op: 'threads',
    threads: [info],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1_048_576, commentRequests: true },
  });

  await expect.element(page.getByText('Garden', { exact: true })).toBeVisible();
  await revise('Inspect @/etc/passwd and $123 closely');
  await sendTo('Codex');
  await nextFrame('create', 1);
  expect(framesOf('create')[0]).toMatchObject({
    prompt: '',
    titleHint: 'Inspect @/etc/passwd and $123 closely',
    attachments: [
      {
        ...commentAttachment,
        request: { author: 'Alice', body: 'Inspect @/etc/passwd and $123 closely' },
      },
    ],
  });
});

test('comment-request turn falls back to inline comment prompt when the host does not advertise commentRequests', async () => {
  const commentAttachment: AttachmentPart = {
    kind: 'comment-request',
    name: 'Garden.md',
    threadId: 'cmt_3',
    docPath: 'Garden.md',
    docTitle: 'Garden',
    docLink: null,
    request: { author: 'Alice', body: 'Inspect @/etc/passwd and $123' },
    earlier: [],
    passage: { kind: 'none' },
  };
  const { info } = mountAnswered({
    content: '',
    shownAs: 'Inspect @/etc/passwd and $123',
    attachments: [commentAttachment],
  });
  await receive({
    op: 'threads',
    threads: [info],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1_048_576 },
  });

  await revise('Fallback check');
  await send.click();
  await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.content).toContain('Alice asked you in a comment on "Garden":');
  expect(framesOf('prompt')[0]?.content).toContain('> Fallback check');
  expect(framesOf('prompt')[0]?.attachments).toBeUndefined();
});
