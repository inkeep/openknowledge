import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ThreadEvent,
  ThreadInfo,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  cleanUpAfterEachTest,
  internals,
  makeManager,
  type RequestingAgentOptions,
  setup as setupTest,
  tmp,
  waitUntil,
  writeRequestingAgentEntry,
} from './thread-manager.test-helper.ts';
import { type AcpThreadManager, MAX_QUEUED_PROMPTS } from './thread-manager.ts';

const beforeQueuedUpdates = vi.hoisted(() => ({ fn: null as null | (() => void) }));

vi.mock('node:timers/promises', async (orig) => {
  const real = await orig<typeof import('node:timers/promises')>();
  return {
    ...real,
    setImmediate: (...args: Parameters<typeof real.setImmediate>) => {
      const run = beforeQueuedUpdates.fn;
      beforeQueuedUpdates.fn = null;
      run?.();
      return real.setImmediate(...args);
    },
  };
});

cleanUpAfterEachTest();

describe('AcpThreadManager steering into the running turn', () => {
  type Collected = Array<{ seq: number; event: ThreadEvent }>;
  type UserMessage = Extract<ThreadEvent, { kind: 'user_message' }>;
  const agentText = (events: Collected): string =>
    events
      .map((e) => e.event)
      .filter((e) => e.kind === 'session_update')
      .map((e) => {
        const update = (e as { update?: { sessionUpdate?: string; content?: { text?: string } } })
          .update;
        return update?.sessionUpdate === 'agent_message_chunk' ? (update.content?.text ?? '') : '';
      })
      .join('');
  const userMessageEvents = (events: Collected): Array<{ seq: number; event: UserMessage }> =>
    events.flatMap((e) =>
      e.event.kind === 'user_message' ? [{ seq: e.seq, event: e.event }] : [],
    );
  const userMessages = (events: Collected): string[] =>
    userMessageEvents(events).map((e) => e.event.content);
  const stopReasons = (events: Collected): string[] =>
    events
      .map((e) => e.event)
      .filter((e): e is Extract<ThreadEvent, { kind: 'turn_ended' }> => e.kind === 'turn_ended')
      .map((e) => e.stopReason);
  const turnsStarted = (events: Collected): number =>
    events.filter((e) => e.event.kind === 'turn_started').length;
  const turnAndStatusTrail = (events: Collected): string[] =>
    events.flatMap((e) =>
      e.event.kind === 'turn_started' || e.event.kind === 'turn_ended'
        ? [e.event.kind]
        : e.event.kind === 'status'
          ? [`status:${e.event.status}`]
          : [],
    );

  const STEERABLE_PROMPT_BODY = (releasePath: string): string => `
  const fs = await import('node:fs');
  const text = (msg.params.prompt ?? []).map((b) => b.text ?? '').join('');
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ran:' + text + ';' } });
  globalThis.running = (globalThis.running ?? 0) + 1;
  try {
    if (text.includes('ASK')) {
      await request('session/request_permission', {
        toolCall: { toolCallId: 'w1', title: 'Write asked.txt', kind: 'edit' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
    }
    if (text.includes('WAIT')) {
      while (!fs.existsSync(${JSON.stringify(releasePath)})) {
        if (cancelled) {
          finishCancelled();
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    finish();
  } finally {
    globalThis.running -= 1;
  }
`;

  const STEERING_BODY = (releasePath: string): string => `
  const fs = await import('node:fs');
  const blocks = msg.params.prompt ?? [];
  const text = blocks.map((b) => b.text ?? '').join('');
  const optedIn = msg.params._meta?.steering?.idleBehavior === 'promptRequired';
  const inject = () => {
    notify({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'steered:' + text + '[' + blocks.map((b) => b.type).join(',') + '];',
      },
    });
    reply({ outcome: 'injected' });
  };
  const injectAfterAnswer = () =>
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { outcome: 'injected' } }) +
        '\\n' +
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'steered:' + text + '[' + blocks.map((b) => b.type).join(',') + '];' },
            },
          },
        }) +
        '\\n',
    );
  const handBack = () => {
    globalThis.handedBack = (globalThis.handedBack ?? 0) + 1;
    reply(
      optedIn
        ? { outcome: 'promptRequired', reason: 'noRunningTurn' }
        : { outcome: 'startedNewTurn' },
    );
  };
  if (text.includes('EXIT')) process.exit(1);
  if (text.includes('SILENT')) return;
  if (text.includes('SLOW')) {
    while ((globalThis.handedBack ?? 0) === 0) await new Promise((r) => setTimeout(r, 20));
    return handBack();
  }
  if (text.includes('HOLD')) {
    while (!cancelled) await new Promise((r) => setTimeout(r, 20));
    if (text.includes('INJECT')) {
      while (!fs.existsSync(${JSON.stringify(releasePath)})) await new Promise((r) => setTimeout(r, 20));
      return injectAfterAnswer();
    }
    return handBack();
  }
  if (text.includes('REJECT')) return refuse('steering refused');
  if (text.includes('FAIL')) return reply({ outcome: 'failed' });
  if (text.includes('RETURN')) {
    fs.writeFileSync(${JSON.stringify(releasePath)}, 'go');
    while (!fs.existsSync(${JSON.stringify(`${releasePath}.return`)})) await new Promise((r) => setTimeout(r, 20));
    return handBack();
  }
  if (text.includes('AFTER')) {
    fs.writeFileSync(${JSON.stringify(releasePath)}, 'go');
    while ((globalThis.running ?? 0) > 0) await new Promise((r) => setTimeout(r, 5));
    return handBack();
  }
  if (text.includes('LATE') || (globalThis.running ?? 0) === 0) return handBack();
  inject();
`;

  async function runningTurn(
    agent: { id: string; promptBody: (releasePath: string) => string } & Pick<
      RequestingAgentOptions,
      'initMeta'
    > & { steeringBody?: (releasePath: string) => string },
    firstPrompt: string,
    extra?: Parameters<typeof makeManager>[2],
    resources = { tmp, makeManager, waitUntil },
  ): Promise<{
    manager: AcpThreadManager;
    threadId: string;
    contentDir: string;
    localDir: string;
    events: Collected;
    infos: ThreadInfo[];
    release: () => void;
    handBack: () => void;
    wire: () => string[];
    received: () => string[];
  }> {
    const { tmp, makeManager, waitUntil } = resources;
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    const wireLog = join(localDir, 'wire.log');
    writeRequestingAgentEntry(localDir, agent.id, agent.promptBody(releasePath), {
      initMeta: agent.initMeta,
      steeringBody: agent.steeringBody?.(releasePath),
      wireLog,
    });
    const manager = makeManager(contentDir, localDir, extra);
    const info = await manager.createThread({ agent: { source: 'custom', id: agent.id } });
    const events: Collected = [];
    const infos: ThreadInfo[] = [];
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') events.push({ seq: frame.seq, event: frame.event });
      if (frame.op === 'events') {
        for (const [i, event] of frame.events.entries()) {
          events.push({ seq: frame.fromSeq + i, event });
        }
      }
      if (frame.op === 'info') infos.push(frame.info);
    });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, firstPrompt);
    await waitUntil(
      () => agentText(events).includes(`${firstPrompt};`),
      10_000,
      'the first prompt to reach the agent',
    );
    const wire = (): string[] => readFileSync(wireLog, 'utf8').trim().split('\n');
    return {
      manager,
      threadId: info.threadId,
      contentDir,
      localDir,
      events,
      infos,
      release: () => writeFileSync(releasePath, 'go'),
      handBack: () => writeFileSync(`${releasePath}.return`, 'go'),
      wire,
      received: () => readFileSync(`${releasePath}.received`, 'utf8').trim().split('\n'),
    };
  }

  const steerableAgent = {
    id: 'steerable-agent',
    promptBody: STEERABLE_PROMPT_BODY,
    steeringBody: STEERING_BODY,
    initMeta: { steering: { supported: true } },
  };
  const steerableTurn = (
    firstPrompt = 'WAIT at the gate',
    extra?: Parameters<typeof makeManager>[2],
  ) => runningTurn(steerableAgent, firstPrompt, extra);

  const turnsEnded = (events: Collected, count: number, ms = 20_000): Promise<void> =>
    waitUntil(
      () => stopReasons(events).length === count,
      ms,
      `${count} turn ends; got ${JSON.stringify(turnAndStatusTrail(events))}`,
    );

  test('an agent that advertises steering is labelled as steered into the turn', async () => {
    const { manager, threadId } = await steerableTurn();
    expect(manager.getInfo(threadId)?.steerMode).toBe('into-turn');
    await manager.closeThread(threadId);
  }, 40_000);

  test('an agent that advertises nothing is labelled as stopped and re-sent, and the label is not saved', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeRequestingAgentEntry(localDir, 'plain-agent', 'finish();');
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'plain-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    expect(manager.getInfo(info.threadId)?.steerMode).toBe('stop-and-send');
    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(() => !internals(manager).turnActive(info.threadId), 10_000, 'the turn to end');
    await manager.closeThread(info.threadId);

    const reopened = makeManager(contentDir, localDir);
    await reopened.init();
    expect(reopened.getInfo(info.threadId)).toBeDefined();
    expect(reopened.getInfo(info.threadId)?.steerMode).toBeUndefined();
  }, 40_000);

  test('a steer reaches the running turn without stopping it', async () => {
    const { manager, threadId, events, infos, release, wire } = await steerableTurn();

    manager.steerPrompt(threadId, 'look at the tests too');
    expect(manager.getInfo(threadId)?.steer).toBeUndefined();
    await waitUntil(
      () => userMessages(events).length === 2,
      10_000,
      'the steer to be shown as delivered',
    );
    expect(agentText(events)).toContain('steered:look at the tests too[text];');
    expect(internals(manager).turnActive(threadId)).toBe(true);
    expect(manager.getInfo(threadId)?.status).toBe('running');
    expect(stopReasons(events)).toEqual([]);

    release();
    await turnsEnded(events, 1);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    expect(userMessages(events)).toEqual(['WAIT at the gate', 'look at the tests too']);
    expect(turnsStarted(events)).toBe(1);
    expect(stopReasons(events)).toEqual(['end_turn']);
    expect(wire()).not.toContain('session/cancel');
    expect(wire().filter((method) => method === 'session/prompt')).toHaveLength(1);
    expect(infos.length).toBeGreaterThan(0);
    expect(infos.filter((info) => info.steer !== undefined)).toEqual([]);
    expect(manager.getInfo(threadId)?.queue).toBeUndefined();

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steered slash command waits at the front of the queue and runs as the next turn', async () => {
    const { manager, threadId, events, release, wire } = await steerableTurn();
    manager.sendPrompt(threadId, 'queued behind');

    manager.steerPrompt(threadId, '/compact');
    expect(manager.getInfo(threadId)?.queue?.map((m) => [m.content, m.held])).toEqual([
      ['/compact', undefined],
      ['queued behind', undefined],
    ]);
    expect(internals(manager).turnActive(threadId)).toBe(true);

    release();
    await turnsEnded(events, 3);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    expect(userMessages(events)).toEqual(['WAIT at the gate', '/compact', 'queued behind']);
    expect(wire()).not.toContain('session/cancel');
    expect(wire()).not.toContain('_session/steering');
    expect(wire().filter((method) => method === 'session/prompt')).toHaveLength(3);

    await manager.closeThread(threadId);
  }, 40_000);

  test('Send now on a slash command after Stop replaces the waiting steer instead of sending it twice', async () => {
    const { manager, threadId, events } = await steerableTurn();
    manager.cancel(threadId);
    manager.sendPrompt(threadId, 'first after stop');
    manager.sendPrompt(threadId, '/compact');
    const [first, slash] = manager.getInfo(threadId)?.queue ?? [];
    if (first === undefined || slash === undefined) throw new Error('queue entries missing');

    expect(manager.sendQueuedNow(threadId, first.id)).toBe(true);
    expect(manager.getInfo(threadId)?.steer?.content).toBe('first after stop');
    expect(manager.sendQueuedNow(threadId, slash.id)).toBe(true);

    await waitUntil(
      () =>
        userMessages(events).length >= 3 &&
        manager.getInfo(threadId)?.status === 'ready' &&
        !internals(manager).turnActive(threadId),
      20_000,
      'the queue to drain',
    );

    expect(userMessages(events)).toEqual(['WAIT at the gate', '/compact', 'first after stop']);
    expect(manager.getInfo(threadId)?.queue).toBeUndefined();

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steered slash command is refused while the queue is full', async () => {
    const { manager, threadId } = await steerableTurn();
    for (let i = 0; i < MAX_QUEUED_PROMPTS; i += 1) {
      manager.sendPrompt(threadId, `queued ${i}`);
    }

    expect(() => manager.steerPrompt(threadId, '/compact')).toThrow(/already waiting/);
    expect(manager.getInfo(threadId)?.queue?.map((m) => m.content)).toEqual(
      Array.from({ length: MAX_QUEUED_PROMPTS }, (_, i) => `queued ${i}`),
    );

    await manager.closeThread(threadId);
  }, 40_000);

  test('steering a quiet agent neither holds back the stall notice nor restarts its count', async () => {
    const { manager, threadId } = await steerableTurn('WAIT at the gate', { turnStallMs: 400 });
    const firstSteerAt = Date.now();
    let flaggedWhileSteering = false;
    for (let sent = 0; sent < 8 && !flaggedWhileSteering; sent += 1) {
      manager.steerPrompt(threadId, `SILENT steer ${sent}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      flaggedWhileSteering = manager.getInfo(threadId)?.stalledSince !== undefined;
    }

    expect(flaggedWhileSteering).toBe(true);
    expect(manager.getInfo(threadId)?.stalledSince ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      firstSteerAt,
    );

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steer leaves a pending permission request waiting for its answer', async () => {
    const { manager, threadId, events, wire } = await steerableTurn('ASK then WAIT');
    await waitUntil(
      () => internals(manager).pendingPermissionCount(threadId) === 1,
      10_000,
      'the permission request',
    );

    manager.steerPrompt(threadId, 'one more thing');
    await waitUntil(
      () => agentText(events).includes('steered:one more thing[text];'),
      10_000,
      'the steer to reach the agent',
    );
    await waitUntil(() => userMessages(events).length === 2, 10_000, 'the steer to be shown');

    expect(internals(manager).pendingPermissionCount(threadId)).toBe(1);
    expect(events.filter((e) => e.event.kind === 'permission_resolved')).toEqual([]);
    expect(wire()).not.toContain('session/cancel');

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steer the agent hands back after its turn ended goes out next, ahead of the queue', async () => {
    const { manager, threadId, events, wire } = await steerableTurn();
    manager.sendPrompt(threadId, 'queued behind');

    manager.steerPrompt(threadId, 'AFTER the run');
    await turnsEnded(events, 3);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    expect(userMessages(events)).toEqual(['WAIT at the gate', 'AFTER the run', 'queued behind']);
    expect(stopReasons(events)).toEqual(['end_turn', 'end_turn', 'end_turn']);
    const trail = turnAndStatusTrail(events);
    const firstEnd = trail.indexOf('turn_ended');
    expect(trail.slice(firstEnd, firstEnd + 2)).toEqual(['turn_ended', 'turn_started']);
    expect(trail.filter((entry) => entry === 'status:ready')).toHaveLength(2);
    expect(wire()).not.toContain('session/cancel');
    expect(wire().filter((method) => method === '_session/steering')).toHaveLength(1);

    await manager.closeThread(threadId);
  }, 40_000);

  test.each([
    ['hands it back while its turn still runs', 'LATE addition'],
    ['reports that steering failed', 'FAIL this one'],
    ['rejects the steering request', 'REJECT this one'],
  ])(
    'a steer waits at the front of the queue when the agent %s',
    async (_when, steer) => {
      const { manager, threadId, events, release, wire } = await steerableTurn();
      manager.sendPrompt(threadId, 'queued behind');

      manager.steerPrompt(threadId, steer);
      await waitUntil(
        () => manager.getInfo(threadId)?.queue?.length === 2,
        10_000,
        'the steer to come back to the queue',
      );
      expect(
        (manager.getInfo(threadId)?.queue ?? []).map((m) => [m.content, m.held === true]),
      ).toEqual([
        [steer, false],
        ['queued behind', false],
      ]);
      expect(userMessages(events)).toEqual(['WAIT at the gate']);
      expect(internals(manager).turnActive(threadId)).toBe(true);
      expect(manager.getInfo(threadId)?.steer).toBeUndefined();

      release();
      await turnsEnded(events, 3);

      expect(userMessages(events)).toEqual(['WAIT at the gate', steer, 'queued behind']);
      expect(stopReasons(events)).toEqual(['end_turn', 'end_turn', 'end_turn']);
      expect(wire()).not.toContain('session/cancel');

      await manager.closeThread(threadId);
    },
    40_000,
  );

  test('two handed-back steers go out in the order they were sent when the later answer arrives first', async () => {
    const { manager, threadId, events, release, wire } = await steerableTurn();
    manager.sendPrompt(threadId, 'queued behind');

    manager.steerPrompt(threadId, 'SLOW first');
    manager.steerPrompt(threadId, 'LATE second');
    await waitUntil(
      () => manager.getInfo(threadId)?.queue?.length === 3,
      10_000,
      'both steers to come back to the queue',
    );
    expect((manager.getInfo(threadId)?.queue ?? []).map((m) => m.content)).toEqual([
      'SLOW first',
      'LATE second',
      'queued behind',
    ]);

    release();
    await turnsEnded(events, 4);

    expect(userMessages(events)).toEqual([
      'WAIT at the gate',
      'SLOW first',
      'LATE second',
      'queued behind',
    ]);
    expect(wire().filter((method) => method === '_session/steering')).toHaveLength(2);

    await manager.closeThread(threadId);
  }, 40_000);

  const ENDING_PROMPT_BODY = (releasePath: string): string => `
  const fs = await import('node:fs');
  const text = (msg.params.prompt ?? []).map((b) => b.text ?? '').join('');
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ran:' + text + ';' } });
  globalThis.running = (globalThis.running ?? 0) + 1;
  while (!fs.existsSync(${JSON.stringify(releasePath)})) await new Promise((r) => setTimeout(r, 20));
  globalThis.running -= 1;
  if (text.includes('EXIT')) process.exit(1);
  write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'the model is overloaded' } });
`;

  test.each([
    ['fails', 'WAIT then fail'],
    ['exits', 'WAIT then EXIT'],
  ])(
    'a steer the agent handed back is kept when its running prompt then %s',
    async (_how, firstPrompt) => {
      const { manager, threadId, events, release } = await runningTurn(
        { ...steerableAgent, id: 'ending-steerable-agent', promptBody: ENDING_PROMPT_BODY },
        firstPrompt,
      );

      manager.steerPrompt(threadId, 'LATE addition');
      await waitUntil(
        () => manager.getInfo(threadId)?.queue?.length === 1,
        10_000,
        'the steer to come back to the queue',
      );
      expect(userMessages(events)).toEqual([firstPrompt]);

      release();
      await waitUntil(() => !internals(manager).turnActive(threadId), 15_000, 'the turn to end');
      await waitUntil(
        () => ['exited', 'error'].includes(manager.getInfo(threadId)?.status ?? ''),
        15_000,
        'the chat to report the failure',
      );
      expect(userMessages(events)).toEqual([firstPrompt]);
      expect(
        (manager.getInfo(threadId)?.queue ?? []).map(({ content, held }) => ({ content, held })),
      ).toEqual([{ content: 'LATE addition', held: true }]);

      await manager.closeThread(threadId);
    },
    40_000,
  );

  test('a held handed-back steer behind a stalled steer is still kept, held, when a later steer comes back and the agent exits', async () => {
    const { manager, threadId, events, wire } = await runningTurn(
      {
        ...steerableAgent,
        id: 'exiting-steerable-agent',
        promptBody: (releasePath) => `
  if ((msg.params.prompt ?? []).some((b) => (b.text ?? '').includes('EXIT'))) process.exit(1);
  ${STEERABLE_PROMPT_BODY(releasePath)}`,
      },
      'WAIT at the gate',
      { steerStallMs: 1_000 },
    );

    manager.steerPrompt(threadId, 'HOLD first');
    manager.steerPrompt(threadId, 'SILENT second');
    await waitUntil(
      () => wire().filter((method) => method === '_session/steering').length === 2,
      10_000,
      'both steers to reach the agent',
    );
    manager.cancel(threadId);
    await waitUntil(
      () => manager.getInfo(threadId)?.queue?.[0]?.content === 'HOLD first',
      10_000,
      'the first steer to come back held',
    );
    manager.steerPrompt(threadId, 'EXIT parked');
    await waitUntil(
      () => ['exited', 'error'].includes(manager.getInfo(threadId)?.status ?? ''),
      20_000,
      'the agent to exit on the parked steer',
    );
    const sent = ['WAIT at the gate', 'EXIT parked', 'HOLD first', 'SILENT second'];
    const kept = () => [
      ...userMessages(events),
      ...(manager.getInfo(threadId)?.queue ?? []).map((m) => m.content),
    ];
    await waitUntil(
      () => sent.every((text) => kept().includes(text)),
      10_000,
      `every message to be shown or kept; got ${JSON.stringify(kept())}`,
    );

    for (const text of sent) {
      expect(
        kept().filter((m) => m === text),
        `${text} kept exactly once`,
      ).toHaveLength(1);
    }
    expect((manager.getInfo(threadId)?.queue ?? []).every((m) => m.held === true)).toBe(true);
    expect(userMessages(events)).not.toContain('HOLD first');
    expect(userMessages(events)).not.toContain('SILENT second');

    await manager.closeThread(threadId);
  }, 40_000);

  test('Stop while a steer is unanswered stops the turn and holds the steer with its attachments', async () => {
    const { manager, threadId, contentDir, events, wire } = await steerableTurn();
    writeFileSync(join(contentDir, 'notes.txt'), 'remember the tests');
    const attachments = [{ kind: 'file' as const, path: 'notes.txt', name: 'notes.txt' }];

    manager.steerPrompt(threadId, 'HOLD this thought', attachments);
    await waitUntil(
      () => wire().includes('_session/steering'),
      10_000,
      'the steer to reach the agent',
    );
    manager.cancel(threadId);

    await turnsEnded(events, 1);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    expect(stopReasons(events)).toEqual(['cancelled']);
    expect(manager.getInfo(threadId)?.queue).toMatchObject([
      { content: 'HOLD this thought', held: true, attachments },
    ]);
    expect(manager.getInfo(threadId)?.queue).toHaveLength(1);
    expect(userMessages(events)).toEqual(['WAIT at the gate']);
    expect(turnsStarted(events)).toBe(1);
    expect(wire().filter((method) => method === 'session/cancel')).toHaveLength(1);

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steer the agent took stays in the transcript when the chat closes right after', async () => {
    const { manager, threadId, events, wire } = await steerableTurn();

    let closing: Promise<void> | undefined;
    beforeQueuedUpdates.fn = () => {
      closing = manager.closeThread(threadId);
    };
    manager.steerPrompt(threadId, 'take this');
    await waitUntil(
      () => wire().includes('_session/steering'),
      10_000,
      'the steer to reach the agent',
    );
    await waitUntil(
      () => beforeQueuedUpdates.fn === null,
      10_000,
      'the chat to close as the answer is handled',
    );
    await closing;

    expect(userMessages(events)).toEqual(['WAIT at the gate', 'take this']);
  }, 40_000);

  test('a steer the agent takes after Stop is shown once and not kept in the queue', async () => {
    const { manager, threadId, events, wire, release } = await steerableTurn();

    manager.steerPrompt(threadId, 'HOLD then INJECT');
    await waitUntil(
      () => wire().includes('_session/steering'),
      10_000,
      'the steer to reach the agent',
    );
    manager.cancel(threadId);
    await waitUntil(
      () => internals(manager).openTurnRequests(threadId) === 1,
      10_000,
      'the opening prompt to settle while the steer is still open',
    );
    release();

    await turnsEnded(events, 1);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    const turnEnd = events.findIndex((e) => e.event.kind === 'turn_ended');
    expect(agentText(events.slice(0, turnEnd))).toContain('steered:HOLD then INJECT[text];');
    expect(stopReasons(events)).toEqual(['cancelled']);
    expect(userMessages(events)).toEqual(['WAIT at the gate', 'HOLD then INJECT']);
    expect(manager.getInfo(threadId)?.queue).toBeUndefined();
    expect(turnsStarted(events)).toBe(1);

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steer the agent hands back as Stop arrives is kept, held', async () => {
    const { manager, threadId, events, handBack, wire } = await steerableTurn();

    manager.steerPrompt(threadId, 'RETURN this one');
    await waitUntil(
      () => wire().includes('_session/steering'),
      10_000,
      'the steer to reach the agent',
    );
    await waitUntil(
      () => internals(manager).openTurnRequests(threadId) === 1,
      10_000,
      'the opening prompt to settle while the steer is still open',
    );
    onTestFinished(() => {
      beforeQueuedUpdates.fn = null;
    });
    beforeQueuedUpdates.fn = () => manager.cancel(threadId);
    handBack();
    await waitUntil(
      () =>
        beforeQueuedUpdates.fn === null &&
        !internals(manager).turnActive(threadId) &&
        turnAndStatusTrail(events).at(-1) === 'status:ready',
      20_000,
      'the handed-back steer and the Stop to settle',
    );

    expect(
      (manager.getInfo(threadId)?.queue ?? []).map(({ content, held }) => ({ content, held })),
    ).toEqual([{ content: 'RETURN this one', held: true }]);
    expect(userMessages(events)).not.toContain('RETURN this one');

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steer in flight when the agent exits is kept, held', async () => {
    const { manager, threadId, events } = await steerableTurn();

    manager.steerPrompt(threadId, 'EXIT before answering');
    await waitUntil(
      () => !internals(manager).turnActive(threadId),
      15_000,
      'the turn to end with the agent',
    );
    await waitUntil(
      () => internals(manager).child(threadId) === null,
      15_000,
      'the agent process to be gone',
    );

    await waitUntil(
      () => (manager.getInfo(threadId)?.queue ?? []).length === 1,
      10_000,
      `the steer to be kept; got ${JSON.stringify(turnAndStatusTrail(events))}`,
    );
    expect(userMessages(events)).toEqual(['WAIT at the gate']);
    expect(
      (manager.getInfo(threadId)?.queue ?? []).map(({ content, held }) => ({ content, held })),
    ).toEqual([{ content: 'EXIT before answering', held: true }]);
    await waitUntil(
      () => ['exited', 'error'].includes(manager.getInfo(threadId)?.status ?? ''),
      10_000,
      'the chat to report its agent gone',
    );

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steered message carries its attachments to the agent', async () => {
    const { manager, threadId, contentDir, events, wire } = await steerableTurn();
    writeFileSync(join(contentDir, 'notes.txt'), 'remember the tests');
    const attachments = [{ kind: 'file' as const, path: 'notes.txt', name: 'notes.txt' }];

    manager.steerPrompt(threadId, 'read this as well', attachments);
    await waitUntil(() => userMessages(events).length === 2, 10_000, 'the steer to be shown');

    expect(agentText(events)).toContain('read this as well[text,resource_link];');
    expect(userMessageEvents(events)[1]?.event).toMatchObject({
      content: 'read this as well',
      attachments: [{ name: 'notes.txt' }],
    });
    expect(wire()).not.toContain('session/cancel');

    await manager.closeThread(threadId);
  }, 40_000);

  test('Send now on a queued message reaches the running turn without stopping it', async () => {
    const { manager, threadId, events, release, wire } = await steerableTurn();
    manager.sendPrompt(threadId, 'patient one');
    manager.sendPrompt(threadId, 'jump the line');
    const target = (manager.getInfo(threadId)?.queue ?? [])[1];
    if (target === undefined) throw new Error('queue entry missing');

    expect(manager.sendQueuedNow(threadId, target.id)).toBe(true);
    expect((manager.getInfo(threadId)?.queue ?? []).map((m) => m.content)).toEqual(['patient one']);
    expect(manager.getInfo(threadId)?.steer).toBeUndefined();
    await waitUntil(() => userMessages(events).length === 2, 10_000, 'the steer to be shown');
    expect(agentText(events)).toContain('steered:jump the line[text];');
    expect(stopReasons(events)).toEqual([]);

    release();
    await turnsEnded(events, 2);

    expect(userMessages(events)).toEqual(['WAIT at the gate', 'jump the line', 'patient one']);
    expect(stopReasons(events)).toEqual(['end_turn', 'end_turn']);
    expect(wire()).not.toContain('session/cancel');

    await manager.closeThread(threadId);
  }, 40_000);

  test('Send now publishes the queue without the sent message before the agent answers the steer', async () => {
    const { manager, threadId, events, infos } = await steerableTurn();
    manager.sendPrompt(threadId, 'patient one');
    manager.sendPrompt(threadId, 'jump the line');
    const target = (manager.getInfo(threadId)?.queue ?? [])[1];
    if (target === undefined) throw new Error('queue entry missing');
    expect((infos.at(-1)?.queue ?? []).map((m) => m.content)).toEqual([
      'patient one',
      'jump the line',
    ]);

    expect(manager.sendQueuedNow(threadId, target.id)).toBe(true);

    expect(userMessages(events)).toEqual(['WAIT at the gate']);
    expect((infos.at(-1)?.queue ?? []).map((m) => m.content)).toEqual(['patient one']);

    await waitUntil(() => userMessages(events).length === 2, 10_000, 'the steer to be shown');
    await manager.closeThread(threadId);
  }, 40_000);

  test('two quick steers reach the agent in the order they were sent', async () => {
    const { manager, threadId, contentDir, events, wire } = await steerableTurn();
    writeFileSync(join(contentDir, 'notes.txt'), 'remember the tests');

    manager.steerPrompt(threadId, 'first with a file', [
      { kind: 'file', path: 'notes.txt', name: 'notes.txt' },
    ]);
    manager.steerPrompt(threadId, 'second without');
    await waitUntil(() => userMessages(events).length === 3, 10_000, 'both steers to be shown');

    const text = agentText(events);
    expect(text.indexOf('first with a file[text,resource_link];')).toBeGreaterThan(-1);
    expect(text.indexOf('first with a file[text,resource_link];')).toBeLessThan(
      text.indexOf('steered:second without[text];'),
    );
    expect(userMessages(events)).toEqual([
      'WAIT at the gate',
      'first with a file',
      'second without',
    ]);
    expect(wire()).not.toContain('session/cancel');

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steer the agent never answers goes out next once the run is over', async () => {
    const { manager, threadId, events, release, wire } = await steerableTurn('WAIT at the gate', {
      steerStallMs: 200,
    });

    manager.steerPrompt(threadId, 'SILENT treatment');
    await waitUntil(
      () => wire().includes('_session/steering'),
      10_000,
      'the steer to reach the agent',
    );
    release();

    await turnsEnded(events, 2);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    expect(userMessages(events)).toEqual(['WAIT at the gate', 'SILENT treatment']);
    expect(stopReasons(events)).toEqual(['end_turn', 'end_turn']);
    expect(agentText(events)).toContain('ran:SILENT treatment;');
    expect(wire()).not.toContain('session/cancel');
    expect(wire().filter((method) => method === '_session/steering')).toHaveLength(1);
    expect(manager.getInfo(threadId)?.queue).toBeUndefined();

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steer given up on while its attachment is still being read never reaches the agent as a steer', async () => {
    let readsStarted = 0;
    const { promise: readHeld, resolve: releaseRead } = Promise.withResolvers<void>();
    const { manager, threadId, contentDir, events, release, wire } = await steerableTurn(
      'WAIT at the gate',
      {
        steerStallMs: 200,
        readDocText: async () => {
          readsStarted += 1;
          await readHeld;
          return 'remember the tests';
        },
      },
    );
    writeFileSync(join(contentDir, 'notes.md'), 'remember the tests');
    const attachments = [{ kind: 'file' as const, path: 'notes.md', name: 'notes.md' }];

    manager.steerPrompt(threadId, 'SILENT while reading', attachments);
    await waitUntil(() => readsStarted === 1, 10_000, 'the steer to start reading its attachment');
    release();
    await waitUntil(
      () => readsStarted === 2,
      10_000,
      'the given-up steer to go out as the next prompt and read its attachment',
    );
    releaseRead();

    await turnsEnded(events, 2);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    expect(wire().filter((method) => method === '_session/steering')).toHaveLength(0);
    expect(turnsStarted(events)).toBe(2);
    expect(userMessages(events)).toEqual(['WAIT at the gate', 'SILENT while reading']);
    expect(stopReasons(events)).toEqual(['end_turn', 'end_turn']);
    expect(manager.getInfo(threadId)?.queue).toBeUndefined();

    await manager.closeThread(threadId);
  }, 40_000);

  test('Stop while a steer is still reading its attachment holds the steer and never sends it', async () => {
    const { promise: readHeld, resolve: releaseRead } = Promise.withResolvers<void>();
    let readsStarted = 0;
    const { manager, threadId, contentDir, events, wire } = await steerableTurn(
      'WAIT at the gate',
      {
        steerStallMs: 200,
        readDocText: async () => {
          readsStarted += 1;
          await readHeld;
          return 'remember the tests';
        },
      },
    );
    writeFileSync(join(contentDir, 'notes.md'), 'remember the tests');
    const attachments = [{ kind: 'file' as const, path: 'notes.md', name: 'notes.md' }];

    manager.steerPrompt(threadId, 'SILENT while reading', attachments);
    await waitUntil(() => readsStarted === 1, 10_000, 'the steer to start reading its attachment');
    manager.cancel(threadId);
    await turnsEnded(events, 1);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');
    const held = manager.getInfo(threadId)?.queue?.[0];
    expect(held).toMatchObject({ content: 'SILENT while reading', held: true });
    releaseRead();

    if (held === undefined) throw new Error('held steer missing');
    expect(manager.sendQueuedNow(threadId, held.id)).toBe(true);
    await turnsEnded(events, 2);

    expect(wire().filter((method) => method === '_session/steering')).toHaveLength(0);
    expect(stopReasons(events)).toEqual(['cancelled', 'end_turn']);
    expect(userMessages(events)).toEqual(['WAIT at the gate', 'SILENT while reading']);

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steer stopped while its attachment read comes back empty tells the user once, when it is sent', async () => {
    const { promise: readHeld, resolve: releaseRead } = Promise.withResolvers<void>();
    let readsStarted = 0;
    const { manager, threadId, contentDir, events } = await steerableTurn('WAIT at the gate', {
      steerStallMs: 200,
      readDocText: async () => {
        readsStarted += 1;
        if (readsStarted === 1) await readHeld;
        return null;
      },
    });
    writeFileSync(join(contentDir, 'notes.md'), 'remember the tests');
    const attachments = [{ kind: 'file' as const, path: 'notes.md', name: 'notes.md' }];
    const drops = () => events.filter((e) => e.event.kind === 'attachment_dropped');

    manager.steerPrompt(threadId, 'SILENT while reading', attachments);
    await waitUntil(() => readsStarted === 1, 10_000, 'the steer to start reading its attachment');
    manager.cancel(threadId);
    await turnsEnded(events, 1);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');
    const held = manager.getInfo(threadId)?.queue?.[0];
    expect(held).toMatchObject({ content: 'SILENT while reading', held: true });
    releaseRead();

    if (held === undefined) throw new Error('held steer missing');
    expect(manager.sendQueuedNow(threadId, held.id)).toBe(true);
    await turnsEnded(events, 2);

    expect(readsStarted).toBe(2);
    expect(drops().map((e) => e.event)).toEqual([
      expect.objectContaining({ kind: 'attachment_dropped', reason: 'file-unavailable' }),
    ]);

    await manager.closeThread(threadId);
  }, 40_000);

  const HAND_OFF_PROMPT_BODY = (releasePath: string): string => `
  const fs = await import('node:fs');
  const text = (msg.params.prompt ?? []).map((b) => b.text ?? '').join('');
  const say = (said) =>
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said } });
  const busy = (globalThis.active ?? 0) > 0;
  if (busy && text.includes('REJECT')) {
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'one prompt at a time' } });
    return;
  }
  say('ran:' + text + ';');
  if (!text.includes('KEEP')) globalThis.handOff?.();
  let handedOff = false;
  globalThis.handOff = () => {
    handedOff = true;
  };
  globalThis.active = (globalThis.active ?? 0) + 1;
  try {
    if (busy || text.includes('WAIT')) {
      while (!fs.existsSync(${JSON.stringify(releasePath)})) {
        if (cancelled) {
          finishCancelled();
          return;
        }
        if (handedOff) {
          finish();
          say('handed-off;');
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    if (text.includes('LAST')) say('last words;');
    if (text.includes('EXIT')) process.exit(1);
    if (text.includes('SUMMARIZE')) {
      process.stdout.write(
        [
          {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'summary;' } },
            },
          },
          { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } },
        ]
          .map((message) => JSON.stringify(message) + '\\n')
          .join(''),
      );
      return;
    }
    finish();
  } finally {
    globalThis.active -= 1;
  }
