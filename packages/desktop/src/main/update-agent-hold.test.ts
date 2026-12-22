import { describe, expect, test } from 'vitest';
import type { UpdateHoldReply, UpdateHoldRequest } from './agents/agent-host.ts';
import {
  AGENT_HOLD_FIRST_REPORT_MS,
  AGENT_HOLD_STOPPED_MS,
  createAgentHold,
  type HoldEffect,
  type HoldEvent,
  type HoldState,
  stepAgentHold,
} from './update-agent-hold.ts';

const chat = {
  threadId: 'thread-1',
  brain: { kind: 'folder', projectId: 'notes' },
  title: 'Refactor the parser',
  why: 'working',
} as const;

const report = (reply: UpdateHoldReply): HoldEvent => ({ kind: 'report', reply });

const rows: readonly {
  readonly name: string;
  readonly from: HoldState;
  readonly event: HoldEvent;
  readonly to: HoldState;
  readonly effects: readonly HoldEffect[];
}[] = [
  {
    name: 'waiting starts by asking the host to wait and arming the first-report bound',
    from: { kind: 'idle' },
    event: { kind: 'until-quiet' },
    to: { kind: 'waiting', heard: false, stopping: false },
    effects: [
      { kind: 'send', request: 'wait' },
      { kind: 'arm', timer: 'first-report' },
    ],
  },
  {
    name: 'the first snapshot disarms the bound and lists the chats',
    from: { kind: 'waiting', heard: false, stopping: false },
    event: report({ kind: 'waiting', chats: [chat] }),
    to: { kind: 'waiting', heard: true, stopping: false },
    effects: [
      { kind: 'disarm', timer: 'first-report' },
      { kind: 'waiting', chats: [chat] },
    ],
  },
  {
    name: 'a later snapshot only lists the chats',
    from: { kind: 'waiting', heard: true, stopping: false },
    event: report({ kind: 'waiting', chats: [] }),
    to: { kind: 'waiting', heard: true, stopping: false },
    effects: [{ kind: 'waiting', chats: [] }],
  },
  {
    name: 'ready while waiting means quiet',
    from: { kind: 'waiting', heard: true, stopping: false },
    event: report({ kind: 'ready' }),
    to: { kind: 'quiet' },
    effects: [{ kind: 'settle-quiet', outcome: 'quiet' }],
  },
  {
    name: 'ready as the first answer disarms the bound and means quiet',
    from: { kind: 'waiting', heard: false, stopping: false },
    event: report({ kind: 'ready' }),
    to: { kind: 'quiet' },
    effects: [
      { kind: 'disarm', timer: 'first-report' },
      { kind: 'settle-quiet', outcome: 'quiet' },
    ],
  },
  {
    name: 'a host that goes away while waiting lets the relaunch proceed',
    from: { kind: 'waiting', heard: true, stopping: false },
    event: report({ kind: 'host-gone' }),
    to: { kind: 'gone' },
    effects: [{ kind: 'settle-quiet', outcome: 'host-gone' }],
  },
  {
    name: 'a host silent past the first-report bound lets the relaunch proceed',
    from: { kind: 'waiting', heard: false, stopping: false },
    event: { kind: 'timer', timer: 'first-report' },
    to: { kind: 'gone' },
    effects: [
      { kind: 'silent', timer: 'first-report' },
      { kind: 'settle-quiet', outcome: 'host-gone' },
    ],
  },
  {
    name: 'a stale first-report bound after the host answered changes nothing',
    from: { kind: 'waiting', heard: true, stopping: false },
    event: { kind: 'timer', timer: 'first-report' },
    to: { kind: 'waiting', heard: true, stopping: false },
    effects: [],
  },
  {
    name: 'a host that starts its final save while waiting arms the outer bound',
    from: { kind: 'waiting', heard: false, stopping: false },
    event: report({ kind: 'stopping', stopBy: 0 }),
    to: { kind: 'waiting', heard: true, stopping: true },
    effects: [
      { kind: 'disarm', timer: 'first-report' },
      { kind: 'arm', timer: 'stop-deadline' },
    ],
  },
  {
    name: 'a final save past the outer bound while waiting lets the relaunch proceed',
    from: { kind: 'waiting', heard: true, stopping: true },
    event: { kind: 'timer', timer: 'stop-deadline' },
    to: { kind: 'gone' },
    effects: [
      { kind: 'silent', timer: 'stop-deadline' },
      { kind: 'settle-quiet', outcome: 'host-gone' },
    ],
  },
  {
    name: 'Relaunch now while waiting ends the wait without asking the host to stop yet',
    from: { kind: 'waiting', heard: true, stopping: false },
    event: { kind: 'escalate' },
    to: { kind: 'escalated' },
    effects: [{ kind: 'settle-quiet', outcome: 'escalated' }],
  },
  {
    name: 'Relaunch now before the first snapshot also disarms the first-report bound',
    from: { kind: 'waiting', heard: false, stopping: false },
    event: { kind: 'escalate' },
    to: { kind: 'escalated' },
    effects: [
      { kind: 'disarm', timer: 'first-report' },
      { kind: 'settle-quiet', outcome: 'escalated' },
    ],
  },
  {
    name: 'Relaunch now during a final save disarms the outer bound without asking the host to stop',
    from: { kind: 'waiting', heard: true, stopping: true },
    event: { kind: 'escalate' },
    to: { kind: 'escalated' },
    effects: [
      { kind: 'disarm', timer: 'stop-deadline' },
      { kind: 'settle-quiet', outcome: 'escalated' },
    ],
  },
  {
    name: 'Relaunch now outside a wait does nothing',
    from: { kind: 'quiet' },
    event: { kind: 'escalate' },
    to: { kind: 'quiet' },
    effects: [],
  },
  {
    name: 'cancel while waiting releases the host and ends the wait',
    from: { kind: 'waiting', heard: true, stopping: false },
    event: { kind: 'cancel' },
    to: { kind: 'idle' },
    effects: [
      { kind: 'disarm', timer: 'first-report' },
      { kind: 'send', request: 'release' },
      { kind: 'settle-quiet', outcome: 'cancelled' },
    ],
  },
  {
    name: 'cancel once stopping began is refused',
    from: { kind: 'stopping', heard: true },
    event: { kind: 'cancel' },
    to: { kind: 'stopping', heard: true },
    effects: [],
  },
  {
    name: 'awaiting the stop after a quiet wait settles at once',
    from: { kind: 'quiet' },
    event: { kind: 'stopped' },
    to: { kind: 'quiet' },
    effects: [{ kind: 'settle-stopped', outcome: 'stopped' }],
  },
  {
    name: 'awaiting the stop with nothing asked yet asks the host to stop under both bounds',
    from: { kind: 'idle' },
    event: { kind: 'stopped' },
    to: { kind: 'stopping', heard: false },
    effects: [
      { kind: 'send', request: 'stop' },
      { kind: 'arm', timer: 'first-report' },
      { kind: 'arm', timer: 'stop-deadline' },
    ],
  },
  {
    name: 'awaiting the stop after Relaunch now asks the host to stop under both bounds',
    from: { kind: 'escalated' },
    event: { kind: 'stopped' },
    to: { kind: 'stopping', heard: false },
    effects: [
      { kind: 'send', request: 'stop' },
      { kind: 'arm', timer: 'first-report' },
      { kind: 'arm', timer: 'stop-deadline' },
    ],
  },
  {
    name: 'an install that ends early after Relaunch now releases the host without stopping it',
    from: { kind: 'escalated' },
    event: { kind: 'release' },
    to: { kind: 'idle' },
    effects: [{ kind: 'send', request: 'release' }],
  },
  {
    name: 'a host that goes away after Relaunch now answers the later stop at once',
    from: { kind: 'escalated' },
    event: report({ kind: 'host-gone' }),
    to: { kind: 'gone' },
    effects: [],
  },
  {
    name: 'awaiting a stop the host already finished settles at once',
    from: { kind: 'stopped' },
    event: { kind: 'stopped' },
    to: { kind: 'stopped' },
    effects: [{ kind: 'settle-stopped', outcome: 'stopped' }],
  },
  {
    name: 'stopping progress disarms the first-report bound',
    from: { kind: 'stopping', heard: false },
    event: report({ kind: 'stopping', stopBy: 15_000 }),
    to: { kind: 'stopping', heard: true },
    effects: [{ kind: 'disarm', timer: 'first-report' }],
  },
  {
    name: 'ready while stopping settles the stop',
    from: { kind: 'stopping', heard: true },
    event: report({ kind: 'ready' }),
    to: { kind: 'stopped' },
    effects: [
      { kind: 'disarm', timer: 'stop-deadline' },
      { kind: 'settle-stopped', outcome: 'stopped' },
    ],
  },
  {
    name: 'the outer bound gives up on the stop',
    from: { kind: 'stopping', heard: true },
    event: { kind: 'timer', timer: 'stop-deadline' },
    to: { kind: 'gone' },
    effects: [
      { kind: 'silent', timer: 'stop-deadline' },
      { kind: 'settle-stopped', outcome: 'timed-out' },
    ],
  },
  {
    name: 'a host that goes away while stopping settles the stop',
    from: { kind: 'stopping', heard: true },
    event: report({ kind: 'host-gone' }),
    to: { kind: 'gone' },
    effects: [
      { kind: 'disarm', timer: 'stop-deadline' },
      { kind: 'settle-stopped', outcome: 'host-gone' },
    ],
  },
  {
    name: 'a gone host answers the stop at once',
    from: { kind: 'gone' },
    event: { kind: 'stopped' },
    to: { kind: 'gone' },
    effects: [{ kind: 'settle-stopped', outcome: 'host-gone' }],
  },
  {
    name: 'release after the host stopped asks it to open the gate',
    from: { kind: 'stopped' },
    event: { kind: 'release' },
    to: { kind: 'idle' },
    effects: [{ kind: 'send', request: 'release' }],
  },
  {
    name: 'release with nothing held sends nothing',
    from: { kind: 'idle' },
    event: { kind: 'release' },
    to: { kind: 'idle' },
    effects: [],
  },
  {
    name: 'release of a silent host still asks it to open the gate',
    from: { kind: 'gone' },
    event: { kind: 'release' },
    to: { kind: 'idle' },
    effects: [{ kind: 'send', request: 'release' }],
  },
];

