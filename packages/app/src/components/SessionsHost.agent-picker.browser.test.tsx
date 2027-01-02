import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { recordChatSpeech } from '@/components/acp/chat-speech.test-helper';
import {
  connectThreads,
  dropThreadSocket,
  framesOf,
  nextFrame,
  openThreadSocket,
  receive,
  resetThreadView,
} from '@/components/acp/thread-view-socket.test-helper';
import { requestPreferredSession } from '@/components/handoff/preferred-session-events';
import { requestActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { SessionsHost } from '@/components/SessionsHost';
import { BaseToaster } from '@/components/ui/base-toast';
import { composerDocOf } from '@/editor/composer-mention/composer-doc';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { type ChatLaunches, createChatLaunches } from '@/lib/acp/chat-launch';
import { passageAttachment } from '@/lib/acp/passage-attachment';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { resetStagedThreadDrafts } from '@/lib/acp/thread-draft-staging';
import {
  loadStoredDraftFiles,
  loadStoredThreadDraft,
  saveStoredThreadDraft,
  threadDraftPlace,
} from '@/lib/acp/thread-draft-storage';
import { getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { setAdvertisedServerCapabilities } from '@/lib/server-capabilities-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', () => {
  const context = () => ({
    systemProvider: null,
    activePath: null,
    activeTarget: { kind: 'doc', target: 'notes/plan.md', documentPath: 'notes/plan.md' },
  });
  return { useDocumentContext: context, useOptionalDocumentContext: context };
});

const ATLAS = { source: 'custom', id: 'atlas', name: 'Atlas' } as const;
const BOREALIS = { source: 'custom', id: 'borealis', name: 'Borealis' } as const;
const DRAFT = 'Keep this draft';
const FILE_NAME = 'meeting-notes.txt';

const attachmentCapabilities = {
  pathOnly: true,
  maxFrameBytes: 1024 * 1024,
  submissionScope: 'this-host',
  repeatRefusedAfterDelete: true,
};

const MODEL_AND_EFFORT: ThreadInfo['configOptions'] = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'opus',
    options: [
      { value: 'opus', name: 'Opus' },
      { value: 'haiku', name: 'Haiku' },
    ],
  },
  {
    id: 'effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'high', name: 'High' },
    ],
  },
];

function chat(threadId: string, overrides: Partial<ThreadInfo> = {}): ThreadInfo {
  return {
    threadId,
    agent: ATLAS,
    title: 'First chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    modes: null,
    configOptions: MODEL_AND_EFFORT,
    ...overrides,
  };
}

function AgentsPanel({ chatLaunches }: { chatLaunches?: ChatLaunches }) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(true);
  return (
    <>
      <BaseToaster />
      <input aria-label="Ask AI" />
      <div ref={setContainer} className="flex h-[40rem] w-[40rem] flex-col" />
      <SessionsHost
        surface="agents-panel"
        bridge={null}
        visible={visible}
        agentsVisibilityRestoreSettled
        chatLaunches={chatLaunches}
        onVisibleChange={setVisible}
        installedClis={{}}
        container={container}
        isShowing={visible && container !== null}
        onRequestEditorFocus={() => {}}
      />
    </>
  );
}

async function openPanelWith(info: ThreadInfo, events: readonly ThreadEvent[] = []) {
  connectThreads([info]);
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events });
  const { unmount } = renderWithI18n(<AgentsPanel />);
  onTestFinished(unmount);
  await expect.element(messageTo(info.agent.name)).toBeVisible();
}

function messageTo(agentName: string) {
  return page.getByRole('textbox', { name: `Message ${agentName}` });
}

const tabs = page.getByRole('tab');
const settings = page.getByRole('button', { name: /^Agent settings/ });
const settingsMenu = page.getByTestId('agent-thread-settings-popover');
const agentRow = settingsMenu.getByTestId('agent-thread-agent-picker');
const agentMenu = page.getByTestId('agent-thread-agent-menu');
const attachedFile = page.getByTestId('agent-thread-pending-images').getByTitle(FILE_NAME);
const agentChoice = (name: string) => agentMenu.getByRole('menuitemradio', { name });

async function openAgentMenu(): Promise<void> {
  await settings.click();
  await agentRow.click();
  await expect.element(agentMenu).toBeVisible();
}

function holdFileRead(): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  const read = Blob.prototype.arrayBuffer;
  const held = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(async function heldRead(
    this: Blob,
  ) {
    await promise;
    return read.call(this);
  });
  onTestFinished(() => {
    resolve();
    held.mockRestore();
  });
  return resolve;
}