`;

  const handOffTurn = () =>
    runningTurn({ id: 'hand-off-agent', promptBody: HAND_OFF_PROMPT_BODY }, 'WAIT first', {
      agentCapabilities: (agentId) =>
        agentId === 'hand-off-agent' ? { steering: 'concurrent-prompt' } : {},
    });

  test('a steer sent as a second prompt keeps the turn running across the hand-off, and the update sent with its answer is stored before the turn ends', async () => {
    const { manager, threadId, events, release, wire } = await handOffTurn();
    expect(manager.getInfo(threadId)?.steerMode).toBe('into-turn');

    manager.steerPrompt(threadId, 'second thought, then SUMMARIZE');
    await waitUntil(
      () => agentText(events).includes('handed-off;'),
      10_000,
      'the first prompt to hand off',
    );
    await waitUntil(
      () => internals(manager).openTurnRequests(threadId) === 1,
      10_000,
      'the first prompt to settle',
    );

    expect(internals(manager).turnActive(threadId)).toBe(true);
    expect(manager.getInfo(threadId)?.status).toBe('running');
    expect(stopReasons(events)).toEqual([]);
    expect(turnAndStatusTrail(events).slice(-2)).toEqual(['turn_started', 'status:running']);

    release();
    await turnsEnded(events, 1);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');
    await waitUntil(
      () => agentText(events).includes('summary;'),
      10_000,
      'the update sent with the answer to be stored',
    );

    const ended = events.findIndex((e) => e.event.kind === 'turn_ended');
    expect(agentText(events.slice(0, ended))).toMatch(
      /WAIT first;ran:second thought, then SUMMARIZE;handed-off;summary;$/,
    );
    expect(userMessages(events)).toEqual(['WAIT first', 'second thought, then SUMMARIZE']);
    expect(turnsStarted(events)).toBe(1);
    expect(stopReasons(events)).toEqual(['end_turn']);
    expect(wire()).not.toContain('session/cancel');
    expect(wire().filter((method) => method === 'session/prompt')).toHaveLength(2);

    await manager.closeThread(threadId);
  }, 40_000);

  test('the last words of a steer sent as a second prompt stay in the one turn', async () => {
    const { manager, threadId, events, release } = await handOffTurn();

    manager.steerPrompt(threadId, 'LAST thought');
    await waitUntil(
      () => internals(manager).openTurnRequests(threadId) === 1,
      10_000,
      'the first prompt to hand off and settle',
    );
    release();

    await turnsEnded(events, 1);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    const turnEnd = events.findIndex((e) => e.event.kind === 'turn_ended');
    expect(agentText(events.slice(0, turnEnd))).toContain('last words;');
    expect(turnsStarted(events)).toBe(1);
    expect(stopReasons(events)).toEqual(['end_turn']);

    await manager.closeThread(threadId);
  }, 40_000);

  const PAIR_BODY = (releasePath: string): string => `
  const fs = await import('node:fs');
  const text = (msg.params.prompt ?? []).map((b) => b.text ?? '').join('');
  const label = /(delivered|returned|end_turn|error) ([AB])$/.exec(text);
  fs.appendFileSync(${JSON.stringify(`${releasePath}.received`)}, msg.method + ' ' + (label?.[0] ?? 'other') + '\\n');
  const send = (frames) => process.stdout.write(frames.map((f) => JSON.stringify(f) + '\\n').join(''));
  const ended = { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } };
  if (text.endsWith('OPEN')) {
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ran:OPEN;' } });
    while ((globalThis.parked ?? []).filter((f) => f.id !== undefined).length < 2) await new Promise((r) => setTimeout(r, 10));
    return send([ended]);
  }
  if (label === null || globalThis.released) return send([ended]);
  const optedIn = msg.params._meta?.steering?.idleBehavior === 'promptRequired';
  const outcome = label[1];
  if (outcome === 'error' && msg.method === 'session/prompt') {
    (globalThis.parked ??= []).push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'last words ' + label[0] + ';' } },
      },
    });
  }
  (globalThis.parked ??= []).push(
    outcome === 'delivered'
      ? { jsonrpc: '2.0', id: msg.id, result: { outcome: 'injected' } }
      : outcome === 'returned'
        ? {
            jsonrpc: '2.0',
            id: msg.id,
            result: optedIn ? { outcome: 'promptRequired', reason: 'noRunningTurn' } : { outcome: 'startedNewTurn' },
          }
        : outcome === 'end_turn'
          ? ended
          : { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'request failed' } },
  );
  if (globalThis.parked.filter((f) => f.id !== undefined).length < 2) return;
  while (!fs.existsSync(${JSON.stringify(releasePath)})) await new Promise((r) => setTimeout(r, 10));
  globalThis.released = true;
  send(globalThis.parked);
