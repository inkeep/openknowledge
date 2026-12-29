import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { useState } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  connectThreads,
  framesOf,
  nextFrame,
  receive,
  resetThreadView,
} from '@/components/acp/thread-view-socket.test-helper';
import { SessionsHost } from '@/components/SessionsHost';
import { BaseToaster } from '@/components/ui/base-toast';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { resetStagedThreadDrafts } from '@/lib/acp/thread-draft-staging';
import { loadStoredDraftFiles, threadDraftPlace } from '@/lib/acp/thread-draft-storage';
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

function AgentsPanel() {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <BaseToaster />
      <div ref={setContainer} className="flex h-[40rem] w-[40rem] flex-col" />
      <SessionsHost
        surface="agents-panel"
        bridge={null}
        visible
        agentsVisibilityRestoreSettled
        onVisibleChange={() => {}}
        installedClis={{}}
        container={container}
        isShowing={container !== null}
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

function dropFileOnChat(): void {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['meeting notes'], FILE_NAME, { type: 'text/plain' }));
  messageTo(ATLAS.name)
    .element()
    .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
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
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4310',
    name: 'Atlas',
    folder: null,
  });
  onTestFinished(() => switchBrainScope({ brainPath: null }));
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
