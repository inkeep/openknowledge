import type { Hocuspocus } from '@hocuspocus/server';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AgentPresenceBroadcaster } from './agent-presence.ts';
import { createBrainCollaboration } from './brain-collaboration.ts';
import {
  type CollabWindow,
  leaveAllWindows,
  openWindows,
  textsOf,
  until,
  windowsOn,
  write,
} from './collab-windows.test-helper.ts';
import { publishAgentFlash } from './storage/agent-write-flash.ts';

const PAGE = 'notes.md';
const AGENT = 'agent-writer';
const FEW = 3;
const CROWD = 40;
const WRITING = {
  displayName: 'Writer',
  icon: 'bot',
  color: '#3366ff',
  currentDoc: PAGE,
  mode: 'writing',
} as const;

let hocuspocus: Hocuspocus;

function modesSeen({ presence }: CollabWindow): string[] {
  return presence.flatMap(({ agentPresence }) => {
    if (agentPresence === undefined) return [];
    const { [AGENT]: entry } = agentPresence as Record<string, { mode: string }>;
    return [entry?.mode ?? 'gone'];
  });
}

beforeEach(() => {
  hocuspocus = createBrainCollaboration({ quiet: true, persistence: { extension: {} } });
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});

afterEach(() => {
  leaveAllWindows();
  vi.useRealTimers();
});

test.for([PAGE, SYSTEM_DOC_NAME])(
  'up to three windows on %s get every change at once, as its own message',
  async (documentName) => {
    const { windows, document, first } = await openWindows(hocuspocus, documentName, FEW);

    write(document, 'a');
    write(document, 'b');
    document.awareness.setLocalState({ user: 'one' });
    document.awareness.setLocalState({ user: 'two' });

    for (const { received } of windows)
      expect(received).toEqual(['update', 'update', 'presence', 'presence']);
    expect(textsOf(windows)).toEqual(['ab']);

    first.received.length = 0;
    await first.type('c');
    expect(first.received).toEqual(['update', 'acknowledged']);
  },
);

test.for([
  { documentName: PAGE, count: 40, waitMs: 10 },
  { documentName: PAGE, count: 80, waitMs: 20 },
  { documentName: PAGE, count: 500, waitMs: 100 },
  { documentName: SYSTEM_DOC_NAME, count: 40, waitMs: 40 },
  { documentName: SYSTEM_DOC_NAME, count: 80, waitMs: 80 },
])(
  '$count windows on $documentName get the changes of $waitMs ms together',
  async ({ documentName, count, waitMs }) => {
    const { windows, document } = await openWindows(hocuspocus, documentName, count);

    write(document, 'a');
    write(document, 'b');
    document.awareness.setLocalState({ user: 'one' });
    vi.advanceTimersByTime(waitMs - 1);
    document.awareness.setLocalState({ user: 'two' });
    expect(windows.flatMap(({ received }) => received)).toEqual([]);

    vi.advanceTimersByTime(1);

    for (const { received, stateOf } of windows) {
      expect(received).toEqual(['update', 'presence']);
      expect(stateOf(document.awareness.clientID)).toEqual({ user: 'two' });
    }
    expect(textsOf(windows)).toEqual(['ab']);
  },
);

test("an agent's write reaches a crowd on its own, apart from what people type around it", async () => {
  const { windows, document } = await openWindows(hocuspocus, PAGE, CROWD);

  write(document, 'person, ');
  document.transact(() => {
    write(document, 'agent, ');
    publishAgentFlash(document, {
      agentId: AGENT,
      timestamp: Date.now(),
      type: 'insert',
      description: 'Added',
    });
  });
  write(document, 'person again');
  vi.advanceTimersByTime(100);

  expect(windows.map(({ textAfterUpdate }) => textAfterUpdate)).toEqual(
    windows.map(() => ['person, ', 'person, agent, ', 'person, agent, person again']),
  );
});

test.for([FEW, CROWD])(
  'each of %i windows sees that an agent wrote, however short the write',
  async (count) => {
    const { windows } = await openWindows(hocuspocus, SYSTEM_DOC_NAME, count);
    const broadcaster = new AgentPresenceBroadcaster(hocuspocus);

    broadcaster.setPresence(AGENT, { ...WRITING, ts: Date.now() });
    broadcaster.touchMode(AGENT, 'idle');
    vi.advanceTimersByTime(2_000);
    broadcaster.destroy();

    expect(windows.map(modesSeen)).toEqual(windows.map(() => ['writing', 'idle']));
  },
);