`;

  type SteeringOutcome = 'delivered' | 'returned' | 'error';
  type PromptOutcome = 'end_turn' | 'error';
  type PairCell =
    | { route: 'steering'; first: SteeringOutcome; second: SteeringOutcome; stop: boolean }
    | { route: 'concurrent-prompt'; first: PromptOutcome; second: PromptOutcome; stop: boolean };
  const steeringOutcomes: SteeringOutcome[] = ['delivered', 'returned', 'error'];
  const promptOutcomes: PromptOutcome[] = ['end_turn', 'error'];
  const pairCells: PairCell[] = [
    ...steeringOutcomes.flatMap((first) =>
      steeringOutcomes.map((second) => ({ route: 'steering' as const, first, second })),
    ),
    ...promptOutcomes.flatMap((first) =>
      promptOutcomes.map((second) => ({ route: 'concurrent-prompt' as const, first, second })),
    ),
  ].flatMap((cell) => [false, true].map((stop) => ({ ...cell, stop })));

  test('a follow-up queued behind a failing joined prompt stays held, unsent', async () => {
    const { manager, threadId, events, release, wire, received } = await runningTurn(
      { id: 'pair-agent', promptBody: PAIR_BODY },
      'OPEN',
      {
        agentCapabilities: (agentId) =>
          agentId === 'pair-agent' ? { steering: 'concurrent-prompt' } : {},
      },
    );
    manager.steerPrompt(threadId, 'end_turn A');
    manager.steerPrompt(threadId, 'error B');
    await waitUntil(
      () => wire().filter((m) => m === 'session/prompt').length >= 3,
      10_000,
      'both joined prompts to reach the agent',
    );
    await waitUntil(
      () => internals(manager).openTurnRequests(threadId) === 2,
      10_000,
      'the opening prompt to settle with both joined prompts open',
    );
    manager.sendPrompt(threadId, 'follow-up C');
    release();
    await waitUntil(
      () => manager.getInfo(threadId)?.status === 'error',
      20_000,
      `the failed prompt to fail the thread; got ${JSON.stringify(turnAndStatusTrail(events))}`,
    );

    expect(
      (manager.getInfo(threadId)?.queue ?? []).map(({ content, held }) => ({ content, held })),
    ).toEqual([{ content: 'follow-up C', held: true }]);
    expect(userMessages(events)).not.toContain('follow-up C');
    expect(received().filter((line) => line === 'session/prompt error B')).toHaveLength(1);
    expect(received().filter((line) => line === 'session/prompt other')).toHaveLength(1);

    await manager.closeThread(threadId);
  }, 40_000);

  const HELD_BODY = (releasePath: string): string => `
  const fs = await import('node:fs');
  const text = (msg.params.prompt ?? []).map((b) => b.text ?? '').join('').split('\\n').at(-1);
  fs.appendFileSync(${JSON.stringify(`${releasePath}.received`)}, text + '\\n');
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text + ';' } });
  if (!text.startsWith('WAIT')) return finish();
  while (!fs.existsSync(${JSON.stringify(releasePath)}) && !cancelled) await new Promise((r) => setTimeout(r, 10));
  if (cancelled && text.includes('CLOSE')) {
    process.stdout.end();
    setTimeout(() => process.exit(1), 500);
    return new Promise(() => {});
  }
  if (cancelled && text.includes('QUIT')) {
    const { spawn } = await import('node:child_process');
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], {
      stdio: ['ignore', 'inherit', 'ignore'],
    });
    process.exit(1);
  }
  if (cancelled) return finishCancelled();
  if (text.includes('EXIT')) process.exit(1);
  if (text.includes('FAIL')) {
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'the model is overloaded' } });
    if (text.includes('DIE')) setTimeout(() => process.exit(1), 50);
    return;
  }
  return finish();
