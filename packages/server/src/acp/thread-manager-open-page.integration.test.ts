import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AttachmentPart,
  ShownPage,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, test } from 'vitest';
import {
  cleanUpAfterEachTest,
  makeManager,
  tmp,
  waitUntil,
  writeRequestingAgentEntry,
} from './thread-manager.test-helper.ts';

cleanUpAfterEachTest();

const OPENED = 'Open page: [price](price.md)';
const CHANGED = `${OPENED}. Read it before you answer from it or edit it, even if you read it earlier: it may have changed.`;
const price: AttachmentPart = { kind: 'project-file', path: 'price.md', name: 'price', open: true };
const as = (version: string, path = 'price.md'): ShownPage => ({ path, version });

async function chat(
  launch: { prompt?: string; shownPage?: ShownPage } = {},
  { steering }: { steering?: 'injected' | 'second-prompt' } = {},
) {
  const contentDir = tmp();
  const localDir = tmp();
  writeFileSync(join(contentDir, 'price.md'), 'Mara decides by 14 January.\n');
  const received = join(localDir, 'received');
  const release = join(localDir, 'release');
  const forgotten = join(localDir, 'forgotten');
  writeRequestingAgentEntry(
    localDir,
    'reader',
    `
  const fs = await import('node:fs');
  const text = msg.params.prompt[0].text;
  fs.appendFileSync(${JSON.stringify(received)}, JSON.stringify(text) + '\\n');
  if (text.endsWith('NOTHING')) return write({ jsonrpc: '2.0', id: msg.id, result: null });
  if (text.endsWith('DIE')) process.exit(1);
  const refuses = text.endsWith('REFUSE');
  const fails = text.endsWith('FAIL');
  if (/WAIT(, then (REFUSE|FAIL))?$/.test(text)) {
    const release = ${JSON.stringify(release)} + (refuses || fails ? '-badly' : '');
    while (!fs.existsSync(release)) {
      if (cancelled) return finishCancelled();
      await new Promise((r) => setTimeout(r, 10));
    }
    fs.rmSync(release);
  }
  if (refuses) return write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } });
  if (fails) return write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'no' } });
  finish();
`,
    {
      resumable: true,
      resumeBody: `
  const { existsSync } = await import('node:fs');
  if (existsSync(${JSON.stringify(forgotten)}))
    return write({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'unknown session' } });
  write({ jsonrpc: '2.0', id: msg.id, result: {} });
`,
      ...(steering === 'injected' && {
        initMeta: { steering: { supported: true } },
        steeringBody: `
  const fs = await import('node:fs');
  fs.appendFileSync(${JSON.stringify(received)}, JSON.stringify(msg.params.prompt[0].text) + '\\n');
  reply({ outcome: 'injected' });
`,
      }),
    },
  );
  const manager = makeManager(contentDir, localDir, {
    agentCapabilities: () =>
      steering === 'second-prompt' ? { steering: 'concurrent-prompt' } : {},
  });
  await manager.init();
  const { threadId } = await manager.createThread({
    agent: { source: 'custom', id: 'reader' },
    ...launch,
  });
  const saved: string[] = [];
  await manager.subscribe(threadId, 0, (frame: ThreadServerFrame) => {
    saved.push(JSON.stringify(frame));
  });
  const messages = (): string[] =>
    existsSync(received)
      ? readFileSync(received, 'utf8')
          .split('\n')
          .slice(0, -1)
          .map((line) => JSON.parse(line) as string)
      : [];
  const idle = () =>
    waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'the turn to end');
  const heard = async (count: number): Promise<string> => {
    await waitUntil(() => messages().length === count, 15_000, `${count} messages`);
    return messages().at(-1) ?? '';
  };
  await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 60_000, 'the chat to start');
  let asked = messages().length;
  const send = (question: string, shown?: ShownPage) =>
    manager.sendPrompt(threadId, question, [price], undefined, undefined, shown);
  return {
    manager,
    threadId,
    saved,
    send,
    idle,
    steer: (text: string, shown?: ShownPage) => manager.steerPrompt(threadId, text, [price], shown),
    release: () => writeFileSync(release, 'go'),
    answer: async (how: 'well' | 'badly') => {
      const file = how === 'well' ? release : `${release}-badly`;
      writeFileSync(file, 'go');
      await waitUntil(() => !existsSync(file), 15_000, `the message answered ${how}`);
    },
    turnEnds: async (count: number) => {
      const ends = () =>
        [...saved.join('').matchAll(/"turn_ended","stopReason":"(\w+)"/g)].map((end) => end[1]);
      await waitUntil(
        () =>
          ends().length === count &&
          ['ready', 'error'].includes(manager.getInfo(threadId)?.status ?? ''),
        15_000,
        `${count} turns to end`,
      );
      return ends();
    },
    forgetSession: () => writeFileSync(forgotten, ''),
    next: () => heard(++asked),
    ask: async (question: string, shown?: ShownPage) => {
      send(question, shown);
      const text = await heard(++asked);
      await idle();
      return text;
    },
  };
}

