import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { useAgentChatValues } from './agent-chat-values';
import { useAgentCommands } from './agent-commands';
import { getAgentOffer } from './agent-offers';
import { getAgentThreadClient } from './thread-client';

const REVIEW = { name: 'review', description: 'Review the current page', input: null };
const OLD_COMMAND = { name: 'old-command', description: 'A withdrawn command', input: null };
const ATLAS = { id: 'atlas', source: 'registry', name: 'Atlas' } as const;
const BOREALIS = { id: 'borealis', source: 'registry', name: 'Borealis' } as const;

let brainId = '';

beforeEach(() => {
  const parsed = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  brainId = parsed;
  enterListedBrain({
    brain: { host: 'device', brainId: parsed },
    server: 'http://127.0.0.1:4310',
    name: 'Notes',
    folder: null,
  });
});

afterEach(() => {
  for (const key of commandKeys()) localStorage.removeItem(key);
  switchBrainScope({ brainPath: null });
});

function commandKeys(): string[] {
  return Object.keys(localStorage).filter(
    (key) => key.includes('acp-agent-commands') && key.includes(brainId),
  );
}

function chat(
  threadId: string,
  availableCommands: ThreadInfo['availableCommands'],
  overrides: Partial<ThreadInfo> = {},
): ThreadInfo {
  return {
    threadId,
    agent: ATLAS,
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    availableCommands,
    ...overrides,
  };
}

function report(info: ThreadInfo): void {
  getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'info', info }));
}

function listChats(...threads: ThreadInfo[]): void {
  getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'threads', threads }));
}

function announce(
  threadId: string,
  commands: ThreadInfo['availableCommands'],
  agent: ThreadInfo['agent'] = ATLAS,
): void {
  report(chat(threadId, null, { agent }));
  report(chat(threadId, commands, { agent }));
}

function OfferedCommands({ agentId }: { agentId: string }) {
  const names = useAgentCommands(agentId)?.map(({ name }) => name);
  return <output aria-label={agentId}>{names?.join(', ') ?? 'nothing'}</output>;
}

function showOffers(): void {
  const { unmount } = renderWithI18n(
    <>
      <OfferedCommands agentId={ATLAS.id} />
      <OfferedCommands agentId={BOREALIS.id} />
    </>,
  );
  onTestFinished(unmount);
}

async function expectOffered(agent: { readonly id: string }, names: string): Promise<void> {
  await expect
    .element(page.getByRole('status', { name: agent.id, exact: true }))
    .toHaveTextContent(names);
}

function refuseCommandsToStore(refused: (value: string) => boolean = () => true) {
  const setItem = Storage.prototype.setItem;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key.includes('acp-agent-commands') && refused(value))
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());
}

test('opening a preview leaves the regular chat settings and values alone', async () => {
  const agent = { ...ATLAS, id: crypto.randomUUID() };
  const choices = (name: string, currentValue: boolean) => [
    { id: 'fast', name, type: 'boolean' as const, currentValue },
  ];
  function CurrentValue() {
    const values = useAgentChatValues(agent.id);
    return <output aria-label={agent.id}>{String(values.configOptions.fast)}</output>;
  }
  const { unmount } = renderWithI18n(<CurrentValue />);
  onTestFinished(unmount);
  report(chat('normal', null, { agent, configOptions: choices('Normal', true) }));
  const value = page.getByRole('status', { name: agent.id });
  await expect.element(value).toHaveTextContent('true');
  report(
    chat('trial', null, { agent, configOptions: choices('Preview', false), acpPreview: 'v2' }),
  );
  expect(getAgentOffer(agent.id)?.configOptions).toMatchObject([{ name: 'Normal' }]);
  await expect.element(value).toHaveTextContent('true');
});

test.each(['v2', 'v1'] as const)(
  'a default v2 chat negotiating %s supplies the regular composer, not a reopened v1 chat',
  async (acpPreview) => {
    const agent = { ...ATLAS, id: crypto.randomUUID() };
    const options = (name: string, currentValue: boolean) => [
      { id: 'fast', name, type: 'boolean' as const, currentValue },
    ];
    function Composer() {
      const values = useAgentChatValues(agent.id);
      return (
        <>
          <OfferedCommands agentId={agent.id} />
          <output aria-label="current">{String(values.configOptions.fast)}</output>
        </>
      );
    }
    const { unmount } = renderWithI18n(<Composer />);
    onTestFinished(unmount);
    const host = { agent, acpPreviewDefault: true as const };
    report(chat('new', null, { ...host, acpPreview: 'pending' }));
    report(chat('new', [REVIEW], { ...host, acpPreview, configOptions: options('Current', true) }));
    await expectOffered(agent, 'review');
    const current = page.getByRole('status', { name: 'current' });
    await expect.element(current).toHaveTextContent('true');
    report(chat('saved-v1', null, host));
    report(chat('saved-v1', [OLD_COMMAND], { ...host, configOptions: options('Old', false) }));
    await expectOffered(agent, 'review');
    await expect.element(current).toHaveTextContent('true');
    expect(getAgentOffer(agent.id)?.configOptions).toMatchObject([{ name: 'Current' }]);
  },
);