function dragFile(kind: 'dragover' | 'drop', target: Element): DragEvent {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['meeting notes'], FILE_NAME, { type: 'text/plain' }));
  const event = new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer });
  target.dispatchEvent(event);
  return event;
}

function dropFileOnChat(): void {
  dragFile('drop', messageTo(ATLAS.name).element());
}

const besideTheBox = () =>
  page.getByRole('tabpanel').getByTestId('agent-thread-composer-region').element();
const newChat = page.getByRole('button', { name: 'New chat', exact: true });
const send = page.getByRole('button', { name: 'Send', exact: true });
const selectedTab = page.getByRole('tab', { selected: true });
const passages = page.getByTestId('agent-thread-pending-passage');

function askAbout(markdown: string, line = 3): void {
  requestActiveTerminalInput(markdown, {
    target: 'agents',
    fromMarkdown: true,
    passage: passageAttachment({
      surface: 'source',
      documentPath: 'notes/plan.md',
      markdown,
      charLen: markdown.length,
      lineCount: 1,
      sourceLineStart: line,
      sourceLineEnd: line,
    }),
  });
}

beforeEach(() => {
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  registerAgent(BOREALIS);
  registerAgent(ATLAS);
});

afterEach(() => {
  toast.clearAll();
  resetThreadView();
  resetStagedThreadDrafts();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

function enterDeviceBrain() {
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4310',
    name: 'Atlas',
    folder: null,
  });
  onTestFinished(() => switchBrainScope({ brainPath: null }));
}

test('a draft left in a missing chat waits for the next untouched editor', async () => {
  enterDeviceBrain();
  await openPanelWith(chat('first'));
  const abandoned = threadDraftPlace('missing', getShownBrain()) ?? expect.unreachable();
  const old = composerDocOf('Save for next week');
  expect(saveStoredThreadDraft(abandoned, old, { leftInUnsentChat: true })).toBe(true);
  const start = page.getByRole('button', { name: 'New chat', exact: true });
  const create = async (attempt: number) => {
    const reqId = await nextFrame('create', attempt);
    await receive({
      op: 'created',
      reqId,
      info: chat(`chat-${attempt}`, { agent: ATLAS, createdAt: attempt + 1 }),
    });
  };
  await start.click();
  await userEvent.keyboard('Send today');
  await create(1);
  await expect.element(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => framesOf('prompt'))
    .toMatchObject([{ threadId: 'chat-1', content: 'Send today' }]);
  expect(loadStoredThreadDraft(abandoned)?.doc).toEqual(old);

  await start.click();
  await userEvent.keyboard('a{Backspace}');
  await create(2);
  await expect.element(settings).toBeVisible();
  expect(messageTo('Atlas').element().textContent).toBe('');
  expect(loadStoredThreadDraft(abandoned)?.doc).toEqual(old);

  await start.click();
  await create(3);
  await expect.element(messageTo('Atlas')).toHaveTextContent('Save for next week');
  await expect.element(send).toBeEnabled();
  expect(loadStoredThreadDraft(abandoned)).toBeNull();
});

test('New chat keeps the same editor through refusals, an early listing and confirmation', async () => {
  const first = chat('first');
  await openPanelWith(first);
  const start = page.getByRole('button', { name: 'New chat', exact: true });
  await start.click();
  await userEvent.keyboard('blue sky{ArrowLeft}{ArrowLeft}{ArrowLeft}');
  const input = page.getByRole('tabpanel').getByRole('textbox').element();
  expect(input).toHaveFocus();
  expect(input).toHaveTextContent('blue sky');
  await start.click();
  await userEvent.keyboard('{Enter}');
  expect(framesOf('prompt')).toHaveLength(0);
  for (const attempt of [1, 2]) {
    const reqId = await nextFrame('create', attempt);
    await receive({ op: 'error', code: 'capacity', message: 'Full', reqId });
    const retry = page.getByRole('button', { name: 'Try again' });
    await expect.element(retry).toBeVisible();
    await expect.element(page.getByRole('tabpanel').getByRole('alert')).toHaveTextContent('Full');
    expect(input).toHaveFocus();
    await retry.click();
    expect(input).toHaveFocus();
  }
  const reqId = await nextFrame('create', 3);
  const info = chat('next', { agent: ATLAS, createdAt: 2 });
  await receive({ op: 'threads', threads: [first, info] });
  expect(tabs.elements()).toHaveLength(2);
  const elsewhere = chat('elsewhere', { agent: BOREALIS, createdAt: 3 });
  await receive({ op: 'threads', threads: [first, info, elsewhere] });
  expect(tabs.elements()).toHaveLength(3);
  expect(input).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(framesOf('prompt')).toHaveLength(0);
  await cdp().send('Input.imeSetComposition', { text: 'はな', selectionStart: 2, selectionEnd: 2 });
  await receive({ op: 'created', reqId, info });
  await expect.element(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  expect(input.textContent).toBe('blue はなsky');
  await cdp().send('Input.insertText', { text: '花' });
  expect(input).toHaveFocus();
  expect(input.textContent).toBe('blue 花sky');
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => framesOf('prompt'))
    .toMatchObject([{ threadId: 'next', content: 'blue 花sky' }]);
});