describe('stepAgentHold', () => {
  test.for(rows)('$name', ({ from, event, to, effects }) => {
    expect(stepAgentHold(from, event)).toEqual({ state: to, effects });
  });
});

function fakeHost() {
  const sent: UpdateHoldRequest[] = [];
  let listener: (reply: UpdateHoldReply) => void = () => {};
  return {
    sent,
    host: {
      update(request: UpdateHoldRequest, onReport: (reply: UpdateHoldReply) => void) {
        sent.push(request);
        listener = onReport;
      },
    },
    reply: (reply: UpdateHoldReply) => listener(reply),
  };
}

function fakeDefer() {
  let now = 0;
  const pending = new Set<{ at: number; fn: () => void }>();
  return {
    defer(fn: () => void, ms: number) {
      const timer = { at: now + ms, fn };
      pending.add(timer);
      return () => {
        pending.delete(timer);
      };
    },
    advance(ms: number) {
      now += ms;
      for (const timer of [...pending].sort((a, b) => a.at - b.at)) {
        if (timer.at > now) continue;
        pending.delete(timer);
        timer.fn();
      }
    },
    live: () => pending.size,
  };
}

const quietLog = { warn: () => {} };

describe('createAgentHold', () => {
  test('a wait reports the waiting chats in the renderer shape and settles quiet when the host is ready', async () => {
    const host = fakeHost();
    const clock = fakeDefer();
    const hold = createAgentHold({ host: host.host, defer: clock.defer, log: quietLog });
    const snapshots: unknown[] = [];
    const quiet = hold.untilQuiet({ onWaiting: (chats) => snapshots.push(chats) });
    host.reply({ kind: 'waiting', chats: [chat] });
    host.reply({ kind: 'ready' });
    expect(await quiet).toBe('quiet');
    expect(snapshots).toEqual([[chat]]);
    expect(await hold.stopped()).toBe('stopped');
    expect(host.sent).toEqual(['wait']);
    expect(clock.live()).toBe(0);
  });

  test('a host that never answers lets the relaunch proceed after the first-report bound', async () => {
    const host = fakeHost();
    const clock = fakeDefer();
    const hold = createAgentHold({ host: host.host, defer: clock.defer, log: quietLog });
    const quiet = hold.untilQuiet({ onWaiting: () => {} });
    clock.advance(AGENT_HOLD_FIRST_REPORT_MS - 1);
    let settled: unknown = 'pending';
    void quiet.then((outcome) => {
      settled = outcome;
    });
    await Promise.resolve();
    expect(settled).toBe('pending');
    clock.advance(1);
    expect(await quiet).toBe('host-gone');
  });

  test('a stop the host never finishes gives up at the outer bound', async () => {
    const host = fakeHost();
    const clock = fakeDefer();
    const hold = createAgentHold({ host: host.host, defer: clock.defer, log: quietLog });
    const stopped = hold.stopped();
    host.reply({ kind: 'stopping', stopBy: 15_000 });
    clock.advance(AGENT_HOLD_STOPPED_MS);
    expect(await stopped).toBe('timed-out');
    hold.release();
    expect(host.sent).toEqual(['stop', 'release']);
  });

  test('a final save the host never finishes while waiting lets the relaunch proceed at the outer bound', async () => {
    const host = fakeHost();
    const clock = fakeDefer();
    const hold = createAgentHold({ host: host.host, defer: clock.defer, log: quietLog });
    const quiet = hold.untilQuiet({ onWaiting: () => {} });
    host.reply({ kind: 'stopping', stopBy: 0 });
    clock.advance(AGENT_HOLD_STOPPED_MS - 1);
    let settled: unknown = 'pending';
    void quiet.then((outcome) => {
      settled = outcome;
    });
    await Promise.resolve();
    expect(settled).toBe('pending');
    clock.advance(1);
    await Promise.resolve();
    expect(settled).toBe('host-gone');
    expect(await hold.stopped()).toBe('host-gone');
    expect(clock.live()).toBe(0);
  });

  test('a final save the host finishes while waiting leaves no bound armed', async () => {
    const host = fakeHost();
    const clock = fakeDefer();
    const hold = createAgentHold({ host: host.host, defer: clock.defer, log: quietLog });
    const quiet = hold.untilQuiet({ onWaiting: () => {} });
    host.reply({ kind: 'stopping', stopBy: 0 });
    host.reply({ kind: 'ready' });
    expect(await quiet).toBe('quiet');
    expect(clock.live()).toBe(0);
    hold.release();
    const again = hold.untilQuiet({ onWaiting: () => {} });
    host.reply({ kind: 'waiting', chats: [chat] });
    clock.advance(AGENT_HOLD_STOPPED_MS);
    expect(hold.cancel()).toBe(true);
    expect(await again).toBe('cancelled');
  });

  test('cancel is accepted only while waiting', async () => {
    const host = fakeHost();
    const hold = createAgentHold({ host: host.host, defer: fakeDefer().defer, log: quietLog });
    const quiet = hold.untilQuiet({ onWaiting: () => {} });
    host.reply({ kind: 'waiting', chats: [chat] });
    expect(hold.cancel()).toBe(true);
    expect(await quiet).toBe('cancelled');
    expect(hold.cancel()).toBe(false);
    const again = hold.untilQuiet({ onWaiting: () => {} });
    hold.escalate();
    expect(await again).toBe('escalated');
    expect(hold.cancel()).toBe(false);
    expect(host.sent).toEqual(['wait', 'release', 'wait']);
  });
});
