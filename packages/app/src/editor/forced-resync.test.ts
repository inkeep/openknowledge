import { expect, test } from 'vitest';
import {
  resyncWhenDue,
  SETTLED_RESYNC_INTERVAL_MS,
  UNACKNOWLEDGED_RESYNC_MS,
} from './forced-resync';

const TICK_MS = 5_000;
const MINUTE_IN_TICKS = SETTLED_RESYNC_INTERVAL_MS / TICK_MS;

type Hears = 'steadily' | 'nothing' | 'nothing yet';

function openPage({
  unsent = 0,
  synced = true,
  hears = 'steadily' as Hears,
  serverSleeps = false,
} = {}) {
  let clock = 1_000_000;
  let lastHeard = hears === 'nothing yet' ? 0 : clock;
  let onUnsent = (_change: { number: number }) => {};
  const page = {
    synced,
    unsyncedChanges: unsent,
    hasUnsyncedChanges: unsent > 0,
    on: (_event: 'unsyncedChanges', listener: typeof onUnsent) => {
      onUnsent = listener;
    },
  };
  let mayAsk = true;
  const due = resyncWhenDue(
    page,
    () => mayAsk,
    () => lastHeard,
    {
      now: () => clock,
      eventDriven: () => serverSleeps,
    },
  );
  return {
    page,
    due,
    pass: (ms: number) => {
      clock += ms;
    },
    leaveUnsent: (number: number) => {
      page.unsyncedChanges = number;
      page.hasUnsyncedChanges = number > 0;
      onUnsent({ number });
    },
    allow: (allowed: boolean) => {
      mayAsk = allowed;
    },
    askedIn: (ticks: number) =>
      Array.from({ length: ticks }).filter(() => {
        clock += TICK_MS;
        if (hears === 'steadily') lastHeard = clock;
        if (!due()) return false;
        if (hears === 'nothing') lastHeard = clock;
        return true;
      }).length,
  };
}

test.each([
  { page: 'a settled page', is: {}, asks: 2 },
  { page: 'a page the server never confirmed', is: { synced: false }, asks: 24 },
  { page: 'a page with unsent words', is: { unsent: 1 }, asks: 24 },
  { page: 'a settled page on a silent connection', is: { hears: 'nothing' as const }, asks: 6 },
  {
    page: 'a settled page that has heard nothing yet',
    is: { hears: 'nothing yet' as const },
    asks: 2,
  },
  { page: 'a settled page on a server that sleeps', is: { serverSleeps: true }, asks: 0 },
  {
    page: 'a page a server that sleeps never confirmed',
    is: { serverSleeps: true, synced: false },
    asks: 24,
  },
  {
    page: 'a page with unsent words on a server that sleeps',
    is: { serverSleeps: true, unsent: 1 },
    asks: 24,
  },
])('$page asks for the server’s state $asks times in two minutes', ({ is, asks }) => {
  expect(openPage(is).askedIn(MINUTE_IN_TICKS * 2)).toBe(asks);
});

test('a page whose words were sent goes back to asking once a minute', () => {
  const { page, askedIn, leaveUnsent } = openPage({ synced: false, unsent: 1 });
  expect(askedIn(2)).toBe(2);

  page.synced = true;
  leaveUnsent(0);

  expect(askedIn(MINUTE_IN_TICKS - 1)).toBe(0);
  expect(askedIn(1)).toBe(1);
});

test('a page that may not ask does not, and asks as soon as it may', () => {
  const { allow, askedIn } = openPage();
  allow(false);
  expect(askedIn(MINUTE_IN_TICKS)).toBe(0);

  allow(true);
  expect(askedIn(1)).toBe(1);
});

test('a server that sleeps is asked about words only once it has left them unanswered for a while, not while it keeps answering someone who types', () => {
  const { due, pass, leaveUnsent } = openPage({ serverSleeps: true });
  leaveUnsent(1);
  pass(UNACKNOWLEDGED_RESYNC_MS - 1);
  leaveUnsent(2);
  expect(due()).toBe(false);
  pass(1);
  expect(due()).toBe(true);

  for (let keystroke = 0; keystroke < 20; keystroke += 1) {
    leaveUnsent(2);
    pass(1_000);
    leaveUnsent(1);
    pass(1_000);
    expect(due()).toBe(false);
  }
  pass(UNACKNOWLEDGED_RESYNC_MS);
  expect(due()).toBe(true);
  leaveUnsent(0);
  pass(UNACKNOWLEDGED_RESYNC_MS);
  expect(due()).toBe(false);
});
