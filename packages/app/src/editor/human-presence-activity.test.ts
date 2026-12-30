import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { selectFollowConnection } from '@/presence/use-collaborator-follow';
import { createActivityPublisher } from './human-presence-activity';

const START = 1_800_000_000_000;
const SECOND = 1_000;
const OTHERS_FORGET_AFTER = 30 * SECOND;

function personIn(tabId: string): AwarenessUser {
  return { type: 'human', name: 'Ada', color: '#2563eb', tabId, principalId: 'ada' };
}

function openWindow(brain: Awareness, page: string) {
  const user = personIn(page);
  const messages: { at: number; lastActiveAt: number }[] = [];
  const publish = (lastActiveAt: number) => {
    messages.push({ at: performance.now(), lastActiveAt });
    brain.setLocalState({ user, humanPresence: { user, currentDoc: page, lastActiveAt } });
  };
  const activity = createActivityPublisher(brain, user, publish);
  publish(activity.openedAt);
  onTestFinished(() => activity.stop());
  return { type: activity.mark, messages };
}

function newBrainConnection(): Awareness {
  const doc = new Y.Doc();
  const brain = new Awareness(doc);
  onTestFinished(() => doc.destroy());
  return brain;
}

function deliver(from: Awareness, to: Awareness): void {
  applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [from.clientID]), 'remote');
}

function pageOthersFollowAdaTo(...connections: Awareness[]): string | null | undefined {
  const states = new Map(
    connections.map((brain) => [brain.clientID, brain.getLocalState() ?? {}] as const),
  );
  const target = { clientId: 0, user: personIn('anywhere'), currentDoc: null };
  return selectFollowConnection(states, target)?.currentDoc;
}

beforeEach(() => {
  vi.useFakeTimers({
    now: START,
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

test('typing for a minute says so every ten seconds', () => {
  const here = openWindow(newBrainConnection(), 'here');
  for (let typed = 0; typed < 300; typed += 1) {
    here.type();
    vi.advanceTimersByTime(200);
  }

  const gaps = here.messages.slice(2).map(({ at }, index) => {
    const before = here.messages[index + 1];
    return before === undefined ? 0 : at - before.at;
  });
  expect(gaps).toEqual([10, 10, 10, 10, 10, 10].map((seconds) => seconds * SECOND));
});

test('a pause of less than thirty seconds never makes the others forget somebody', () => {
  const here = openWindow(newBrainConnection(), 'here');
  here.type();
  vi.advanceTimersByTime(9 * SECOND);
  here.type();
  vi.advanceTimersByTime(29 * SECOND);
  here.type();

  const gaps = here.messages.slice(1).map(({ at }, index) => at - (here.messages[index]?.at ?? 0));
  expect(Math.max(...gaps)).toBeLessThan(OTHERS_FORGET_AFTER);
});

test('a clock that is set back does not silence somebody who goes on typing', () => {
  const here = openWindow(newBrainConnection(), 'here');
  here.type();
  const before = here.messages.length;
  vi.setSystemTime(START - 60 * SECOND);

  for (let second = 0; second < 25; second += 1) {
    here.type();
    vi.advanceTimersByTime(SECOND);
  }

  expect(here.messages.length - before).toBe(2);
});

test('the first letter in a window you return to brings your followers there, and the next ones repeat nothing', () => {
  const [hereBrain, thereBrain] = [newBrainConnection(), newBrainConnection()];
  const here = openWindow(hereBrain, 'here');
  here.type();
  vi.advanceTimersByTime(2 * SECOND);
  openWindow(thereBrain, 'there');
  deliver(thereBrain, hereBrain);
  expect(pageOthersFollowAdaTo(hereBrain, thereBrain)).toBe('there');
  vi.advanceTimersByTime(SECOND);
  const before = here.messages.length;

  here.type();
  expect(pageOthersFollowAdaTo(hereBrain, thereBrain)).toBe('here');

  vi.advanceTimersByTime(SECOND);
  here.type();
  expect(here.messages.length - before).toBe(1);
});

test('a window of yours whose clock is ahead does not make every key here a message', () => {
  const [hereBrain, thereBrain] = [newBrainConnection(), newBrainConnection()];
  vi.setSystemTime(START + 60 * SECOND);
  openWindow(thereBrain, 'there');
  vi.setSystemTime(START);
  deliver(thereBrain, hereBrain);
  const here = openWindow(hereBrain, 'here');
  const before = here.messages.length;

  for (let typed = 0; typed < 45; typed += 1) {
    here.type();
    vi.advanceTimersByTime(200);
  }

  expect(here.messages.length - before).toBe(1);
});

test('an edit made before the news of your other window arrived still brings your followers back', () => {
  const [hereBrain, thereBrain] = [newBrainConnection(), newBrainConnection()];
  const here = openWindow(hereBrain, 'here');
  here.type();
  vi.advanceTimersByTime(4 * SECOND);
  here.type();
  vi.advanceTimersByTime(SECOND);
  openWindow(thereBrain, 'there');
  vi.advanceTimersByTime(3 * SECOND);
  here.type();
  deliver(thereBrain, hereBrain);
  expect(pageOthersFollowAdaTo(hereBrain, thereBrain)).toBe('there');

  vi.advanceTimersByTime(2 * SECOND);

  expect(pageOthersFollowAdaTo(hereBrain, thereBrain)).toBe('here');
});

test('a late message about an earlier edit does not take your followers from the window you moved on to', () => {
  const [hereBrain, thereBrain] = [newBrainConnection(), newBrainConnection()];
  const here = openWindow(hereBrain, 'here');
  here.type();
  vi.advanceTimersByTime(5 * SECOND);
  here.type();
  vi.advanceTimersByTime(SECOND);
  openWindow(thereBrain, 'there');
  deliver(thereBrain, hereBrain);

  vi.advanceTimersByTime(20 * SECOND);

  expect(here.messages.at(-1)?.at, 'the earlier edit was sent late').toBeGreaterThan(
    here.messages.at(-2)?.at ?? 0,
  );
  expect(pageOthersFollowAdaTo(hereBrain, thereBrain)).toBe('there');
});

test('a window you used earlier does not take your followers when it comes back', () => {
  const [hereBrain, thereBrain] = [newBrainConnection(), newBrainConnection()];
  const here = openWindow(hereBrain, 'here');
  here.type();
  vi.advanceTimersByTime(5 * SECOND);
  openWindow(thereBrain, 'there');
  for (let second = 0; second < 20; second += 1) {
    here.type();
    vi.advanceTimersByTime(SECOND);
  }

  deliver(thereBrain, hereBrain);

  expect(pageOthersFollowAdaTo(hereBrain, thereBrain)).toBe('here');
});
