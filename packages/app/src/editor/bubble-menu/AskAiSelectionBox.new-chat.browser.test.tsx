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
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { playAnimationsAtTheirOwnSpeed } from '../../../tests/foundation/animation-speed';
import { framesPassed } from '../../../tests/foundation/controlled-time.test-helper';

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
    delete window.__OK_EDITOR_MODE__;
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

async function selectPassage(passage: string) {
  await expect
    .poll(() => {
      const editor = getVisibleEditorForDoc('note.md');
      const from = editor?.$pos(1).node.textContent === passage ? 1 : PASSAGE.length + 3;
      return editor?.commands.setTextSelection({ from, to: from + passage.length });
    })
    .toBe(true);
  getVisibleEditorForDoc('note.md')?.commands.focus();
}

async function askAbout(passage: string, question: string) {
  await selectPassage(passage);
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

test('asking by the shortcut takes the first input and Escape restores the selected text', async () => {
  playAnimationsAtTheirOwnSpeed();
  await openNote([]);
  await selectPassage(PASSAGE);
  await expect.poll(() => getVisibleEditorForDoc('note.md')?.view.hasFocus()).toBe(true);

  emitLocalMenuAction('toggle-agent-panel');
  await cdp().send('Input.imeSetComposition', { text: 'はな', selectionStart: 2, selectionEnd: 2 });
  await cdp().send('Input.insertText', { text: '花' });
  await expect
    .element(page.getByRole('textbox', { name: 'Ask about this passage' }))
    .toHaveTextContent('花');
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => getVisibleEditorForDoc('note.md')?.view.hasFocus()).toBe(true);
  expect(window.getSelection()?.toString()).toBe(PASSAGE);
});

test('a question asked again before the next frame goes on where it was, and leaves the keyboard to its buttons', async ({
  signal,
}) => {
  await openNote([]);
  await selectPassage(PASSAGE);
  await expect.poll(() => getVisibleEditorForDoc('note.md')?.view.hasFocus()).toBe(true);
  emitLocalMenuAction('toggle-agent-panel');
  const question = page.getByRole('textbox', { name: 'Ask about this passage' });
  await expect.element(question).toHaveFocus();
  await userEvent.keyboard('Why');

  question
    .element()
    .dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  await Promise.resolve();
  expect(question.query()).toBeNull();
  emitLocalMenuAction('toggle-agent-panel');
  await framesPassed(signal);
  await userEvent.keyboard(' here?');

  await expect.element(question).toHaveTextContent('Why here?');
  expect(getVisibleEditorForDoc('note.md')?.state.doc.firstChild?.textContent).toBe(PASSAGE);

  await userEvent.keyboard('{Escape}');
  await expect.poll(() => getVisibleEditorForDoc('note.md')?.view.hasFocus()).toBe(true);
  emitLocalMenuAction('toggle-agent-panel');
  const emoji = page.getByTestId('ask-ai-box').getByRole('button', { name: 'Emoji' });
  emoji.element().focus();
  await framesPassed(signal);
  await expect.element(emoji).toHaveFocus();
});

test.for([
  { chat: 'the open chat', threads: [CHAT] },
  { chat: 'a new chat', threads: [] },
])(
  'a click back into the question from the menu goes on writing it, and after Add to draft the next word goes to $chat and leaves the passage',
  async ({ threads }, { signal }) => {
    await openNote(threads);
    await selectPassage(PASSAGE);
    await expect.poll(() => getVisibleEditorForDoc('note.md')?.view.hasFocus()).toBe(true);
    emitLocalMenuAction('toggle-agent-panel');
    await userEvent.keyboard('Why');
    const menuButton = page.getByRole('button', { name: 'More send options' });
    const menu = page.getByRole('menu', { name: 'Send options' });
    await menuButton.click();
    await expect.element(menu).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(menuButton).toHaveFocus();

    const question = page.getByRole('textbox', { name: 'Ask about this passage' });
    await menuButton.click();
    await expect.element(menu).toBeVisible();
    await framesPassed(signal);
    await question.click();
    await expect.element(menu).not.toBeInTheDocument();
    await framesPassed(signal);
    await userEvent.keyboard(' here');
    await expect.element(question).toHaveTextContent('Why here');

    await menuButton.click();
    await page.getByRole('menuitem', { name: /^Add to draft/ }).click();

    const composer = agentPanel.getByTestId('agent-thread-composer');
    await expect
      .element(agentPanel.getByTestId('agent-thread-pending-passage'))
      .toMatchTextContent(PASSAGE);
    await expect.element(composer).toHaveFocus();
    await userEvent.keyboard('later');
    await expect.element(composer).toHaveTextContent('later');
    expect(getVisibleEditorForDoc('note.md')?.state.doc.firstChild?.textContent).toBe(PASSAGE);
  },
);

test.each([
  { chat: 'the chat of a closed panel', threads: [CHAT] },
  { chat: 'a new chat', threads: [] },
])(
  'typing right after asking from Markdown leaves the selected text, and $chat takes the keyboard',
  async ({ threads }) => {
    const { messages } = await openNote(threads);
    if (threads.length > 0) await agentPanelButton.click();
    await expect.element(agentPanelButton).toHaveAttribute('aria-pressed', 'false');
    await page.getByRole('button', { name: 'Markdown editor' }).click();
    const source = page.getByRole('textbox', { name: 'Markdown source' });
    await source.getByText(PASSAGE).click();
    await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');

    emitLocalMenuAction('toggle-agent-panel');
    const input = agentPanel.getByTestId('agent-thread-composer').element();
    expect(input).toHaveFocus();
    await userEvent.keyboard('why violet');
    expect(input).toHaveTextContent('why violet');

    await expect.element(agentPanel.getByTestId('agent-thread-composer')).toHaveFocus();
    await expect
      .element(agentPanel.getByTestId('agent-thread-pending-passage'))
      .toMatchTextContent(PASSAGE);
    await expect.element(source).toHaveTextContent(`${PASSAGE}${NEXT_PASSAGE}`);
    await expect.element(agentPanel.getByTestId('agent-thread-send')).toBeEnabled();
    expect(messages()).toHaveLength(threads.length === 0 ? 1 : 0);
    expect(input).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect
      .poll(() => messages().filter((frame) => frame.op === 'prompt'))
      .toMatchObject([
        {
          threadId: THREAD_ID,
          content: 'why violet',
          attachments: expect.arrayContaining([expect.objectContaining({ data: PASSAGE })]),
        },
      ]);
  },
);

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
