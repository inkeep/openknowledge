import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AFTER_UPDATE_NOTE, acpThreadsDir } from '@inkeep/openknowledge-server';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createAgentHost, type UpdateHoldReply } from '../../main/agents/agent-host.ts';
import type { AgentBrain, UpdateBlockingChat } from '../../shared/agent-host.ts';
import { type AgentBrains, createAgentBrains } from './brains.ts';
import { inProcessAgentHost } from './in-process-agent-host.test-helper.ts';
import {
  createUpdateHold,
  type HoldEvent,
  type HoldState,
  type HoldStep,
  stepHold,
} from './update-hold.ts';

const NOW = 1_000_000;
const RUNNING: UpdateBlockingChat = {
  threadId: 'thread-a',
  brain: { kind: 'cloud', brainId: 'brn_a' },
  title: 'Refactor the parser',
  why: 'working',
};
const ASKING: UpdateBlockingChat = { ...RUNNING, threadId: 'thread-b', why: 'needs-you' };

const wait = (epoch: number, chats: readonly UpdateBlockingChat[] = []): HoldEvent => ({
  kind: 'request',
  epoch,
  request: 'wait',
  now: NOW,
  chats,
});
const stop = (epoch: number, chats: readonly UpdateBlockingChat[] = []): HoldEvent => ({
  kind: 'request',
  epoch,
  request: 'stop',
  now: NOW,
  chats,
});
const release = (epoch: number): HoldEvent => ({
  kind: 'request',
  epoch,
  request: 'release',
  now: NOW,
  chats: [],
});
const changed = (chats: readonly UpdateBlockingChat[]): HoldEvent => ({
  kind: 'chats-changed',
  now: NOW + 7,
  chats,
});