`;

  type HeldSetup =
    | 'stop'
    | 'prompt-failed'
    | 'exit'
    | 'prompt-failed-then-connection-lost'
    | 'steer-parked-then-settled-on-a-closed-connection'
    | 'steer-parked-then-exit-seen-first';
  type HeldEvent =
    | 'nothing'
    | 'edit-then-cancel'
    | 'edit-before-the-failure-then-cancel'
    | 'edit-then-save'
    | 'remove'
    | 'send'
    | 'retry'
    | 'retry-that-fails-then-retry'
    | 'send-then-retry'
    | 'resubscribe';
  const FIRST_PROMPT: Record<HeldSetup, string> = {
    stop: 'WAIT for Stop',
    'prompt-failed': 'WAIT then FAIL',
    exit: 'WAIT then EXIT',
    'prompt-failed-then-connection-lost': 'WAIT then FAIL and DIE',
    'steer-parked-then-settled-on-a-closed-connection': 'WAIT then CLOSE',
    'steer-parked-then-exit-seen-first': 'WAIT then QUIT',
  };
  const parksSteer = (setup: HeldSetup) => setup.startsWith('steer-parked');
  const failed = (setup: HeldSetup) =>
    setup === 'prompt-failed' || setup === 'prompt-failed-then-connection-lost';
  const liveAfter = (setup: HeldSetup) => setup === 'stop' || setup === 'prompt-failed';
  const heldCells: Array<{ setup: HeldSetup; event: HeldEvent }> = (
    Object.keys(FIRST_PROMPT) as HeldSetup[]
  ).flatMap((setup) =>
    (
      [
        'nothing',
        'edit-then-cancel',
        'edit-before-the-failure-then-cancel',
        'edit-then-save',
        'remove',
        'send',
        'retry',
        'retry-that-fails-then-retry',
        'send-then-retry',
        'resubscribe',
      ] as const
    )
      .filter((event) => failed(setup) || !event.includes('retry'))
      .filter((event) => !liveAfter(setup) || event !== 'send-then-retry')
      .filter(
        (event) => setup === 'prompt-failed' || event !== 'edit-before-the-failure-then-cancel',
      )
      .map((event) => ({ setup, event })),
  );

  test.concurrent.for(heldCells)(
    'a follow-up left unsent by $setup, then $event, is kept exactly once and sent only when sent on a live connection',
    { timeout: 60_000 },
    async ({ setup, event }, ctx) => {
      const resources = setupTest(ctx);
      const { expect, waitUntil } = resources;
      const { manager, threadId, events, release, received, localDir } = await runningTurn(
        { id: 'held-agent', promptBody: HELD_BODY },
        FIRST_PROMPT[setup],
        undefined,
        resources,
      );
      const F = 'FOLLOW-UP F';
      const rows = () =>
        (manager.getInfo(threadId)?.queue ?? []).filter((m) => m.content.startsWith(F));
      const sent = () => received().filter((line) => line.startsWith(F)).length;
      if (parksSteer(setup)) {
        manager.steerPrompt(threadId, F);
        expect(manager.getInfo(threadId)?.steer?.content).toBe(F);
      } else {
        manager.sendPrompt(threadId, F);
        await waitUntil(() => rows().length === 1, 10_000, 'the follow-up to queue');
      }
      const queuedId = rows()[0]?.id ?? '';
      if (event === 'edit-before-the-failure-then-cancel')
        manager.holdQueued(threadId, queuedId, true, 'edit');

      if (setup === 'stop') manager.cancel(threadId);
      else if (!parksSteer(setup)) release();
      await waitUntil(
        () =>
          !internals(manager).turnActive(threadId) &&
          (setup === 'stop'
            ? manager.getInfo(threadId)?.status === 'ready'
            : setup === 'exit' || parksSteer(setup)
              ? ['exited', 'error'].includes(manager.getInfo(threadId)?.status ?? '') &&
                !internals(manager).connectionOpen(threadId)
              : manager.getInfo(threadId)?.status === 'error'),
        20_000,
        `the ${setup} to settle; got ${JSON.stringify(turnAndStatusTrail(events))}`,
      );
      if (parksSteer(setup)) {
        await waitUntil(
          () => internals(manager).child(threadId) === null,
          10_000,
          'the agent process to be gone',
        );
        const kinds = () =>
          events.map((e) =>
            e.event.kind === 'status' ? `status:${e.event.status}` : e.event.kind,
          );
        const lost = (k: string) => k === 'status:exited' || k === 'status:error';
        await waitUntil(
          () => kinds().includes('turn_ended') && kinds().some(lost),
          10_000,
          `the turn end and the agent loss to show; got ${JSON.stringify(kinds())}`,
        );
        const settled = kinds().indexOf('turn_ended');
        const gone = kinds().findIndex(lost);
        if (setup === 'steer-parked-then-settled-on-a-closed-connection')
          expect(settled, 'the turn settled before the exit was seen').toBeLessThan(gone);
        else expect(gone, 'the exit was seen before the turn settled').toBeLessThan(settled);
      }
      const id = rows()[0]?.id ?? queuedId;
      if (setup === 'prompt-failed-then-connection-lost') {
        await waitUntil(
          () => !internals(manager).connectionOpen(threadId),
          10_000,
          'the agent to go away',
        );
      }

      let expectSent = false;
      let expectHeld = true;
      let expectContent = F;
      let expectRow = true;
      const retry = async () => {
        const retried = await manager.retryThread(threadId);
        await waitUntil(
          () =>
            !internals(manager).turnActive(threadId) &&
            manager.getInfo(threadId)?.status === 'ready',
          20_000,
          'the retry to settle',
        );
        return retried;
      };
      switch (event) {
        case 'nothing':
          break;
        case 'edit-then-cancel':
          manager.holdQueued(threadId, id, true, 'edit');
          manager.holdQueued(threadId, id, false, 'edit');
          break;
        case 'edit-before-the-failure-then-cancel':
          manager.holdQueued(threadId, id, false, 'edit');
          break;
        case 'edit-then-save':
          manager.holdQueued(threadId, id, true, 'edit');
          manager.editQueued(threadId, id, `${F} edited`);
          expectContent = `${F} edited`;
          break;
        case 'remove':
          manager.removeQueued(threadId, id);
          expectRow = false;
          break;
        case 'send':
          manager.holdQueued(threadId, id, false);
          expectSent = liveAfter(setup);
          expectHeld = false;
          break;
        case 'retry':
          await retry();
          break;
        case 'retry-that-fails-then-retry': {
          const script = join(localDir, 'held-agent.mjs');
          const working = readFileSync(script, 'utf8');
          writeFileSync(script, 'process.exit(1);\n');
          await expect(manager.retryThread(threadId)).rejects.toThrow();
          expect(manager.getInfo(threadId)?.status).toBe('error');
          writeFileSync(script, working);
          await retry();
          break;
        }
        case 'send-then-retry':
          manager.holdQueued(threadId, id, false);
          expect(
            ((await retry()).queue ?? []).filter((m) => m.content === F),
            'the queue the retry answers with',
          ).toEqual([]);
          expectSent = true;
          break;
        case 'resubscribe': {
          const seen: ThreadInfo[] = [];
          await manager.subscribe(threadId, 0, (frame) => {
            if (frame.op === 'subscribed' || frame.op === 'info') seen.push(frame.info);
          });
          await waitUntil(() => seen.length > 0, 10_000, 'a fresh subscriber to get the thread');
          expect((seen.at(-1)?.queue ?? []).filter((m) => m.content === F)).toHaveLength(1);
          break;
        }
      }
      if (expectSent)
        await waitUntil(() => sent() === 1 && rows().length === 0, 15_000, 'the sent follow-up');
      await new Promise((r) => setTimeout(r, 300));

      expect(sent(), 'times the agent received the follow-up').toBe(expectSent ? 1 : 0);
      expect(
        userMessages(events).filter((m) => m.startsWith(F)),
        'echoed as sent',
      ).toEqual(expectSent ? [expectContent] : []);
      expect(rows().map(({ content, held }) => ({ content, held: held === true }))).toEqual(
        expectRow && !expectSent ? [{ content: expectContent, held: expectHeld }] : [],
      );

      await manager.closeThread(threadId);
    },
  );

  test.each(pairCells)(
    'two open requests answered $first then $second over $route, Stop while they settle: $stop',
    async ({ route, first, second, stop }) => {
      const { manager, threadId, events, release, wire, received } = await runningTurn(
        route === 'steering'
          ? {
              id: 'pair-agent',
              promptBody: PAIR_BODY,
              steeringBody: PAIR_BODY,
              initMeta: { steering: { supported: true } },
            }
          : { id: 'pair-agent', promptBody: PAIR_BODY },
        'OPEN',
        route === 'steering'
          ? { steerStallMs: 60_000 }
          : {
              steerStallMs: 60_000,
              agentCapabilities: (agentId) =>
                agentId === 'pair-agent' ? { steering: 'concurrent-prompt' } : {},
            },
      );
      const a = `${first} A`;
      const b = `${second} B`;
      const handsBack = route === 'steering' && (first !== 'delivered' || second !== 'delivered');
      let openAtStop: number | null = null;
      const stopNow = () => {
        if (openAtStop !== null) return;
        openAtStop = internals(manager).openTurnRequests(threadId);
        manager.cancel(threadId);
      };
      if (stop && handsBack) {
        await manager.subscribe(threadId, Number.MAX_SAFE_INTEGER, (frame) => {
          if (
            frame.op === 'info' &&
            frame.info.queue?.some((m) => m.content === a || m.content === b)
          ) {
            queueMicrotask(stopNow);
          }
        });
      }

      manager.steerPrompt(threadId, a);
      manager.steerPrompt(threadId, b);
      const method = route === 'steering' ? '_session/steering' : 'session/prompt';
      await waitUntil(
        () => wire().filter((m) => m === method).length >= (route === 'steering' ? 2 : 3),
        10_000,
        'both requests to reach the agent',
      );
      await waitUntil(
        () => internals(manager).openTurnRequests(threadId) === 2,
        10_000,
        'the opening prompt to settle with both requests still open',
      );
      onTestFinished(() => {
        beforeQueuedUpdates.fn = null;
      });
      if (stop && !handsBack) beforeQueuedUpdates.fn = stopNow;
      release();
      await waitUntil(
        () =>
          (!stop || openAtStop !== null) &&
          !internals(manager).turnActive(threadId) &&
          stopReasons(events).length === turnsStarted(events),
        20_000,
        `every turn to end; got ${JSON.stringify(turnAndStatusTrail(events))}`,
      );
      const sent = received();
      const queue = manager.getInfo(threadId)?.queue ?? [];
      const queued = queue.map((m) => m.content);
      for (const [text, outcome, isFirst] of [
        [a, first, true],
        [b, second, false],
      ] as const) {
        if (route === 'steering' && stop && outcome !== 'delivered') {
          expect(
            userMessages(events).filter((m) => m === text),
            `${text} never echoed by the server`,
          ).toEqual([]);
          expect(
            queue.filter((m) => m.content === text).map((m) => m.held),
            `${text} kept in the queue exactly once, held`,
          ).toEqual([true]);
        } else if (route === 'steering') {
          expect(
            userMessages(events).filter((m) => m === text).length +
              queued.filter((m) => m === text).length,
            `${text} kept exactly once`,
          ).toBe(1);
          if (outcome === 'delivered') {
            expect(
              sent.filter((line) => line === `session/prompt ${text}`),
              `${text} not sent again as a prompt`,
            ).toEqual([]);
          }
        } else {
          const refusedAhead = outcome === 'error' && isFirst && !stop && second === 'end_turn';
          expect(
            sent.filter((line) => line === `session/prompt ${text}`).length,
            `${text} sent`,
          ).toBe(refusedAhead ? 2 : 1);
        }
      }
      if (route === 'concurrent-prompt' && !stop) {
        const firstEnd = events.findIndex((e) => e.event.kind === 'turn_ended');
        for (const [text, outcome] of [
          [a, first],
          [b, second],
        ] as const) {
          if (outcome === 'error') {
            expect(
              agentText(events.slice(0, firstEnd)),
              `${text} final words before the turn ends`,
            ).toContain(`last words ${text};`);
          }
        }
      }
      if (stop) {
        expect(openAtStop).toBeGreaterThanOrEqual(1);
        expect(turnsStarted(events)).toBe(1);
      }

      await manager.closeThread(threadId);
    },
    40_000,
  );

  test('a slash command steered to a second-prompt agent is not sent into the turn but runs next', async () => {
    const { manager, threadId, events, release, wire } = await handOffTurn();

    manager.steerPrompt(threadId, '/compact');
    expect(manager.getInfo(threadId)?.queue?.map((m) => [m.content, m.held])).toEqual([
      ['/compact', undefined],
    ]);
    expect(wire().filter((method) => method === 'session/prompt')).toHaveLength(1);

    release();
    await turnsEnded(events, 2);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    expect(userMessages(events)).toEqual(['WAIT first', '/compact']);
    expect(wire()).not.toContain('session/cancel');
    expect(wire().filter((method) => method === 'session/prompt')).toHaveLength(2);

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steer sent while the opening prompt reads its attachment reaches the agent after it', async () => {
    const { promise: readHeld, resolve: releaseRead } = Promise.withResolvers<void>();
    let readsStarted = 0;
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeRequestingAgentEntry(localDir, 'hand-off-agent', HAND_OFF_PROMPT_BODY(releasePath));
    writeFileSync(join(contentDir, 'notes.md'), 'remember the tests');
    const manager = makeManager(contentDir, localDir, {
      agentCapabilities: (agentId) =>
        agentId === 'hand-off-agent' ? { steering: 'concurrent-prompt' } : {},
      readDocText: async () => {
        readsStarted += 1;
        await readHeld;
        return 'remember the tests';
      },
    });
    const { threadId } = await manager.createThread({
      agent: { source: 'custom', id: 'hand-off-agent' },
    });
    const events: Collected = [];
    await manager.subscribe(threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') events.push({ seq: frame.seq, event: frame.event });
      if (frame.op === 'events') {
        for (const [i, event] of frame.events.entries()) {
          events.push({ seq: frame.fromSeq + i, event });
        }
      }
    });
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(threadId, 'WAIT first', [
      { kind: 'file', path: 'notes.md', name: 'notes.md' },
    ]);
    await waitUntil(() => readsStarted === 1, 10_000, 'the opening prompt to read its attachment');
    manager.steerPrompt(threadId, 'second thought');
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseRead();

    await waitUntil(
      () =>
        agentText(events).includes('ran:second thought;') &&
        agentText(events).includes('WAIT first'),
      10_000,
      'both prompts to reach the agent',
    );
    expect(agentText(events).split('ran:')[1]).toContain('WAIT first');

    writeFileSync(releasePath, 'go');
    await turnsEnded(events, 1);
    expect(stopReasons(events)).toEqual(['end_turn']);
    expect(userMessages(events)).toEqual(['WAIT first', 'second thought']);

    await manager.closeThread(threadId);
  }, 40_000);

  test('a second prompt the agent refuses is re-sent after the run, shown as one message', async () => {
    const { manager, threadId, events, release, wire } = await handOffTurn();

    manager.steerPrompt(threadId, 'REJECT while busy');
    await waitUntil(
      () => manager.getInfo(threadId)?.queue?.length === 1,
      10_000,
      'the refused prompt to wait in the queue',
    );
    const shown = userMessageEvents(events)[1];
    expect(shown?.event.content).toBe('REJECT while busy');
    expect(manager.getInfo(threadId)?.queue).toMatchObject([
      { content: 'REJECT while busy', resendOfSeq: shown?.seq },
    ]);
    expect(internals(manager).turnActive(threadId)).toBe(true);
    expect(stopReasons(events)).toEqual([]);

    release();
    await turnsEnded(events, 2);

    expect(stopReasons(events)).toEqual(['end_turn', 'end_turn']);
    expect(userMessages(events)).toEqual(['WAIT first', 'REJECT while busy', 'REJECT while busy']);
    expect(userMessageEvents(events)[2]?.event.resendOfSeq).toBe(shown?.seq);
    expect(agentText(events)).toContain('ran:REJECT while busy;');
    expect(wire()).not.toContain('session/cancel');

    await manager.closeThread(threadId);
  }, 40_000);

  test('a second prompt the agent refused is shown once when the agent then exits', async () => {
    const { manager, threadId, events, release } = await runningTurn(
      { id: 'hand-off-agent', promptBody: HAND_OFF_PROMPT_BODY },
      'WAIT first then EXIT',
      {
        agentCapabilities: (agentId) =>
          agentId === 'hand-off-agent' ? { steering: 'concurrent-prompt' } : {},
      },
    );

    manager.steerPrompt(threadId, 'REJECT while busy');
    await waitUntil(
      () => manager.getInfo(threadId)?.queue?.length === 1,
      10_000,
      'the refused prompt to wait in the queue',
    );
    expect(userMessages(events)).toEqual(['WAIT first then EXIT', 'REJECT while busy']);

    release();
    await waitUntil(
      () => !internals(manager).turnActive(threadId),
      15_000,
      'the turn to end with the agent',
    );
    await waitUntil(
      () => ['exited', 'error'].includes(manager.getInfo(threadId)?.status ?? ''),
      15_000,
      'the chat to report its agent gone',
    );
    expect(
      (manager.getInfo(threadId)?.queue ?? []).map(({ content, held }) => ({ content, held })),
    ).toEqual([{ content: 'REJECT while busy', held: true }]);
    await manager.closeThread(threadId);
    expect(userMessages(events)).toEqual(['WAIT first then EXIT', 'REJECT while busy']);
  }, 40_000);

  test('a refused second prompt the user edits reaches the transcript with the edit when the agent then exits', async () => {
    const { manager, threadId, events, release } = await runningTurn(
      { id: 'hand-off-agent', promptBody: HAND_OFF_PROMPT_BODY },
      'WAIT first then EXIT',
      {
        agentCapabilities: (agentId) =>
          agentId === 'hand-off-agent' ? { steering: 'concurrent-prompt' } : {},
      },
    );

    manager.steerPrompt(threadId, 'REJECT while busy');
    await waitUntil(
      () => manager.getInfo(threadId)?.queue?.length === 1,
      10_000,
      'the refused prompt to wait in the queue',
    );
    const refused = manager.getInfo(threadId)?.queue?.[0];
    expect(manager.editQueued(threadId, refused?.id ?? '', 'REJECT edited while busy')).toBe(true);

    release();
    await waitUntil(
      () => !internals(manager).turnActive(threadId),
      15_000,
      'the turn to end with the agent',
    );
    await waitUntil(
      () => ['exited', 'error'].includes(manager.getInfo(threadId)?.status ?? ''),
      15_000,
      'the chat to report its agent gone',
    );
    expect(
      (manager.getInfo(threadId)?.queue ?? []).map(({ content, held }) => ({ content, held })),
    ).toEqual([{ content: 'REJECT edited while busy', held: true }]);
    await manager.closeThread(threadId);
    expect(userMessages(events)).toEqual([
      'WAIT first then EXIT',
      'REJECT while busy',
      'REJECT edited while busy',
    ]);
  }, 40_000);

  test('Stop with two prompts open sends one cancel and ends the turn once', async () => {
    const { manager, threadId, events, wire } = await handOffTurn();

    manager.steerPrompt(threadId, 'KEEP both open');
    await waitUntil(
      () => agentText(events).includes('ran:KEEP both open;'),
      10_000,
      'the second prompt to reach the agent',
    );
    expect(internals(manager).openTurnRequests(threadId)).toBe(2);
    manager.cancel(threadId);

    await turnsEnded(events, 1);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'ready');

    expect(stopReasons(events)).toEqual(['cancelled']);
    expect(turnsStarted(events)).toBe(1);
    expect(wire().filter((method) => method === 'session/cancel')).toHaveLength(1);
    expect(internals(manager).turnActive(threadId)).toBe(false);

    await manager.closeThread(threadId);
  }, 40_000);
});
