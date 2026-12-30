import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkAgentPanelTabs } from '@inkeep/openknowledge-core/desktop-bridge';
import { act } from '@testing-library/react';
import { beforeEach, expect, onTestFinished } from 'vitest';
import { page } from 'vitest/browser';
import { paneButton } from '@/components/pane-window.test-helper';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { type AgentThreadClient, getAgentThreadClient } from '@/lib/acp/thread-client';
import type { PinnedPlace } from '@/lib/pinned-place';
import { RESTORE_SETTLE_TIMEOUT_MS } from '@/lib/restore-settle-timeout';
import type { BrainThreadServer } from './brain-thread-server.test-helper';
import {
  CHAT_AGENT,
  type ChatPlace,
  openTwoBrainsAndHome,
  type PlaceChats,
  type TwoBrainsAndHome,
  type TwoBrainsAndHomeOptions,
} from './two-brains-and-home.test-helper';

export function holdRestoreDeadlines() {
  const schedule = window.setTimeout;
  const clear = window.clearTimeout;
  const held = new Map<number, { delay: number; run: () => void }>();
  let id = 0;
  const hold = (handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    if ((delay !== RESTORE_SETTLE_TIMEOUT_MS && delay !== 9_000) || typeof handler !== 'function')
      return schedule(handler, delay, ...args);
    held.set(--id, { delay, run: () => handler(...args) });
    return id;
  };
  window.setTimeout = Object.assign(hold, schedule);
  window.clearTimeout = (key) => {
    if (typeof key !== 'number' || !held.delete(key)) clear(key);
  };
  onTestFinished(() => {
    window.setTimeout = schedule;
    window.clearTimeout = clear;
  });
  const count = (ms = RESTORE_SETTLE_TIMEOUT_MS) =>
    [...held.values()].filter((timer) => timer.delay === ms).length;
  const expire = (ms: number) => {
    expect(count(ms), `a ${ms} ms deadline was armed and held`).toBeGreaterThan(0);
    act(() => {
      for (const [key, timer] of held) {
        if (timer.delay !== ms) continue;
        held.delete(key);
        timer.run();
      }
    });
  };
  return { count, expire };
}

export function forgetAgentsBetweenTests(): void {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    reloadRegisteredAgentsFromStorage();
    registerAgent(CHAT_AGENT);
    onTestFinished(() => {
      localStorage.clear();
      reloadRegisteredAgentsFromStorage();
    });
  });
}

const TITLES: Readonly<Record<ChatPlace, string>> = {
  p: 'P notes',
  q: 'Q plans',
  home: 'Home ideas',
};

export function agentSays(text: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    ts,
  };
}

export function asksForPermission(place: ChatPlace, ts: number): ThreadEvent {
  return {
    kind: 'permission_request',
    requestId: `${place}-request`,
    toolCall: {
      toolCallId: `${place}-call`,
      title: `Edit ${TITLES[place]}`,
      kind: 'edit',
    },
    options: [{ optionId: `${place}-allow`, name: 'Allow', kind: 'allow_once' }],
    ts,
  };
}

export function threadOf(place: ChatPlace, changes: Partial<ThreadInfo> = {}): ThreadInfo {
  return {
    threadId: `${place}-chat`,
    agent: CHAT_AGENT,
    title: TITLES[place],
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 1,
    archived: false,
    ...changes,
  };
}

export function chatOf(
  place: ChatPlace,
  status: ThreadInfo['status'] = 'ready',
  transcript: readonly ThreadEvent[] = [
    { kind: 'user_message', content: `${place} question`, ts: 10 },
    agentSays(`${place} answer`, 11),
  ],
): PlaceChats {
  const thread = threadOf(place, {
    status,
    lastActivityAt: transcript.at(-1)?.ts ?? 1,
    lastSeq: transcript.length - 1,
  });
  return { threads: [thread], transcripts: { [thread.threadId]: transcript } };
}

export function chatsWith(chats: PlaceChats, ...threads: readonly ThreadInfo[]): PlaceChats {
  return {
    ...chats,
    threads: [...chats.threads, ...threads],
    transcripts: {
      ...chats.transcripts,
      ...Object.fromEntries(threads.map(({ threadId }) => [threadId, []])),
    },
  };
}

export const EVERY_PLACE = { p: chatOf('p'), q: chatOf('q'), home: chatOf('home') };

export function chatTab(place: ChatPlace) {
  return page.getByRole('tab', { name: new RegExp(`^${TITLES[place]}\\b`) });
}

export function chatPanel(place: ChatPlace) {
  return page.getByRole('tabpanel', { name: new RegExp(`^${TITLES[place]}\\b`) });
}

export function chatComposer(place: ChatPlace) {
  return chatPanel(place).getByRole('textbox', { name: /^Message Claude/ });
}

export function newChatTab() {
  return page.getByRole('tab', { name: new RegExp(`^${CHAT_AGENT.name}\\b`) });
}

export function shownTabOrder(): readonly (ChatPlace | null)[] {
  return Array.from(document.querySelectorAll('[role="tab"]'))
    .filter((tab) => tab.checkVisibility() && tab.closest('[inert],[aria-hidden="true"]') === null)
    .map((tab) => {
      const text = tab.textContent ?? '';
      return text.includes(TITLES.p) ? 'p' : text.includes(TITLES.q) ? 'q' : null;
    });
}

