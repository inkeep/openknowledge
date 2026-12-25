import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { assert, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import {
  type BrainThreadServerOptions,
  brainThreadServer,
} from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import { openBrainWindow } from '@/components/brain-window.test-helper';
import { getVisibleEditorForDoc } from '@/editor/active-editor';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';

const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;
const PASSAGE = 'The quick brown fox jumps over the lazy dog.';
const NEXT_PASSAGE = 'Pack my box with five dozen liquor jugs.';
const NOTE = 'What does this sentence show?';
const THREAD_ID = 'chat-from-passage';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

function draftedPassages(): string[] {
  const key = Object.keys(localStorage).find(
    (name) => name.includes('agent-chat-drafts-v1') && name.endsWith(THREAD_ID),
  );
  const draft: { passages?: { data: string }[] } = JSON.parse(
    (key === undefined ? null : localStorage.getItem(key)) ?? '{}',
  );
  return (draft.passages ?? []).map((passage) => passage.data);
}

const CHAT: ThreadInfo = {
  threadId: THREAD_ID,
  agent: CLAUDE,
  title: CLAUDE.name,
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  archived: false,
};

const agentPanel = page.getByRole('region', { name: 'Agent panel', exact: true });
const agentPanelButton = page.getByTestId('header-pane-button-agents');

async function openNote(
  threads: readonly ThreadInfo[],
  answers: Partial<BrainThreadServerOptions> = {},
) {
  registerAgent(CLAUDE);
  const server = brainThreadServer({
    threads,
    maxThreads: 8,
    createThread: () => CHAT,
    ...answers,
  });
  await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note.md'],
    documentText: () => `${PASSAGE}\n\n${NEXT_PASSAGE}`,
    threadServer: server,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).dblClick();
  await expect.element(page.getByText(PASSAGE, { exact: true })).toBeVisible();
  if (threads.length > 0) {
    await agentPanelButton.click();
    await expect.element(agentPanel.getByTestId('agent-thread-composer')).toBeVisible();
  }
  return {
    server,
    messages: () => server.received().filter(({ op }) => op === 'create' || op === 'prompt'),
  };
}

async function askAbout(passage: string, question: string) {
  await expect
    .poll(() => {
      const editor = getVisibleEditorForDoc('note.md');
      const from = editor?.$pos(1).node.textContent === passage ? 1 : PASSAGE.length + 3;
      return editor?.commands.setTextSelection({ from, to: from + passage.length });
    })
    .toBe(true);
  getVisibleEditorForDoc('note.md')?.commands.focus();
  await page.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect.element(page.getByRole('textbox', { name: 'Ask about this passage' })).toHaveFocus();
  await cdp().send('Input.insertText', { text: question });
}

async function askAboutThePassage(threads: readonly ThreadInfo[], question: string) {
  const { messages } = await openNote(threads);
  await expect
    .element(agentPanelButton)
    .toHaveAttribute('aria-pressed', String(threads.length > 0));
  await askAbout(PASSAGE, question);
  return { messages };
}

test('a passage added to the draft with no chat open starts one chat holding it once, unsent', async () => {
  const { messages } = await askAboutThePassage([], NOTE);
  await userEvent.keyboard('{Alt>}{Enter}{/Alt}');

  const cards = agentPanel.getByTestId('agent-thread-pending-passage');
  await expect.element(cards.first()).toMatchTextContent(NOTE);
  await expect.poll(draftedPassages).toEqual([PASSAGE]);
  await expect.element(cards).toHaveLength(1);
  const sent = messages();
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toHaveProperty('prompt');
});

describe('a question longer than the note of a card', () => {
  const LONG = `${'Check every word of this. '.repeat(200)}At the end say BANANA`;
  const cardWithoutNote = expect.objectContaining({ kind: 'blob', data: PASSAGE });

  test.each([
    { chat: 'the open chat', threads: [CHAT], frame: 'prompt', field: 'content' },
    { chat: 'a new chat', threads: [], frame: 'create', field: 'prompt' },
  ])('is sent whole to $chat, with the passage beside it', async ({ threads, frame, field }) => {
    const { messages } = await askAboutThePassage(threads, LONG);

    await userEvent.keyboard('{Enter}');

    await expect
      .poll(messages)
      .toEqual([
        expect.objectContaining({ op: frame, [field]: LONG, attachments: [cardWithoutNote] }),
      ]);
    expect(messages()).not.toMatchObject([{ attachments: [{ note: expect.anything() }] }]);
  });

  test.each([
    { chat: 'the open chat', threads: [CHAT] },
    { chat: 'a new chat', threads: [] },
  ])('is added whole to the draft of $chat, with the passage beside it', async ({ threads }) => {
    await askAboutThePassage(threads, LONG);

    await userEvent.keyboard('{Alt>}{Enter}{/Alt}');

    const passage = agentPanel.getByTestId('agent-thread-pending-passage');
    await expect.element(passage).toMatchTextContent(PASSAGE);
    await expect.element(agentPanel.getByTestId('agent-thread-composer')).toHaveTextContent(LONG);
  });

  test.each([
    { meanwhile: 'the first one is still on its way', status: 'ready' },
    { meanwhile: 'the agent waits for a sign-in', status: 'auth_required' },
  ] as const)(
    'goes out with its own passage when it is asked while $meanwhile',
    async ({ status }) => {
      const { server, messages } = await openNote([{ ...CHAT, status }], {
        attachmentCapabilities: {
          pathOnly: true,
          projectFiles: true,
          sendAcknowledgements: true,
          maxFrameBytes: 1_048_576,
        },
        leavesPromptsUnanswered: true,
      });
      const next = `${LONG} NEXT`;

      await askAbout(PASSAGE, LONG);
      await userEvent.keyboard('{Enter}');
      if (status === 'ready') await expect.poll(messages).toHaveLength(1);
      else await expect.element(agentPanel.getByTestId('agent-thread-send-held')).toBeVisible();
      await askAbout(NEXT_PASSAGE, next);
      await userEvent.keyboard('{Enter}');
      await expect
        .element(agentPanel.getByTestId('agent-thread-pending-passage').last())
        .toMatchTextContent(NEXT_PASSAGE);

      server.push({ op: 'info', info: CHAT });
      await expect.poll(messages).toHaveLength(1);
      const [first] = messages();
      assert(first?.op === 'prompt' && first.reqId !== undefined);
      server.push({ op: 'message_accepted', reqId: first.reqId });

      const openPage = expect.objectContaining({ kind: 'project-file', open: true });
      await expect.poll(messages).toEqual([
        expect.objectContaining({
          content: LONG,
          attachments: [openPage, expect.objectContaining({ data: PASSAGE })],
        }),
        expect.objectContaining({
          content: next,
          attachments: [openPage, expect.objectContaining({ data: NEXT_PASSAGE })],
        }),
      ]);
    },
  );
});