test('a chat hears that its open page may have changed when the page is not the one its last answered message showed', async () => {
  const { ask, saved } = await chat();
  const first = await ask('First', as('1'));
  expect(first).toContain('\n\nFirst');
  expect(first).not.toContain('may have changed');
  expect(await ask('Same page', as('1'))).toBe(`${OPENED}\n\nSame page`);
  expect(await ask('Another version', as('2'))).toBe(`${CHANGED}\n\nAnother version`);
  expect(await ask('Already told', as('2'))).toBe(`${OPENED}\n\nAlready told`);
  expect(await ask('No version')).toBe(`${CHANGED}\n\nNo version`);
  expect(await ask('Back again', as('2'))).toBe(`${OPENED}\n\nBack again`);
  expect(saved.join('\n')).not.toContain('shownPage');
}, 40_000);

test('a chat launched with a page knows the version it was launched with', async () => {
  const same = await chat({ prompt: 'Work on price.md', shownPage: as('1') });
  expect(await same.ask('And now?', as('1'))).toBe(`${OPENED}\n\nAnd now?`);
  const changed = await chat({ prompt: 'Work on price.md', shownPage: as('1') });
  expect(await changed.ask('And now?', as('2'))).toBe(`${CHANGED}\n\nAnd now?`);
  const other = await chat({ prompt: 'Work on plan.md', shownPage: as('1', 'plan.md') });
  expect(await other.ask('And now?', as('1'))).toBe(`${CHANGED}\n\nAnd now?`);
}, 60_000);

test('a message that never reached the agent does not count as told', async () => {
  const { manager, threadId, ask, send, next, idle, release } = await chat();
  await ask('First', as('1'));
  send('WAIT', as('1'));
  await next();
  send('Never mind', as('2'));
  const queued = manager.getInfo(threadId)?.queue?.[0];
  expect(JSON.stringify(queued)).not.toContain('version');
  manager.removeQueued(threadId, queued?.id ?? '');
  release();
  await idle();
  expect(await ask('And now?', as('2'))).toBe(`${CHANGED}\n\nAnd now?`);
}, 40_000);

test('a queued message is told that the page may have changed while it waited', async () => {
  const { ask, send, next, idle, release } = await chat();
  await ask('First', as('1'));
  send('WAIT', as('1'));
  await next();
  send('Asked meanwhile', as('1'));
  release();
  expect(await next()).toBe(`${CHANGED}\n\nAsked meanwhile`);
  await idle();
}, 40_000);

test('a message steered into a turn is compared with the page of that turn and counts once the turn ends', async () => {
  const { ask, send, steer, next, idle, release } = await chat({}, { steering: 'injected' });
  send('WAIT', as('1'));
  await next();
  steer('Same page', as('1'));
  expect(await next()).toBe(`${OPENED}\n\nSame page`);
  steer('Changed meanwhile', as('2'));
  expect(await next()).toBe(`${CHANGED}\n\nChanged meanwhile`);
  release();
  await idle();
  expect(await ask('After the turn', as('2'))).toBe(`${OPENED}\n\nAfter the turn`);
}, 40_000);

test('a steered message that a stop can still throw away does not count as told', async () => {
  const { manager, threadId, ask, send, steer, next, idle } = await chat(
    {},
    { steering: 'injected' },
  );
  await ask('First', as('1'));
  send('WAIT', as('1'));
  await next();
  steer('And the new date?', as('2'));
  expect(await next()).toBe(`${CHANGED}\n\nAnd the new date?`);
  manager.cancel(threadId);
  await idle();
  expect(await ask('After the stop', as('2'))).toBe(`${CHANGED}\n\nAfter the stop`);
}, 40_000);