test('the first chat of an empty panel takes the words typed while it opens, and New chat starts no second one', async () => {
  connectThreads([]);
  onTestFinished(renderWithI18n(<AgentsPanel />).unmount);
  const panel = page.getByRole('tabpanel');
  await expect.element(panel.getByRole('textbox')).toHaveFocus();
  await expect.element(panel.getByText('Starting the agent…')).toBeVisible();
  await userEvent.keyboard('Which plants');
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await userEvent.keyboard(' bloom');
  const reqId = await nextFrame('create', 1);
  await receive({ op: 'created', reqId, info: chat('first') });
  await expect.element(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => framesOf('prompt'))
    .toMatchObject([{ threadId: 'first', content: 'Which plants bloom' }]);
  expect(framesOf('create')).toHaveLength(1);
  expect(tabs.elements()).toHaveLength(1);
});

test.for([
  ['waits', 1],
  ['is closed meanwhile', 1],
  ['waits', 6],
  ['is closed meanwhile', 6],
] as const)(
  'a new chat whose answer got lost with the connection (it %s) lets no other chat in front of it when the connection is back %i min later',
  async ([fate, minutes]) => {
    const first = chat('first');
    await openPanelWith(first);
    await receive({ op: 'threads', threads: [first], attachmentCapabilities });
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    await userEvent.keyboard('Rose');
    await nextFrame('create', 1);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await dropThreadSocket();
    if (fate !== 'waits') await page.getByRole('button', { name: 'Close New chat' }).click();
    const input = document.activeElement;
    expect(input?.textContent).toBe(fate === 'waits' ? 'Rose' : '');
    await act(() => vi.advanceTimersByTimeAsync(minutes * 60_000));
    const now = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + minutes * 60_000);
    onTestFinished(() => clock.mockRestore());
    await openThreadSocket();
    const made = chat('made', { createdAt: 2 });
    const elsewhere = chat('elsewhere', { createdAt: 3 });
    await receive({ op: 'threads', threads: [first, made, elsewhere], attachmentCapabilities });
    vi.useRealTimers();
    expect(input).toHaveFocus();
    if (minutes === 6) {
      await expect.poll(() => tabs.elements()).toHaveLength(fate === 'waits' ? 4 : 3);
      const retry = page.getByRole('button', { name: 'Try again' });
      if (fate === 'waits') await expect.element(retry).toBeVisible();
      expect(input).toHaveFocus();
      await userEvent.keyboard('Bud{Enter}');
      if (fate === 'waits') expect(input?.textContent).toBe('RoseBud');
      await expect
        .poll(() => framesOf('prompt'))
        .toMatchObject(fate === 'waits' ? [] : [{ threadId: 'first', content: 'Bud' }]);
      expect(framesOf('create')).toHaveLength(1);
      return;
    }

    await receive({ op: 'created', reqId: await nextFrame('create', 2), info: made });
    await expect.element(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
    await expect.poll(() => tabs.elements()).toHaveLength(fate === 'waits' ? 3 : 2);
    expect(input).toHaveFocus();
    if (fate !== 'waits') {
      expect(framesOf('close')).toMatchObject([{ threadId: 'made' }]);
      return;
    }
    await expect.element(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
    await userEvent.keyboard('{Enter}');
    await expect
      .poll(() => framesOf('prompt'))
      .toMatchObject([{ threadId: 'made', content: 'Rose' }]);
  },
);

test('a new chat closed while it opens stays closed, and a file dropped before that says what to do', async () => {
  await openPanelWith(chat('first'));
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await userEvent.keyboard('Rose');
  dropFileOnChat();
  await expect
    .element(page.getByRole('tabpanel').getByRole('status').filter({ hasText: 'Attach' }))
    .toHaveTextContent('Your text was kept. Attach the files again.');
  expect(dragFile('dragover', besideTheBox()).defaultPrevented).toBe(true);
  expect(dragFile('drop', besideTheBox()).defaultPrevented).toBe(true);
  await expect.element(messageTo('Atlas')).toHaveTextContent('Rose');
  await page.getByRole('button', { name: 'Close New chat' }).click();
  expect(tabs.elements()).toHaveLength(1);
  const reqId = await nextFrame('create', 1);
  await receive({ op: 'created', reqId, info: chat('late', { createdAt: 2 }) });
  await expect.poll(() => framesOf('close')).toMatchObject([{ threadId: 'late' }]);
  expect(tabs.elements()).toHaveLength(1);
});

test('the only chat, closed while it opens, stays closed when the connection drops and comes back', async () => {
  connectThreads([]);
  onTestFinished(renderWithI18n(<AgentsPanel />).unmount);
  await receive({ op: 'threads', threads: [], attachmentCapabilities });
  await nextFrame('create', 1);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await dropThreadSocket();
  await page.getByRole('button', { name: 'Close New chat' }).click();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  await openThreadSocket();
  const made = chat('made');
  await receive({ op: 'threads', threads: [made], attachmentCapabilities });
  vi.useRealTimers();
  await receive({ op: 'created', reqId: await nextFrame('create', 2), info: made });
  await expect.poll(() => framesOf('close')).toMatchObject([{ threadId: 'made' }]);
  await expect.element(tabs).toHaveLength(0);
});

test('a chat from another window that is picked in Chat history comes to the front while a new chat opens', async () => {
  const first = chat('first');
  await openPanelWith(first);
  await newChat.click();
  await userEvent.keyboard('Rose');
  const reqId = await nextFrame('create', 1);
  const elsewhere = chat('elsewhere', { title: 'Chat elsewhere', createdAt: 2 });
  await receive({ op: 'threads', threads: [first, elsewhere] });
  expect(tabs.elements()).toHaveLength(2);

  await page.getByRole('button', { name: 'Chat history', exact: true }).click();
  await page.getByTestId('agent-thread-history-open-elsewhere').click();
  await expect.element(selectedTab).toHaveAttribute('data-tab-id', 'elsewhere');

  await receive({ op: 'created', reqId, info: chat('made', { createdAt: 3 }) });
  await expect.element(tabs).toHaveLength(3);
  await expect.element(selectedTab).toHaveAttribute('data-tab-id', 'elsewhere');
});

async function askFromPage(
  more: readonly ThreadInfo[] = [],
): Promise<(threadId: string) => Promise<void>> {
  const launches = createChatLaunches();
  const first = chat('first', { title: 'First chat' });
  connectThreads([first, chat('second', { title: 'Second chat', createdAt: 2 }), ...more]);
  onTestFinished(renderWithI18n(<AgentsPanel chatLaunches={launches} />).unmount);
  await expect.element(messageTo('Atlas')).toBeVisible();
  await page.getByRole('tab', { name: /First chat/ }).click();
  await userEvent.keyboard('We meet ');
  await page.getByRole('textbox', { name: 'Ask AI' }).click();
  const asked = framesOf('create').length + 1;
  act(() =>
    launches.request({
      agent: ATLAS,
      prompt: 'What changed?',
      documentPath: null,
      titleHint: null,
      attachments: null,
    }),
  );
  const reqId = await nextFrame('create', asked);
  return (threadId) =>
    receive({ op: 'created', reqId, info: chat(threadId, { title: 'Asked chat', createdAt: 3 }) });
}

const askedTab = page.getByRole('tab', { name: /Asked chat/ });

const putKeyboardBack = async () =>
  act(() => (messageTo('Atlas').element() as HTMLElement).focus());

test.for([
  ['after a click into its box', () => messageTo('Atlas').click()],
  ['when the keyboard is put back into its box', putKeyboardBack],
] as const)(
  'the chat of a question from the page opens behind the chat somebody writes on in %s',
  async ([, goBack]) => {
    const getReady = await askFromPage();
    await goBack();
    await userEvent.keyboard('{End}after l');
    await getReady('asked');
    await expect.element(askedTab).toBeVisible();

    await userEvent.keyboard('unch');
    await expect.element(messageTo('Atlas')).toHaveTextContent('We meet after lunch');
    await expect.element(selectedTab).toHaveAttribute('data-tab-id', 'first');
  },
);

test('the tab of a chat that opens behind is in view also when the row is full', async () => {
  const older = Array.from({ length: 6 }, (_, n) =>
    chat(`older-${n}`, { title: `Older chat ${n}`, createdAt: -n }),
  );
  const getReady = await askFromPage(older);
  await messageTo('Atlas').click();
  await userEvent.keyboard('{End}after l');
  await getReady('asked');

  await expect.element(askedTab).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard('unch');
  await expect.element(messageTo('Atlas')).toHaveTextContent('We meet after lunch');
});

test.for([
  ['by its tab', 'Lunch', () => page.getByRole('tab', { name: /Second chat/ }).click()],
  [
    'by the tab that was in front already',
    'We meet Lunch',
    () => page.getByRole('tab', { name: /First chat/ }).click(),
  ],
  [
    'in Chat history',
    'Lunch',
    async () => {
      await page.getByRole('button', { name: 'Chat history', exact: true }).click();
      await page.getByTestId('agent-thread-history-open-second').click();
    },
  ],
  ['as a new one', 'Lunch', () => newChat.click()],
] as const)(
  'the chat of a question from the page opens behind the chat somebody has just chosen %s',
  async ([, words, choose]) => {
    const getReady = await askFromPage();
    await choose();
    await expect.element(messageTo('Atlas')).toHaveFocus();
    await getReady('asked');
    await expect.element(askedTab).toBeVisible();

    await userEvent.keyboard('{End}Lunch');
    await expect.element(messageTo('Atlas')).toHaveTextContent(words);
    await expect.element(askedTab).toHaveAttribute('aria-selected', 'false');
  },
);

test.for([
  ['stays in the page', async () => {}],
  [
    'is back in the page after a look into another chat',
    async () => {
      await messageTo('Atlas').click();
      await page.getByRole('textbox', { name: 'Ask AI' }).click();
    },
  ],
  ['is only put back into the box it was in before', putKeyboardBack],
  [
    'is on the text of another chat and not in its box',
    () => page.getByRole('tabpanel').click({ position: { x: 20, y: 20 } }),
  ],
] as const)(
  'the chat of a question from the page comes to the front when the keyboard %s',
  async ([, move]) => {
    const getReady = await askFromPage();
    await move();
    await getReady('asked');
    await expect.element(selectedTab).toHaveAttribute('data-tab-id', 'asked');
  },
);

const half = (name: RegExp) => page.getByRole('tabpanel', { name });

async function changeAgentInSplitView(): Promise<() => Promise<void>> {
  connectThreads([
    chat('first', { title: 'First chat' }),
    chat('second', { title: 'Second chat', createdAt: 2 }),
  ]);
  onTestFinished(renderWithI18n(<AgentsPanel />).unmount);
  await page.getByRole('tab', { name: /First chat/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open in split view' }).click();
  await expect.element(page.getByRole('tabpanel')).toHaveLength(2);
  await half(/First chat/)
    .getByRole('textbox')
    .click();
  await half(/First chat/)
    .getByRole('button', { name: /^Agent settings/ })
    .click();
  await agentRow.click();
  await agentChoice('Borealis').click();
  const reqId = await nextFrame('create', 1);
  return async () => {
    const info = chat('third', { agent: BOREALIS, title: 'Third chat', createdAt: 3 });
    await receive({ op: 'created', reqId, info });
    await expect.poll(() => framesOf('close')).toMatchObject([{ threadId: 'first' }]);
  };
}

test('a chat in split view gives its place to the one that replaces it, also when somebody writes in it meanwhile', async () => {
  const getReady = await changeAgentInSplitView();
  await half(/First chat/)
    .getByRole('textbox')
    .click();
  await userEvent.keyboard('Lunch');
  await getReady();
  await expect.element(half(/Third chat/)).toBeVisible();
  await expect.element(half(/Second chat/)).toBeVisible();
});

test('a chat that replaces another one opens behind when somebody writes in a third chat', async () => {
  const getReady = await changeAgentInSplitView();
  await half(/Second chat/)
    .getByRole('textbox')
    .click();
  await userEvent.keyboard('Lun');
  await getReady();
  await expect.element(page.getByRole('tab', { name: /Third chat/ })).toBeVisible();

  await userEvent.keyboard('ch');
  await expect.element(half(/Second chat/).getByRole('textbox')).toHaveTextContent('Lunch');
});

test('the shortcut for a new chat gives its box at once, and the button leads to the same one', async () => {
  await openPanelWith(chat('first'));
  act(() => expect(requestPreferredSession()).toBe(true));
  await userEvent.keyboard('Rose');
  await newChat.click();
  await userEvent.keyboard('Bud');
  act(() => expect(requestPreferredSession()).toBe(true));
  await userEvent.keyboard('s');
  await expect.element(messageTo('Atlas')).toHaveTextContent('RoseBuds');

  const reqId = await nextFrame('create', 1);
  await receive({ op: 'created', reqId, info: chat('next', { createdAt: 2 }) });
  await expect.element(send).toBeEnabled();
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => framesOf('prompt'))
    .toMatchObject([{ threadId: 'next', content: 'RoseBuds' }]);
  expect(framesOf('create')).toHaveLength(1);
});

test('the tab of a chat opened with New chat offers a split view with the chat one came from', async () => {
  await openPanelWith(chat('first'));
  await newChat.click();
  const reqId = await nextFrame('create', 1);
  await receive({ op: 'created', reqId, info: chat('next', { title: 'Next chat', createdAt: 2 }) });
  await expect.element(send).toBeVisible();
  await expect.element(page.getByRole('tabpanel')).toHaveLength(1);

  await selectedTab.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open in split view' }).click();

  await expect.element(page.getByRole('tabpanel')).toHaveLength(2);
});

test.for(['its answer', 'the list of chats'])(
  'a chat started with another agent while a new chat opens comes to the front when %s names it first',
  async (firstNews) => {
    const first = chat('first', { lastSeq: 0 });
    await openPanelWith(first, [{ kind: 'user_message', content: 'Earlier question', ts: 1 }]);
    await newChat.click();
    await userEvent.keyboard('Rose');
    const waiting = await nextFrame('create', 1);
    await page.getByRole('tab', { name: /First chat/ }).click();
    await openAgentMenu();
    await agentChoice('Borealis').click();
    const reqId = await nextFrame('create', 2);
    const second = chat('second', { agent: BOREALIS, title: 'Second chat', createdAt: 2 });
    if (firstNews === 'the list of chats')
      await receive({ op: 'threads', threads: [first, second] });
    await receive({ op: 'created', reqId, info: second });

    await expect.element(selectedTab).toHaveAttribute('data-tab-id', 'second');
    await expect.element(messageTo('Borealis')).toHaveFocus();
    await receive({ op: 'created', reqId: waiting, info: chat('made', { createdAt: 3 }) });
    await expect.element(tabs).toHaveLength(3);
    await expect.element(selectedTab).toHaveAttribute('data-tab-id', 'second');
    await expect.element(messageTo('Borealis')).toHaveFocus();
  },
);

test('passages asked about while a new chat opens join its box once for each place, and one taken out stays out, also when the unsent chat is made again', async () => {
  await openPanelWith(chat('first'));
  await newChat.click();
  await userEvent.keyboard('Why');
  act(() => askAbout('Roses are red'));
  act(() => askAbout('Roses are red'));
  act(() => askAbout('Violets are blue'));
  act(() => askAbout('Roses are red', 20));
  await expect.element(passages).toHaveLength(3);
  await expect.element(messageTo('Atlas')).toHaveFocus();
  expect(tabs.elements()).toHaveLength(2);

  const reqId = await nextFrame('create', 1);
  await receive({ op: 'created', reqId, info: chat('next', { createdAt: 2 }) });
  await expect.element(send).toBeEnabled();
  await expect.element(passages).toHaveLength(3);
  await page
    .getByRole('button', { name: /^Remove/ })
    .first()
    .click();
  await expect.element(passages).toHaveLength(2);

  act(() => {
    const client = getAgentThreadClient();
    client.retireEndpoint();
    client.showAt('ws://replacement.test/thread');
  });
  await receive({ op: 'threads', threads: [chat('first')] });
  const again = await nextFrame('create', 2);
  await receive({ op: 'created', reqId: again, info: chat('again', { createdAt: 3 }) });
  await expect.element(selectedTab).toHaveAttribute('data-tab-id', 'again');
  await expect.element(send).toBeEnabled();
  await expect.element(passages).toHaveLength(2);
  await messageTo('Atlas').click();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => framesOf('prompt')).toHaveLength(1);
  expect(framesOf('prompt')).toMatchObject([
    {
      threadId: 'again',
      content: 'Why',
      attachments: [
        { data: 'Violets are blue' },
        { data: 'Roses are red', name: 'notes/plan.md (20)' },
      ],
    },
  ]);
});

test('Tab goes on past the panel from the box of a chat that opens, and a file dropped beside the box is attached once it is open', async () => {
  const { unmount } = renderWithI18n(<button type="button">Past the panel</button>);
  onTestFinished(unmount);
  await openPanelWith(chat('first'));
  await newChat.click();
  await userEvent.keyboard('Rose');
  await userEvent.tab();
  expect(page.getByRole('button', { name: 'Chat width' }).element()).not.toHaveFocus();
  expect(document.activeElement?.closest('[role="tabpanel"]') ?? null).toBeNull();

  const reqId = await nextFrame('create', 1);
  await receive({ op: 'created', reqId, info: chat('next', { createdAt: 2 }) });
  await expect.element(send).toBeEnabled();
  expect(dragFile('dragover', besideTheBox()).defaultPrevented).toBe(true);
  dragFile('drop', besideTheBox());
  await expect.element(attachedFile).toBeVisible();
});

test('a reply is read out whole while the person is in the box of a chat opened with New chat', async () => {
  await openPanelWith(chat('first'));
  const heard = recordChatSpeech();
  await newChat.click();
  const made = chat('next', { createdAt: 2 });
  await receive({ op: 'created', reqId: await nextFrame('create', 1), info: made });
  await receive({ op: 'subscribed', threadId: made.threadId, fromSeq: 0, info: made });
  await expect.element(settings).toBeVisible();
  await expect.element(messageTo('Atlas')).toHaveFocus();
  await receive({
    op: 'events',
    threadId: made.threadId,
    fromSeq: 0,
    events: [
      { kind: 'user_message', content: 'Rose', ts: 1 },
      { kind: 'turn_started', ts: 2 },
      {
        kind: 'session_update',
        ts: 3,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Roses bloom in June. Violets bloom in May.' },
        },
      },
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
    ] satisfies ThreadEvent[],
  });
  await expect.poll(() => heard().join(' ')).toContain('Violets bloom in May.');
});