export function brainNameOf(place: ChatPlace): string | null {
  return chatTab(place).element().querySelector('[data-tab-brain]')?.textContent?.trim() ?? null;
}

export function promptsTo(
  server: BrainThreadServer,
): readonly { readonly threadId: string; readonly content: string }[] {
  return server
    .received()
    .flatMap((frame) =>
      frame.op === 'prompt' ? [{ threadId: frame.threadId, content: frame.content }] : [],
    );
}

export function opsTo(server: BrainThreadServer, ...ops: readonly string[]): readonly string[] {
  return server.received().flatMap((frame) => (ops.includes(frame.op) ? [frame.op] : []));
}

export function subscribedThreads(server: BrainThreadServer): readonly string[] {
  return server.received().flatMap((frame) => (frame.op === 'subscribe' ? [frame.threadId] : []));
}

export async function openOnQWithPHeld(
  chats: Partial<Record<ChatPlace, PlaceChats>> = {},
  options: TwoBrainsAndHomeOptions = {},
): Promise<TwoBrainsAndHome & { readonly pClient: AgentThreadClient }> {
  const window = await openTwoBrainsAndHome({ ...EVERY_PLACE, ...chats }, options);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const pClient = getAgentThreadClient();
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  return { ...window, pClient };
}

export function dropFileOnChat(place: ChatPlace, name: string): void {
  const root = chatPanel(place).element().querySelector('[data-agent-thread-root]');
  if (root === null) throw new Error(`The ${place} chat has no place to drop a file`);
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' }),
  );
  root.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
}

export function uploadThatHoldsTheWindow(): { readonly finish: () => void } {
  const queue = createCloudUploadQueue({
    client: testUploadClient(() => new Promise<Response>(() => {})),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  onTestFinished(() => __resetCloudUploadQueueForTests());
  queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), { parentPath: 'notes' });
  return { finish: () => __resetCloudUploadQueueForTests() };
}

interface ReportedRecord {
  readonly order: readonly string[];
  readonly guest: string | null;
  readonly places: readonly {
    readonly host: string;
    readonly label: { readonly brain: string };
    readonly pin: Omit<PinnedPlace, 'live'>;
    readonly picked: boolean;
  }[];
}

export function recordOf(tabs: OkAgentPanelTabs): ReportedRecord {
  return tabs.record as ReportedRecord;
}

export function reportedWindowTabs(window: Pick<TwoBrainsAndHome, 'reportedTabs'>) {
  const last = window.reportedTabs().at(-1);
  if (last === undefined) return null;
  const record = recordOf(last);
  return {
    held: last.held,
    chats: last.chats,
    order: record.order,
    guest: record.guest,
    places: record.places.map((place) => [place.host, place.label.brain]),
  };
}

const reportsOfRealWindows = new Map<string, OkAgentPanelTabs>();

export async function tabsRememberedAfterLeaving(
  left: 'p' | 'q',
  { pInCloud = false }: Pick<TwoBrainsAndHomeOptions, 'pInCloud'> = {},
): Promise<OkAgentPanelTabs> {
  const scene = `${left}, P in the Cloud: ${pInCloud}`;
  const reported = reportsOfRealWindows.get(scene);
  if (reported !== undefined) return structuredClone(reported);
  const shown = left === 'p' ? 'q' : 'p';
  const window = await openTwoBrainsAndHome(EVERY_PLACE, { start: left, pInCloud });
  await paneButton('Agents').click();
  await expect.element(chatTab(left)).toBeVisible();
  await window.goTo(shown);
  await expect.element(chatTab(shown)).toBeVisible();
  await expect
    .poll(() => reportedWindowTabs(window)?.chats.map((chat) => chat.threadId))
    .toEqual([`${left}-chat`, `${shown}-chat`]);
  await expect
    .poll(() => reportedWindowTabs(window)?.guest)
    .toMatch(new RegExp(`\\n${left}-chat$`));
  const tabs = structuredClone(
    window.reportedTabs().at(-1) ?? expect.unreachable('The window reported no tabs'),
  );
  await window.close();
  reportsOfRealWindows.set(scene, tabs);
  return structuredClone(tabs);
}

export function withNoGuest(tabs: OkAgentPanelTabs): OkAgentPanelTabs {
  return withTabs(tabs, tabs.chats, undefined);
}

export function withTabs(
  tabs: OkAgentPanelTabs,
  chats: OkAgentPanelTabs['chats'],
  guest: OkAgentPanelTabs['chats'][number] | undefined,
): OkAgentPanelTabs {
  const keyOf = ({ host, threadId }: OkAgentPanelTabs['chats'][number]) => `${host}\n${threadId}`;
  return {
    ...tabs,
    chats,
    record: {
      ...recordOf(tabs),
      order: chats.map(keyOf),
      guest: guest === undefined ? null : keyOf(guest),
    },
  };
}

export function withNoFolders(tabs: OkAgentPanelTabs): OkAgentPanelTabs {
  const record = recordOf(tabs);
  return {
    ...tabs,
    record: {
      ...record,
      places: record.places.map((place) => ({ ...place, pin: { ...place.pin, brain: null } })),
    },
  };
}