test('a message that stops the turn before it is sent is told that the page may have changed since', async () => {
  const { ask, send, steer, next, idle } = await chat();
  await ask('First', as('1'));
  send('WAIT', as('1'));
  await next();
  steer('Rather this', as('1'));
  expect(await next()).toBe(`${CHANGED}\n\nRather this`);
  await idle();
  expect(await ask('And now?', as('1'))).toBe(`${OPENED}\n\nAnd now?`);
}, 40_000);

test.for([
  { answer: 'REFUSE', order: ['badly', 'well'], ends: 'end_turn' },
  { answer: 'REFUSE', order: ['well', 'badly'], ends: 'refusal' },
  { answer: 'FAIL', order: ['badly', 'well'], ends: 'end_turn' },
  { answer: 'FAIL', order: ['well', 'badly'], ends: 'cancelled' },
] as const)(
  'a page does not count as told when a message about it got $answer and another one was answered well, in the order $order',
  { timeout: 40_000 },
  async ({ answer: badAnswer, order, ends }) => {
    const { ask, send, steer, next, answer, turnEnds } = await chat(
      {},
      { steering: 'second-prompt' },
    );
    await ask('First', as('1'));
    send(`WAIT, then ${badAnswer}`, as('2'));
    await next();
    steer('WAIT', as('2'));
    expect(await next()).toBe(`${OPENED}\n\nWAIT`);
    for (const how of order) await answer(how);
    expect(await turnEnds(2)).toEqual(['end_turn', ends]);
    expect(await ask('And now?', as('2'))).toBe(`${CHANGED}\n\nAnd now?`);
  },
);

test('an agent that starts over is told that the page may have changed', async () => {
  const { manager, threadId, ask, send, next, forgetSession } = await chat();
  await ask('First', as('1'));
  forgetSession();
  send('DIE', as('1'));
  await next();
  await waitUntil(() => manager.getInfo(threadId)?.status === 'error', 15_000, 'the agent to die');
  await manager.retryThread(threadId);
  expect(await ask('And now?', as('1'))).toContain(CHANGED);
}, 60_000);

test('a stopped, a refused and a slash message do not count as told', async () => {
  const { manager, threadId, ask, send, next, idle } = await chat();
  await ask('First', as('1'));
  send('WAIT', as('2'));
  await next();
  manager.cancel(threadId);
  await idle();
  expect(await ask('After a stop', as('2'))).toBe(`${CHANGED}\n\nAfter a stop`);
  await ask('REFUSE', as('3'));
  expect(await ask('After a refusal', as('3'))).toBe(`${CHANGED}\n\nAfter a refusal`);
  await ask('/review', as('4'));
  expect(await ask('After a command', as('4'))).toBe(`${CHANGED}\n\nAfter a command`);
}, 40_000);

test('a reopened chat is told that the page may have changed', async () => {
  const { manager, threadId, ask, next, idle } = await chat();
  await ask('First', as('1'));
  await manager.closeThread(threadId);
  await manager.resumeThread(threadId, 'Back', [price], undefined, undefined, as('1'));
  const back = await next();
  expect(back.startsWith(CHANGED)).toBe(true);
  expect(back.endsWith('Back')).toBe(true);
  await idle();
  expect(await ask('Same page', as('1'))).toBe(`${OPENED}\n\nSame page`);
}, 40_000);

test('an agent that answers a second prompt with nothing does not take the host down', async () => {
  const odd = await chat({}, { steering: 'second-prompt' });
  odd.send('WAIT', as('1'));
  await odd.next();
  odd.steer('NOTHING', as('2'));
  expect(await odd.next()).toBe(`${CHANGED}\n\nNOTHING`);
  const other = await chat();
  expect(await other.ask('Still there?', as('1'))).toContain('Still there?');
}, 60_000);

test('a message whose page could not be attached does not count as told', async () => {
  const { manager, threadId, ask, next, idle } = await chat();
  await ask('First', as('1'));
  const outside: AttachmentPart = { ...price, path: '../price.md' };
  manager.sendPrompt(threadId, 'Refused', [outside], undefined, undefined, as('1', '../price.md'));
  await next();
  await idle();
  expect(await ask('Same page', as('1'))).toBe(`${OPENED}\n\nSame page`);
}, 40_000);