test('a new chat whose answer names a chat with unsent words from another window leaves those words alone', async () => {
  enterDeviceBrain();
  await openPanelWith(chat('first'));
  await newChat.click();
  await userEvent.keyboard('Rose');
  const reqId = await nextFrame('create', 1);
  const place = threadDraftPlace('made', getShownBrain()) ?? expect.unreachable();
  const elsewhere = composerDocOf('Written in another window');
  expect(saveStoredThreadDraft(place, elsewhere)).toBe(true);

  await receive({ op: 'created', reqId, info: chat('made', { createdAt: 2 }) });

  await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect.element(messageTo('Atlas')).toHaveTextContent('Rose');
  expect(loadStoredThreadDraft(place)?.doc).toEqual(elsewhere);
});

test('an unsent chat moves to another agent with its draft and file only once the new chat has started', async () => {
  const finishReading = holdFileRead();
  await openPanelWith(chat('first'));
  await messageTo('Atlas').click();
  await userEvent.keyboard(DRAFT);
  dropFileOnChat();

  await expect.element(page.getByTestId('agent-thread-pending-upload')).toBeVisible();
  await expect.element(settings).toHaveTextContent('OpusHigh');
  await expect.element(settings).toHaveAccessibleName('Agent settings — Atlas, Opus, High');
  await settings.click();
  await expect.element(settingsMenu.getByRole('menuitem').nth(1)).toHaveTextContent('ModelOpus');
  await expect
    .element(settingsMenu.getByRole('menuitem').first())
    .toHaveTextContent('AgentReading file…');
  await expect.element(agentRow).toBeDisabled();
  finishReading();
  await expect.element(agentRow).toHaveTextContent('AgentAtlas');
  await expect.element(attachedFile).toBeVisible();
  await expect.element(page.getByTestId('agent-thread-pending-upload')).not.toBeInTheDocument();

  await agentRow.click();
  await expect.element(agentChoice('Atlas')).toBeChecked();
  await agentChoice('Atlas').click();
  await expect.element(agentMenu).not.toBeInTheDocument();
  await openAgentMenu();
  await agentChoice('Borealis').click();
  const refused = await nextFrame('create', 1);
  await expect.element(messageTo('Atlas')).toHaveTextContent(DRAFT);
  await settings.click();
  await expect.element(agentRow).toHaveTextContent('AgentStarting…');
  await expect.element(agentRow).toHaveAttribute('aria-busy', 'true');
  await expect.element(agentRow).toBeDisabled();
  await receive({ op: 'error', code: 'spawn-failed', message: 'could not start', reqId: refused });

  await expect
    .element(page.getByText("Couldn't start the agent thread — please try again."))
    .toBeVisible();
  await expect.element(messageTo('Atlas')).toHaveTextContent(DRAFT);
  await expect.element(attachedFile).toBeVisible();
  await expect.element(agentRow).toHaveTextContent('AgentAtlas');
  await expect.element(agentRow).toBeEnabled();
  expect(framesOf('close')).toHaveLength(0);

  await agentRow.click();
  await agentChoice('Borealis').click();
  const reqId = await nextFrame('create', 2);
  await receive({ op: 'created', reqId, info: chat('moved', { agent: BOREALIS, createdAt: 2 }) });

  await expect.element(messageTo('Borealis')).toHaveTextContent(DRAFT);
  await expect.element(messageTo('Borealis')).toHaveFocus();
  await expect.element(attachedFile).toBeVisible();
  await expect.element(tabs).toHaveLength(1);
  expect(framesOf('close')).toEqual([expect.objectContaining({ threadId: 'first' })]);

  await expect.element(settings).toHaveAccessibleName('Agent settings — Borealis, Opus, High');

  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const next = await nextFrame('create', 3);
  await receive({
    op: 'created',
    reqId: next,
    info: chat('another', { agent: BOREALIS, createdAt: 3 }),
  });
  await expect.element(tabs).toHaveLength(2);
  await expect.element(tabs.last()).toHaveAttribute('aria-selected', 'true');
  await expect.element(messageTo('Borealis')).toHaveTextContent('');
  expect(framesOf('create').map((frame) => Reflect.get(frame, 'agent'))).toEqual(
    Array(3).fill(expect.objectContaining({ id: 'borealis' })),
  );
  expect(framesOf('prompt'), 'the draft waits for Send').toHaveLength(0);
});

