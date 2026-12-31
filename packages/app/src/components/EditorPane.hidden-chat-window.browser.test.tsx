import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { brainThreadServer } from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import { requestOpenAgentChat } from '@/comments/open-agent-chat';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { currentRoute } from '@/lib/app-route';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { pageBrainKey } from '@/lib/storage-scope';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';
import {
  observePaneFrames,
  openPaneDocument,
  paneButton,
  paneUnit,
} from './pane-window.test-helper';

const AGENT = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;
const WIDE = { width: 1600, height: 900 };
const NARROW = { width: 767, height: 800 };

const NEW_CHAT = '{ControlOrMeta>}{Shift>}j{/Shift}{/ControlOrMeta}';

const openChat: ThreadInfo = {
  threadId: 'open-chat',
  agent: AGENT,
  title: 'Weekly notes',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  archived: false,
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

async function openWindowWithHiddenChat(
  options: Pick<Partial<BrainWindowOptions>, 'documents' | 'answerRequest'> = {},
) {
  registerAgent(AGENT);
  let started = 0;
  const server = brainThreadServer({
    threads: [openChat],
    maxThreads: 8,
    createThread: () => {
      started += 1;
      return {
        ...openChat,
        threadId: `new-chat-${started}`,
        title: `New chat ${started}`,
        createdAt: 1 + started,
      };
    },
  });
  await openBrainWindow({
    documents: ['note.md'],
    ...options,
    viewport: WIDE,
    threadServer: server,
  });
  await openPaneDocument();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneUnit('agents')).not.toBeVisible();
  return server;
}

const shownBrain = () => pageBrainKey() ?? expect.unreachable('the window shows a brain');

const tabs = () => page.getByRole('tablist', { name: 'Agent chats' }).getByRole('tab');

test('the new chat shortcut shows the hidden panel in step with its button, and each press adds one chat beside the open ones', async () => {
  const server = await openWindowWithHiddenChat();
  const frames = observePaneFrames(['agents']);
  await frames.ready;
  const modifier = primaryModifierKey();

  for (const started of [1, 2]) {
    await userEvent.keyboard(`{${modifier}>}{Shift>}j{/Shift}{/${modifier}}`);

    await expect
      .element(tabs().filter({ hasText: `New chat ${started}` }))
      .toHaveAttribute('aria-selected', 'true');
    await expect.element(paneUnit('agents')).toBeVisible();
    await expect.element(tabs().filter({ hasText: 'Weekly notes' })).toBeVisible();
    await expect.element(tabs()).toHaveLength(1 + started);
    expect(server.received().filter(({ op }) => op === 'create')).toHaveLength(started);
  }
  await frames.assertAgreement();
});

test('a chat left for the editor in a narrow window streams on, reads as new activity until it is shown, and keeps its draft and file', async () => {
  const server = await openWindowWithHiddenChat();
  await page.viewport(NARROW.width, NARROW.height);
  const says = (text: string) =>
    server.emit(openChat.threadId, {
      kind: 'session_update',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      ts: 2,
    });
  await paneButton('Agents').click();
  const tab = tabs().filter({ hasText: 'Weekly notes' });
  const chat = page.getByRole('tabpanel', { name: /^Weekly notes\b/ });
  const composer = chat.getByRole('textbox', { name: 'Message Claude' });
  await composer.click();
  await userEvent.keyboard('Start the response{Enter}');
  await expect.poll(() => server.received().filter(({ op }) => op === 'prompt')).toHaveLength(1);
  server.push({ op: 'info', info: { ...openChat, status: 'running', lastActivityAt: 2 } });
  says('Streaming');
  await expect.element(chat.getByText('Streaming')).toBeVisible();
  await expect.element(tab).toMatchTextContent('Working');

  await composer.click();
  await userEvent.keyboard('Draft survives the stream');
  const files = new DataTransfer();
  files.items.add(new File(['Pending context'], 'staged-note.txt', { type: 'text/plain' }));
  composer
    .element()
    .dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: files }),
    );
  const stagedFile = chat.getByRole('button', { name: 'Remove staged-note.txt' });
  await expect.element(stagedFile).toBeVisible();
  const editor = composer.element();

  await paneButton('Editor').click();
  await expect.element(paneUnit('editor')).toBeVisible();
  await expect.element(paneUnit('agents')).not.toBeVisible();
  expect(paneUnit('agents').inert).toBe(true);
  says(' and completed while hidden');
  server.push({ op: 'info', info: { ...openChat, status: 'ready', lastActivityAt: 3 } });
  const hiddenTab = () => document.querySelector(`[data-tab-id="${openChat.threadId}"]`);
  await expect.poll(() => hiddenTab()?.textContent).toContain('new activity');

  await paneButton('Agents').click();
  await expect.element(chat.getByText('Streaming and completed while hidden')).toBeVisible();
  await expect.element(tab).not.toMatchTextContent('new activity');
  expect(composer.element()).toBe(editor);
  expect(editor.textContent).toBe('Draft survives the stream');
  await expect.element(stagedFile).toBeVisible();

  await chat.getByText('Streaming and completed while hidden').click();
  await expect.element(composer).not.toHaveFocus();
  await page.viewport(WIDE.width, WIDE.height);
  await expect.element(paneUnit('agents')).not.toBeVisible();
  await page.viewport(NARROW.width, NARROW.height);
  await expect.element(composer).toBeVisible();
  expect(composer.element().textContent).toBe('Draft survives the stream');
  await expect.element(stagedFile).toBeVisible();
});