test('a crowd that shrinks during a short write still sees that the agent wrote', async () => {
  const { windows } = await openWindows(hocuspocus, SYSTEM_DOC_NAME, CROWD);
  const staying = windows.slice(0, 10);
  const broadcaster = new AgentPresenceBroadcaster(hocuspocus);

  broadcaster.setPresence(AGENT, { ...WRITING, ts: Date.now() });
  for (const { leave } of windows.slice(10)) leave();
  broadcaster.touchMode(AGENT, 'idle');
  vi.advanceTimersByTime(2_000);
  broadcaster.destroy();

  expect(staying.map(modesSeen)).toEqual(staying.map(() => ['writing', 'idle']));
});

test('a crowd sees the last write of an agent that goes away right after it', async () => {
  const { windows } = await openWindows(hocuspocus, SYSTEM_DOC_NAME, CROWD);
  const broadcaster = new AgentPresenceBroadcaster(hocuspocus);

  broadcaster.setPresence(AGENT, { ...WRITING, ts: Date.now() });
  broadcaster.touchMode(AGENT, 'idle');
  broadcaster.clearPresence(AGENT);
  vi.advanceTimersByTime(2_000);
  broadcaster.destroy();

  expect(windows.map(modesSeen)).toEqual(windows.map(() => ['writing', 'gone']));
});

test('an agent that writes again right away stays marked as writing', async () => {
  const { windows } = await openWindows(hocuspocus, SYSTEM_DOC_NAME, CROWD);
  const broadcaster = new AgentPresenceBroadcaster(hocuspocus);

  broadcaster.setPresence(AGENT, { ...WRITING, ts: Date.now() });
  broadcaster.touchMode(AGENT, 'idle');
  vi.advanceTimersByTime(500);
  broadcaster.setPresence(AGENT, { ...WRITING, ts: Date.now() });
  vi.advanceTimersByTime(2_000);
  broadcaster.destroy();

  expect(windows.map((window) => modesSeen(window).at(-1))).toEqual(windows.map(() => 'writing'));
  expect(windows.flatMap(modesSeen)).not.toContain('idle');
});

test('an agent whose write ends after its connection closed is kept as active', async () => {
  await openWindows(hocuspocus, SYSTEM_DOC_NAME, CROWD);
  const broadcaster = new AgentPresenceBroadcaster(hocuspocus);

  broadcaster.setPresence(AGENT, { ...WRITING, ts: Date.now() });
  const closedAt = Date.now();
  vi.advanceTimersByTime(100);
  broadcaster.touchMode(AGENT, 'idle');
  broadcaster.clearPresence(AGENT, { untouchedSince: closedAt });
  vi.advanceTimersByTime(2_000);
  broadcaster.destroy();

  expect(broadcaster.getPresenceMap()).toMatchObject({ [AGENT]: { mode: 'idle' } });
});

test('an agent whose connection closed after its write is not kept as active', async () => {
  await openWindows(hocuspocus, SYSTEM_DOC_NAME, CROWD);
  const broadcaster = new AgentPresenceBroadcaster(hocuspocus);

  broadcaster.setPresence(AGENT, { ...WRITING, ts: Date.now() });
  broadcaster.touchMode(AGENT, 'idle');
  const closedAt = Date.now();
  vi.advanceTimersByTime(2_000);
  broadcaster.clearPresence(AGENT, { untouchedSince: closedAt });
  broadcaster.destroy();

  expect(broadcaster.getPresenceMap()).toEqual({});
});

test('a window that is gone says goodbye once, also when others see its presence go', async () => {
  const { windows, document } = await openWindows(hocuspocus, PAGE, FEW);
  const [leaving] = windows;
  leaving?.announce('Ada');
  await until(() => document.awareness.getStates().size > 0, 'the presence of Ada');
  let goodbyes = 0;
  for (const connection of document.getConnections())
    connection.onClose(() => {
      goodbyes += 1;
    });

  leaving?.leave();

  expect(goodbyes).toBe(1);
  expect(windowsOn(hocuspocus, PAGE)).toBe(FEW - 1);
});

test('a window that is closing no longer counts once a change is sent', async () => {
  const { windows, document } = await openWindows(hocuspocus, PAGE, FEW + 1);
  const staying = windows.slice(0, FEW);
  windows.at(-1)?.startLeaving();

  write(document, 'a');
  vi.advanceTimersByTime(100);
  expect(textsOf(staying)).toEqual(['a']);
  write(document, 'b');

  expect(textsOf(staying)).toEqual(['ab']);
});

test('a crowd that shrinks to a few windows gets the waiting changes before later ones', async () => {
  const { windows, document } = await openWindows(hocuspocus, PAGE, CROWD);
  const staying = windows.slice(0, FEW);
  write(document, 'a');
  expect(textsOf(staying)).toEqual(['']);

  for (const { leave } of windows.slice(FEW)) leave();

  expect(textsOf(staying)).toEqual(['a']);
  write(document, 'b');
  expect(textsOf(staying)).toEqual(['ab']);
});