test('an unsent chat with only a file takes the file to another agent', async () => {
  enterDeviceBrain();
  const savedFiles = (threadId: string) =>
    loadStoredDraftFiles(threadDraftPlace(threadId, getShownBrain())).map(({ part }) => part.name);
  await openPanelWith(chat('first'));
  dropFileOnChat();
  await expect.element(attachedFile).toBeVisible();
  await expect.poll(() => savedFiles('first')).toEqual([FILE_NAME]);

  await openAgentMenu();
  await agentChoice('Borealis').click();
  const reqId = await nextFrame('create', 1);
  await receive({ op: 'created', reqId, info: chat('moved', { agent: BOREALIS, createdAt: 2 }) });

  await expect.element(messageTo('Borealis')).toBeVisible();
  await expect.element(attachedFile).toBeVisible();
  expect(savedFiles('moved')).toEqual([FILE_NAME]);
  expect(savedFiles('first')).toEqual([]);
});

test.for([
  { chat: 'a chat with a draft', draft: 'Keep this draft' },
  { chat: 'an empty chat', draft: '' },
])(
  'a page taken out of $chat stays out when the chat moves to another agent',
  async ({ draft }) => {
    setPageListCache({
      pages: new Set(['notes/plan.md']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      pageExtensions: new Map([['notes/plan.md', '.md']]),
    });
    onTestFinished(() => __resetPageListCacheForTests());
    await openPanelWith(chat('first'));
    await receive({
      op: 'threads',
      threads: [chat('first')],
      attachmentCapabilities: { pathOnly: true, sendAcknowledgements: true, projectFiles: true },
    });
    await messageTo('Atlas').fill(draft);
    await page.getByRole('button', { name: "Don't send plan" }).click();
    await expect.element(page.getByTestId('agent-thread-open-file')).not.toBeInTheDocument();

    await openAgentMenu();
    await agentChoice('Borealis').click();
    const moved = chat('moved', { agent: BOREALIS, createdAt: 2 });
    await receive({ op: 'created', reqId: await nextFrame('create', 1), info: moved });
    await messageTo('Borealis').click();
    await userEvent.keyboard(' now');
    await expect.element(messageTo('Borealis')).toHaveTextContent(`${draft} now`.trim());

    await page.getByTestId('agent-thread-send').click();
    await nextFrame('prompt', 1);
    expect(framesOf('prompt')[0]?.threadId).toBe('moved');
    expect(framesOf('prompt')[0]?.attachments ?? []).toEqual([]);
  },
);

test('after a message was sent, picking another agent opens a new chat and keeps this one', async () => {
  await openPanelWith(chat('first', { lastSeq: 0 }), [
    { kind: 'user_message', content: 'Earlier question', ts: 1 },
  ]);

  await openAgentMenu();
  await expect.element(agentMenu.getByRole('group', { name: 'New chat' })).toBeVisible();
  await agentChoice('Borealis').click();
  const reqId = await nextFrame('create', 1);
  await receive({ op: 'created', reqId, info: chat('second', { agent: BOREALIS, createdAt: 2 }) });

  await expect.element(messageTo('Borealis')).toBeVisible();
  await expect.element(tabs).toHaveLength(2);
  await expect.element(tabs.last()).toHaveAttribute('aria-selected', 'true');
  expect(framesOf('close')).toHaveLength(0);
});

test('an agent with no settings still offers the other agents, and says why they are blocked at the limit', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ agents: [], stale: false, registryUnreachable: false, maxThreads: 1 }),
  );
  setAdvertisedServerCapabilities({ agentThreads: true });
  await openPanelWith(chat('first', { configOptions: null }));

  await settings.click();
  await expect.element(settings).toHaveTextContent('Settings');
  await expect
    .element(settingsMenu)
    .toMatchTextContent("Atlas doesn't offer any settings to adjust");
  await expect.element(agentRow).toHaveTextContent('AgentAtlas');
  await agentRow.click();

  await expect.element(agentChoice('Borealis')).toBeDisabled();
  await expect
    .element(agentChoice('Borealis'))
    .toHaveAccessibleDescription('Maximum agents already running');
  await expect.element(agentChoice('Atlas')).toBeEnabled();
});