test('a chat keeps the word being composed when a narrow window widens and narrows again', async ({
  signal,
}) => {
  await openWindowWithHiddenChat();
  await page.viewport(NARROW.width, NARROW.height);
  await expect.element(paneButton('Editor')).toBeVisible();
  await paneButton('Agents').click();
  const composer = page.getByRole('textbox', { name: 'Message Claude' });
  await composer.click();
  await userEvent.keyboard('Write ');
  await cdp().send('Input.imeSetComposition', { text: 'は', selectionStart: 1, selectionEnd: 1 });
  await expect.element(composer).toHaveTextContent('Write は');

  await page.viewport(844, 390);
  await expect.element(paneUnit('editor')).toBeVisible();
  await expect.element(paneUnit('agents')).toBeVisible();
  await framesPassed(signal);
  await cdp().send('Input.insertText', { text: '花' });
  await page.viewport(NARROW.width, NARROW.height);
  await expect.element(paneButton('Editor')).toBeVisible();
  await userEvent.keyboard(' here');
  await expect.element(composer).toHaveTextContent('Write 花 here');
});

test.each<{ asked: string; besideChat?: boolean; ask: () => Promise<void> }>([
  { asked: 'the open chat', ask: async () => emitLocalMenuAction('toggle-agent-panel') },
  {
    asked: 'a chat opened from its notification',
    besideChat: true,
    ask: async () => requestOpenAgentChat(openChat.threadId, shownBrain()),
  },
  { asked: 'a new chat', ask: () => userEvent.keyboard(NEW_CHAT) },
  {
    asked: 'a new chat about its marked text',
    ask: () => userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${NEW_CHAT}`),
  },
])(
  '$asked takes the keyboard while the page just made is still being saved',
  async ({ besideChat = false, ask }) => {
    const saved = Promise.withResolvers<Response>();
    onTestFinished(() => saved.resolve(Response.error()));
    await openWindowWithHiddenChat({
      answerRequest: ({ pathname }, { method }) =>
        method === 'POST' && pathname.endsWith('/documents') ? saved.promise : undefined,
    });
    if (besideChat) await paneButton('Agents').click();
    emitLocalMenuAction('new-doc');
    await page.getByRole('navigation', { name: 'File sidebar' }).getByRole('textbox').fill('plan');
    await userEvent.keyboard('{Enter}');
    await expect.poll(currentRoute).toMatch(/plan\.md/);
    const text = page.getByRole('textbox', { name: 'Page content' });
    await expect.element(text).toHaveFocus();
    await userEvent.keyboard('Plan');

    await ask();

    const composer = page.getByRole('textbox', { name: 'Message Claude' });
    await expect.element(composer).toHaveFocus();
    await userEvent.keyboard('What is next?');
    await expect.element(composer).toHaveTextContent('What is next?');
    await expect.element(text).toHaveTextContent('Plan');
  },
);

test('a page opened from the search window leaves the keyboard in the message one was writing', async () => {
  await openWindowWithHiddenChat({
    documents: ['note.md', 'plan.md'],
    answerRequest: ({ pathname }) =>
      pathname.endsWith('/search')
        ? Response.json({ items: [{ kind: 'document', path: 'plan.md', title: 'Plan' }] })
        : undefined,
  });
  await paneButton('Agents').click();
  const composer = page.getByRole('textbox', { name: 'Message Claude' });
  await composer.click();
  await userEvent.keyboard('Compare with ');

  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  const search = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await expect.element(search.getByRole('combobox')).toHaveFocus();
  await userEvent.keyboard('plan');
  await expect
    .element(search.getByTestId('command-palette-nav-file-plan.md'))
    .toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Enter}');
  await expect.element(search).not.toBeInTheDocument();
  await expect.poll(currentRoute).toMatch(/plan\.md/);

  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard('this plan');
  expect(composer.element().textContent).toBe('Compare with this plan');
});

test.each([
  { back: 'opening chat', leaveAndReturn: async () => {} },
  {
    back: 'closing Search with Escape',
    leaveAndReturn: async () => {
      await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
      const search = page.getByRole('dialog', { name: 'Workspace Command Palette' });
      await expect.element(search.getByRole('combobox')).toHaveFocus();
      await userEvent.keyboard('{Escape}');
      await expect.element(search).not.toBeInTheDocument();
    },
  },
  {
    back: 'a visit to its buttons',
    leaveAndReturn: async () => {
      const box = document.activeElement;
      await userEvent.tab();
      expect(document.activeElement).not.toBe(box);
      await userEvent.tab({ shift: true });
    },
  },
  {
    back: 'the whole window lost the keyboard to another one',
    leaveAndReturn: async () => {
      document.activeElement?.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    },
  },
])(
  'after $back, a message goes on beside the page when a narrow window widens, until chat is closed',
  async ({ leaveAndReturn }) => {
    await openWindowWithHiddenChat();
    await page.viewport(NARROW.width, NARROW.height);
    await paneButton('Agents').click();
    const composer = page.getByRole('textbox', { name: 'Message Claude' });
    await expect.element(composer).toHaveFocus();
    await leaveAndReturn();
    await expect.element(composer).toHaveFocus();

    await page.viewport(WIDE.width, WIDE.height);
    await expect.element(paneUnit('editor')).toBeVisible();
    await userEvent.keyboard('Send today');
    expect(composer.element()).toHaveTextContent('Send today');
    await paneButton('Agents').click();
    await expect.element(paneUnit('agents')).not.toBeVisible();
  },
);