test('claiming an already prepared default chat replaces commands from the previous launch', async () => {
  showOffers();
  announce('old', [OLD_COMMAND]);
  await expectOffered(ATLAS, 'old-command');
  const info = chat('prestarted', [REVIEW], { acpPreviewDefault: true, acpPreview: 'v2' });
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({ op: 'created', reqId: 'claim', earlyStart: 'claimed', info }),
  );
  await expectOffered(ATLAS, 'review');
});

test('preview commands never replace the suggestions for a standard chat', async () => {
  showOffers();
  report(chat('regular', [REVIEW]));
  await expectOffered(ATLAS, 'review');
  report(chat('preview', null, { acpPreview: 'pending' }));
  report(chat('preview', [OLD_COMMAND], { acpPreview: 'v2' }));
  await expectOffered(ATLAS, 'review');
});

test('a chat that changes its list replaces the saved one, and a chat that reports the same list again does not', async () => {
  showOffers();
  report(chat('older', [OLD_COMMAND]));
  await expectOffered(ATLAS, 'old-command');

  announce('newer', [REVIEW]);
  report(chat('older', [OLD_COMMAND], { title: 'Renamed' }));

  await expectOffered(ATLAS, 'review');
});

test('an agent that announces no commands is offered with none', async () => {
  showOffers();
  announce('chat', [REVIEW]);
  await expectOffered(ATLAS, 'review');

  report(chat('chat', []));

  await expectOffered(ATLAS, 'nothing');
});

test('a list first seen in the chat list is offered when none was saved, and does not replace a saved one', async () => {
  showOffers();
  listChats(chat('listed', [REVIEW]));
  await expectOffered(ATLAS, 'review');

  listChats(
    chat('listed', [REVIEW]),
    chat('other', [OLD_COMMAND]),
    chat('elsewhere', [REVIEW], { agent: BOREALIS }),
  );

  await expectOffered(BOREALIS, 'review');
  await expectOffered(ATLAS, 'review');
});

test('of the chats first seen in the chat list, the most recently active one decides, even when it announced no commands', async () => {
  showOffers();

  listChats(
    chat('older', [REVIEW], { lastActivityAt: 100 }),
    chat('newer', [], { lastActivityAt: 200 }),
    chat('elsewhere', [REVIEW], { agent: BOREALIS }),
  );

  await expectOffered(BOREALIS, 'review');
  await expectOffered(ATLAS, 'nothing');
});

test('when two chats changed their lists while disconnected, the most recently active one decides', async () => {
  showOffers();
  listChats(chat('first', null), chat('second', null));

  listChats(
    chat('first', [REVIEW], { lastActivityAt: 300 }),
    chat('second', [OLD_COMMAND], { lastActivityAt: 200 }),
  );
  await expectOffered(ATLAS, 'review');

  listChats(
    chat('first', [OLD_COMMAND], { lastActivityAt: 400 }),
    chat('second', [], { lastActivityAt: 500 }),
  );
  await expectOffered(ATLAS, 'nothing');
});

test('a list the browser refused to store is offered for this session, and can still be withdrawn', async () => {
  refuseCommandsToStore();
  showOffers();

  announce('chat', [REVIEW]);
  await expectOffered(ATLAS, 'review');
  expect(commandKeys()).toEqual([]);

  report(chat('chat', []));
  await expectOffered(ATLAS, 'nothing');
});

test("a list the browser refused to store does not hide another agent's list saved by another window", async () => {
  announce('seed', [OLD_COMMAND], BOREALIS);
  const [key] = commandKeys();
  if (key === undefined) throw new Error('the first list was not stored');
  localStorage.removeItem(key);
  const savedByAnotherWindow = JSON.stringify({ [BOREALIS.id]: [OLD_COMMAND] });
  showOffers();
  refuseCommandsToStore((value) => value.includes('"review"'));
  announce('chat', [REVIEW]);
  expect(commandKeys()).toEqual([]);

  localStorage.setItem(key, savedByAnotherWindow);
  window.dispatchEvent(
    new StorageEvent('storage', {
      key,
      newValue: savedByAnotherWindow,
      storageArea: localStorage,
    }),
  );

  await expectOffered(BOREALIS, 'old-command');
  await expectOffered(ATLAS, 'review');
});

test("a list the browser refused to store for one agent does not keep another agent's list from being stored", async () => {
  refuseCommandsToStore((value) => value.includes('old-command'));
  showOffers();

  announce('chat', [OLD_COMMAND]);
  announce('other', [REVIEW], BOREALIS);

  await expectOffered(ATLAS, 'old-command');
  const [key] = commandKeys();
  expect(JSON.parse(localStorage.getItem(key ?? '') ?? '{}')).toEqual({
    [BOREALIS.id]: [REVIEW],
  });
});