describe('stepHold', () => {
  test.each<[string, HoldState, HoldEvent, HoldStep]>([
    [
      'wait with a running chat holds and reports it',
      { kind: 'open', epoch: 0 },
      wait(1, [RUNNING]),
      {
        state: { kind: 'waiting', epoch: 1, chats: [RUNNING] },
        effects: [{ kind: 'report', epoch: 1, hold: { kind: 'waiting', chats: [RUNNING] } }],
      },
    ],
    [
      'wait with nothing working saves at once and reports stopping with no grace',
      { kind: 'open', epoch: 0 },
      wait(1),
      {
        state: { kind: 'stopping', epoch: 1, stopBy: NOW, since: 1 },
        effects: [
          { kind: 'report', epoch: 1, hold: { kind: 'stopping', stopBy: NOW } },
          { kind: 'settle', since: 1, stopBy: NOW },
        ],
      },
    ],
    [
      'stop from open gives chats 15 seconds',
      { kind: 'open', epoch: 0 },
      stop(1, [RUNNING]),
      {
        state: { kind: 'stopping', epoch: 1, stopBy: NOW + 15_000, since: 1 },
        effects: [
          { kind: 'report', epoch: 1, hold: { kind: 'stopping', stopBy: NOW + 15_000 } },
          { kind: 'settle', since: 1, stopBy: NOW + 15_000 },
        ],
      },
    ],
    [
      'stop while waiting escalates under the new epoch',
      { kind: 'waiting', epoch: 1, chats: [RUNNING] },
      stop(2, [RUNNING]),
      {
        state: { kind: 'stopping', epoch: 2, stopBy: NOW + 15_000, since: 2 },
        effects: [
          { kind: 'report', epoch: 2, hold: { kind: 'stopping', stopBy: NOW + 15_000 } },
          { kind: 'settle', since: 2, stopBy: NOW + 15_000 },
        ],
      },
    ],
    [
      'a changed set of blockers is reported as a full snapshot',
      { kind: 'waiting', epoch: 1, chats: [RUNNING] },
      changed([RUNNING, ASKING]),
      {
        state: { kind: 'waiting', epoch: 1, chats: [RUNNING, ASKING] },
        effects: [
          { kind: 'report', epoch: 1, hold: { kind: 'waiting', chats: [RUNNING, ASKING] } },
        ],
      },
    ],
    [
      'an unchanged set of blockers reports nothing',
      { kind: 'waiting', epoch: 1, chats: [RUNNING] },
      changed([{ ...RUNNING }]),
      { state: { kind: 'waiting', epoch: 1, chats: [RUNNING] }, effects: [] },
    ],
    [
      'the last blocker ending saves at once',
      { kind: 'waiting', epoch: 1, chats: [RUNNING] },
      changed([]),
      {
        state: { kind: 'stopping', epoch: 1, stopBy: NOW + 7, since: 1 },
        effects: [
          { kind: 'report', epoch: 1, hold: { kind: 'stopping', stopBy: NOW + 7 } },
          { kind: 'settle', since: 1, stopBy: NOW + 7 },
        ],
      },
    ],
    [
      'a finished save reports ready',
      { kind: 'stopping', epoch: 1, stopBy: NOW, since: 1 },
      { kind: 'settled', since: 1 },
      {
        state: { kind: 'ready', epoch: 1 },
        effects: [{ kind: 'report', epoch: 1, hold: { kind: 'ready' } }],
      },
    ],
    [
      'a save finishing after a later request reports ready to the later epoch',
      { kind: 'stopping', epoch: 3, stopBy: NOW, since: 1 },
      { kind: 'settled', since: 1 },
      {
        state: { kind: 'ready', epoch: 3 },
        effects: [{ kind: 'report', epoch: 3, hold: { kind: 'ready' } }],
      },
    ],
    [
      'a save from an earlier hold is ignored',
      { kind: 'stopping', epoch: 4, stopBy: NOW, since: 4 },
      { kind: 'settled', since: 1 },
      { state: { kind: 'stopping', epoch: 4, stopBy: NOW, since: 4 }, effects: [] },
    ],
    [
      'a request while stopping keeps the deadline and answers the new epoch',
      { kind: 'stopping', epoch: 1, stopBy: NOW + 15_000, since: 1 },
      stop(2),
      {
        state: { kind: 'stopping', epoch: 2, stopBy: NOW + 15_000, since: 1 },
        effects: [{ kind: 'report', epoch: 2, hold: { kind: 'stopping', stopBy: NOW + 15_000 } }],
      },
    ],
    [
      'stop after ready answers ready without stopping again',
      { kind: 'ready', epoch: 1 },
      stop(2),
      {
        state: { kind: 'ready', epoch: 2 },
        effects: [{ kind: 'report', epoch: 2, hold: { kind: 'ready' } }],
      },
    ],
    [
      'release while stopping opens the gate',
      { kind: 'stopping', epoch: 1, stopBy: NOW, since: 1 },
      release(2),
      {
        state: { kind: 'open', epoch: 2 },
        effects: [{ kind: 'release' }, { kind: 'report', epoch: 2, hold: { kind: 'released' } }],
      },
    ],
    [
      'release after ready opens the gate',
      { kind: 'ready', epoch: 2 },
      release(3),
      {
        state: { kind: 'open', epoch: 3 },
        effects: [{ kind: 'release' }, { kind: 'report', epoch: 3, hold: { kind: 'released' } }],
      },
    ],
    [
      'release with nothing held only answers',
      { kind: 'open', epoch: 3 },
      release(4),
      {
        state: { kind: 'open', epoch: 4 },
        effects: [{ kind: 'report', epoch: 4, hold: { kind: 'released' } }],
      },
    ],
    [
      'a chat change with nothing held does nothing',
      { kind: 'open', epoch: 3 },
      changed([RUNNING]),
      { state: { kind: 'open', epoch: 3 }, effects: [] },
    ],
  ])('%s', (_name, state, event, expected) => {
    expect(stepHold(state, event)).toEqual(expected);
  });

  test.each<[string, HoldState, HoldEvent]>([
    ['a stale wait after a release', { kind: 'open', epoch: 5 }, wait(4, [RUNNING])],
    ['a stale stop while waiting', { kind: 'waiting', epoch: 5, chats: [RUNNING] }, stop(4)],
    ['a stale release while ready', { kind: 'ready', epoch: 5 }, release(4)],
  ])('%s is dropped', (_name, state, event) => {
    expect(stepHold(state, event)).toEqual({ state, effects: [] });
  });

  test.each<[string, HoldState, HoldEvent]>([
    ['wait', { kind: 'waiting', epoch: 1, chats: [RUNNING] }, wait(1, [RUNNING])],
    ['stop', { kind: 'stopping', epoch: 1, stopBy: NOW + 15_000, since: 1 }, stop(1)],
    ['release', { kind: 'open', epoch: 1 }, release(1)],
  ])('repeating %s at the same epoch keeps the state and answers again', (_name, state, event) => {
    const first = stepHold(state, event);
    expect(first.state).toEqual(state);
    expect(stepHold(first.state, event)).toEqual(first);
    expect(first.effects).toHaveLength(1);
  });
});

const HOLD_AGENT = `
import { appendFileSync } from 'node:fs';
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const pending = new Map();
let nextId = 1000;
const request = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    write({ jsonrpc: '2.0', id, method, params: { sessionId: 'sess-1', ...params } });
  });
let cancelRunning = () => {};
async function prompt(msg) {
  const said = msg.params.prompt.map((block) => block.text ?? '').filter((text) => !text.includes('--- OpenKnowledge skill:'));
  const typed = said.join('').split('\\n\\n').at(-1);
  appendFileSync(process.env.PROMPT_LOG, JSON.stringify(typed) + '\\n');
  const end = (stopReason) => {
    cancelRunning = () => {};
    write({ jsonrpc: '2.0', id: msg.id, result: { stopReason } });
  };
  if (typed.includes('WAIT')) {
    cancelRunning = () => end('cancelled');
    return;
  }
  if (typed.includes('BACKGROUND')) {
    await request('terminal/create', {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    });
  }
  end('end_turn');
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.method === undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg.result);
      pending.delete(msg.id);
    } else if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 'sess-1' });
    } else if (msg.method === 'session/prompt') {
      void prompt(msg);
    } else if (msg.method === 'session/cancel') {
      cancelRunning();
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function holdWorld() {
  const globalDir = await tempDir('ok-hold-global-');
  const agentDir = await tempDir('ok-hold-agent-');
  const prompts = join(agentDir, 'prompts.ndjson');
  const agentPath = join(agentDir, 'hold-agent.mjs');
  await writeFile(agentPath, HOLD_AGENT);
  const testAgentsFile = join(globalDir, 'test-acp-agents.json');
  await writeFile(
    testAgentsFile,
    JSON.stringify([
      {
        id: 'hold',
        name: 'Hold',
        command: process.execPath,
        args: [agentPath],
        env: { PROMPT_LOG: prompts },
      },
    ]),
  );
  const brainFor = async (projectId: string): Promise<AgentBrain> => {
    const stateDir = await tempDir(`ok-hold-${projectId}-`);
    await mkdir(stateDir, { recursive: true });
    return {
      key: `folder:${projectId}`,
      stateDir,
      workDir: stateDir,
      scratchWorkbench: false,
      note: '',
      scratchNote: '',
      cli: { command: 'openknowledge', commandName: 'openknowledge', pin: {} },
      mcp: { command: join(stateDir, 'missing-ok-cli'), args: [] },
    };
  };
  const promptsSeen = (): string[] =>
    existsSync(prompts)
      ? readFileSync(prompts, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line) as string)
      : [];
  const startHost = () => {
    const brains = createAgentBrains(globalDir, undefined, undefined, {}, testAgentsFile);
    const main = createAgentHost({
      fork: () => inProcessAgentHost(brains),
      log: { info: () => {}, warn: () => {} },
    });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      main.stop();
      await brains.close();
    };
    onTestFinished(close);
    return { brains, main, close };
  };
  return { globalDir, brainFor, promptsSeen, startHost };
}

async function managerOf(brains: AgentBrains, brain: AgentBrain) {
  const manager = await brains.manager(brain.key);
  if (manager === undefined) throw new Error(`${brain.key} was not registered`);
  return manager;
}

async function runningChat(
  brains: AgentBrains,
  brain: AgentBrain,
  promptsSeen: () => string[],
  prompt: string,
) {
  const manager = await managerOf(brains, brain);
  const { threadId } = await manager.createThread({ agent: { source: 'custom', id: 'hold' } });
  await vi.waitFor(() => expect(manager.getInfo(threadId)?.status).toBe('ready'), {
    timeout: 15_000,
  });
  manager.sendPrompt(threadId, prompt);
  await vi.waitFor(() => expect(promptsSeen()).toContain(prompt), { timeout: 15_000 });
  return { manager, threadId };
}

const lastReport = (reports: UpdateHoldReply[]) => reports.at(-1);

function savedAfterUpdate(globalDir: string, threadId: string): unknown {
  return JSON.parse(readFileSync(join(acpThreadsDir(globalDir), `${threadId}.meta.json`), 'utf8'))
    .afterUpdate;
}

describe('the agent host update hold', () => {
  async function stoppedHold(stopForUpdate: () => Promise<void>) {
    const wakeUpFile = join(await tempDir('ok-hold-settle-'), 'after-update.json');
    const brainKey = 'folder:settle-brain';
    const hold = createUpdateHold({
      managers: () => [[brainKey, { updateBlockers: () => [], stopForUpdate }]],
      brainOf: () => ({ kind: 'folder', projectId: 'settle-brain' }),
      wakeUpFile,
      log: { warn: () => {} },
    });
    const reports: string[] = [];
    const request = (epoch: number, kind: 'stop' | 'release') =>
      hold.request(epoch, kind, (message) => {
        if (message.type === 'update-hold') reports.push(message.hold.kind);
      });
    request(1, 'stop');
    await vi.waitFor(
      () => expect(existsSync(wakeUpFile) && readFileSync(wakeUpFile, 'utf8')).toContain(brainKey),
      { timeout: 10_000 },
    );
    return { hold, brainKey, wakeUpFile, reports, request };
  }

  test('Relaunch now reports ready once the chats are stopped and saved, and a brain that starts after the release is no longer owed a start', async () => {
    const { hold, brainKey, wakeUpFile, reports, request } = await stoppedHold(() =>
      Promise.resolve(),
    );
    await vi.waitFor(() => expect(reports).toEqual(['stopping', 'ready']), { timeout: 10_000 });

    request(2, 'release');
    hold.wokeUp(brainKey);
    await vi.waitFor(() => expect(existsSync(wakeUpFile)).toBe(false), { timeout: 10_000 });
  });

  test('Relaunch now does not report ready when the chats could not be saved', async () => {
    const { reports, request } = await stoppedHold(() =>
      Promise.reject(new Error('the chats were not saved')),
    );
    request(2, 'stop');
    expect(reports).toEqual(['stopping', 'stopping']);
  });

  test('Relaunch waits on a working chat and answers ready once its turn ends', async () => {
    const world = await holdWorld();
    const brain = await world.brainFor('wait-brain');
    const host = world.startHost();
    await host.main.endpointFor(brain);
    const { manager, threadId } = await runningChat(
      host.brains,
      brain,
      world.promptsSeen,
      'WAIT here',
    );
    const reports: UpdateHoldReply[] = [];

    host.main.update('wait', (reply) => reports.push(reply));

    await vi.waitFor(() => expect(reports.length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(reports[0]).toEqual({
      kind: 'waiting',
      chats: [
        {
          threadId,
          brain: { kind: 'folder', projectId: 'wait-brain' },
          title: expect.any(String),
          why: 'working',
        },
      ],
    });
    expect(manager.getInfo(threadId)?.heldForUpdate).toBe(true);

    manager.cancel(threadId);

    await vi.waitFor(() => expect(lastReport(reports)).toEqual({ kind: 'ready' }), {
      timeout: 15_000,
    });
    expect(reports.slice(0, -2).every((reply) => reply.kind === 'waiting')).toBe(true);
    expect(reports.slice(-2).map((reply) => reply.kind)).toEqual(['stopping', 'ready']);
  }, 60_000);

  test('a chat whose turn left a command running holds Relaunch as a background command', async () => {
    const world = await holdWorld();
    const brain = await world.brainFor('terminal-brain');
    const host = world.startHost();
    await host.main.endpointFor(brain);
    const { manager, threadId } = await runningChat(
      host.brains,
      brain,
      world.promptsSeen,
      'BACKGROUND job',
    );
    await vi.waitFor(() => expect(manager.getInfo(threadId)?.status).toBe('ready'), {
      timeout: 15_000,
    });
    const reports: UpdateHoldReply[] = [];

    host.main.update('wait', (reply) => reports.push(reply));

    await vi.waitFor(() => expect(reports.length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(reports[0]).toEqual({
      kind: 'waiting',
      chats: [
        {
          threadId,
          brain: { kind: 'folder', projectId: 'terminal-brain' },
          title: expect.any(String),
          why: 'background-command',
        },
      ],
    });
  }, 60_000);

  test('a brain whose chats start during the wait holds its messages until the release', async () => {
    const world = await holdWorld();
    const busy = await world.brainFor('busy-brain');
    const late = await world.brainFor('late-brain');
    const host = world.startHost();
    await host.main.endpointFor(busy);
    await runningChat(host.brains, busy, world.promptsSeen, 'WAIT busy');
    const reports: UpdateHoldReply[] = [];
    host.main.update('wait', (reply) => reports.push(reply));
    await vi.waitFor(() => expect(lastReport(reports)?.kind).toBe('waiting'), {
      timeout: 10_000,
    });

    await host.main.endpointFor(late);
    const manager = await managerOf(host.brains, late);
    const { threadId } = await manager.createThread({ agent: { source: 'custom', id: 'hold' } });
    await vi.waitFor(() => expect(manager.getInfo(threadId)?.status).toBe('ready'), {
      timeout: 15_000,
    });
    manager.sendPrompt(threadId, 'typed during the wait');

    expect(manager.getInfo(threadId)?.queue?.map((message) => message.content)).toEqual([
      'typed during the wait',
    ]);
    expect(manager.getInfo(threadId)?.heldForUpdate).toBe(true);
    expect(world.promptsSeen()).toEqual(['WAIT busy']);

    host.main.update('release', (reply) => reports.push(reply));
    await vi.waitFor(() => expect(manager.getInfo(threadId)?.heldForUpdate).toBeUndefined(), {
      timeout: 15_000,
    });

    await vi.waitFor(
      () => expect(world.promptsSeen()).toEqual(['WAIT busy', 'typed during the wait']),
      { timeout: 15_000 },
    );
  }, 60_000);

  test.each([
    { how: 'once main registers its brain', registeredAgain: false },
    { how: 'even when main registered its brain again before the quit', registeredAgain: true },
  ])(
    'Relaunch now cuts off a working chat, and the next host continues it $how',
    async ({ registeredAgain }) => {
      const world = await holdWorld();
      const brain = await world.brainFor('relaunch-brain');
      const before = world.startHost();
      await before.main.endpointFor(brain);
      const { manager, threadId } = await runningChat(
        before.brains,
        brain,
        world.promptsSeen,
        'WAIT long',
      );
      const reports: UpdateHoldReply[] = [];

      before.main.update('stop', (reply) => reports.push(reply));

      await vi.waitFor(() => expect(lastReport(reports)).toEqual({ kind: 'ready' }), {
        timeout: 30_000,
      });
      expect(reports.map((reply) => reply.kind)).toEqual(['stopping', 'ready']);
      expect(savedAfterUpdate(world.globalDir, threadId)).toEqual({
        cutOffAtSeq: expect.any(Number),
      });
      expect(manager.getInfo(threadId)?.heldForUpdate).toBe(true);
      if (registeredAgain) await before.main.endpointFor(brain);
      await before.close();

      const after = world.startHost();
      await after.main.endpointFor(brain);

      await vi.waitFor(
        () => expect(world.promptsSeen()).toEqual(['WAIT long', AFTER_UPDATE_NOTE]),
        {
          timeout: 30_000,
        },
      );
    },
    90_000,
  );

  test('a brain whose first start after Relaunch now fails continues its cut-off chat when main registers it again', async () => {
    const world = await holdWorld();
    const brain = await world.brainFor('retry-brain');
    const before = world.startHost();
    await before.main.endpointFor(brain);
    await runningChat(before.brains, brain, world.promptsSeen, 'WAIT long');
    const reports: UpdateHoldReply[] = [];
    before.main.update('stop', (reply) => reports.push(reply));
    await vi.waitFor(() => expect(lastReport(reports)).toEqual({ kind: 'ready' }), {
      timeout: 30_000,
    });
    await before.close();
    await rm(brain.stateDir, { recursive: true, force: true });
    await writeFile(brain.stateDir, '');

    const after = world.startHost();
    await after.main.endpointFor(brain);
    await expect(after.brains.manager(brain.key)).rejects.toThrow();
    await rm(brain.stateDir);
    await mkdir(brain.stateDir);
    await after.main.endpointFor(brain);

    await vi.waitFor(() => expect(world.promptsSeen()).toEqual(['WAIT long', AFTER_UPDATE_NOTE]), {
      timeout: 30_000,
    });
  }, 90_000);

  test('a chat cut off with a queued message comes back with the message kept for the user, not sent', async () => {
    const world = await holdWorld();
    const brain = await world.brainFor('queued-brain');
    const before = world.startHost();
    await before.main.endpointFor(brain);
    const { manager, threadId } = await runningChat(
      before.brains,
      brain,
      world.promptsSeen,
      'WAIT long',
    );
    manager.sendPrompt(threadId, 'queued before the update');
    const reports: UpdateHoldReply[] = [];

    before.main.update('stop', (reply) => reports.push(reply));

    await vi.waitFor(() => expect(lastReport(reports)).toEqual({ kind: 'ready' }), {
      timeout: 30_000,
    });
    expect(savedAfterUpdate(world.globalDir, threadId)).toEqual({
      cutOffAtSeq: expect.any(Number),
      messages: [expect.objectContaining({ content: 'queued before the update' })],
    });
    await before.close();

    const after = world.startHost();
    await after.main.endpointFor(brain);
    const restarted = await managerOf(after.brains, brain);

    await vi.waitFor(() => expect(restarted.getInfo(threadId)?.heldAfterUpdate).toBe(1), {
      timeout: 30_000,
    });
    expect(restarted.getInfo(threadId)?.archived).toBe(true);
    expect(world.promptsSeen()).toEqual(['WAIT long']);
  }, 90_000);
});
