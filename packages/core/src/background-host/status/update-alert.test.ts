import { describe, expect, test } from 'vitest';
import { SYNC_RED_AFTER_MS } from '../../sync-tone.ts';
import type { MenuFolderSync, MenuModelFacts } from './model.ts';
import { createMenuUpdateAlertClock } from './update-alert.ts';

const START = 1_000_000;

const refused: MenuFolderSync = {
  phase: 'paused',
  pending: 1,
  lastSyncedAt: null,
  pauseReason: null,
  holds: ['protocol-upgrade-required'],
  updateRequired: true,
};
const unconfirmed: MenuFolderSync = { ...refused, updateRequired: undefined };
const synced: MenuFolderSync = {
  phase: 'up-to-date',
  pending: 0,
  lastSyncedAt: START,
  pauseReason: null,
};

const model = (
  folders: Readonly<Record<string, MenuFolderSync | null>>,
  cloud: Partial<MenuModelFacts['cloud']> = {},
): MenuModelFacts => ({
  product: 'OpenKnowledge',
  agents: [],
  local: [],
  cloud: { reach: 'online', projects: [], ...cloud },
  folders: Object.entries(folders).map(([name, sync]) => ({
    id: name,
    name,
    folder: `/Users/me/${name}`,
    url: null,
    sync,
    lastTouched: null,
  })),
});

const offline = { reach: 'offline' } as const;

const shown = (steps: readonly (readonly [number, MenuModelFacts])[]) => {
  const clock = createMenuUpdateAlertClock();
  return steps.map(([at, facts]) => clock.observe(facts, START + at));
};

describe('createMenuUpdateAlertClock: a required app update is announced once it has lasted', () => {
  test('names the brain after the shared 60 s, not before, and keeps naming it', () => {
    const facts = model({ Roadmap: refused, Notes: synced });
    expect(
      shown([
        [0, facts],
        [SYNC_RED_AFTER_MS - 1, facts],
        [SYNC_RED_AFTER_MS, facts],
        [SYNC_RED_AFTER_MS * 5, facts],
      ]),
    ).toEqual([null, null, ['Roadmap'], ['Roadmap']]);
  });

  test.each([
    ['an outage', model({ Roadmap: { ...synced, phase: 'offline', pending: 2 } }, offline)],
    ['an upgrade hold Cloud has not confirmed', model({ Roadmap: unconfirmed })],
    [
      'lost access',
      model({ Roadmap: { ...refused, holds: ['access-unavailable'], updateRequired: undefined } }),
    ],
    ['a signed-out account', model({ Roadmap: synced }, { reach: 'signed-out', signedOut: true })],
    ['a folder with no state yet', model({ Roadmap: null })],
  ])('%s alone never announces an update', (_name, facts) => {
    expect(
      shown([
        [0, facts],
        [SYNC_RED_AFTER_MS * 3, facts],
      ]),
    ).toEqual([null, null]);
  });

  test('brains that need the same update share one announcement, in an order activity does not change', () => {
    const both = model({ Roadmap: refused, Design: refused });
    const reordered = model({ Design: refused, Roadmap: refused });
    const joined = model({ Roadmap: refused, Handbook: refused, Design: refused });
    expect(
      shown([
        [0, model({ Roadmap: refused })],
        [30_000, both],
        [SYNC_RED_AFTER_MS, both],
        [SYNC_RED_AFTER_MS + 1, reordered],
        [SYNC_RED_AFTER_MS + 2, joined],
        [SYNC_RED_AFTER_MS + 3, model({ Handbook: refused })],
      ]),
    ).toEqual([
      null,
      null,
      ['Design', 'Roadmap'],
      ['Design', 'Roadmap'],
      ['Design', 'Handbook', 'Roadmap'],
      ['Handbook'],
    ]);
  });

  test('a requirement that clears ends the announcement, and a later one waits its own 60 s', () => {
    const held = model({ Roadmap: refused });
    const clear = model({ Roadmap: synced });
    expect(
      shown([
        [0, held],
        [SYNC_RED_AFTER_MS - 1, clear],
        [SYNC_RED_AFTER_MS, held],
        [SYNC_RED_AFTER_MS * 2 - 1, held],
        [SYNC_RED_AFTER_MS * 2, held],
        [SYNC_RED_AFTER_MS * 2 + 1, clear],
        [SYNC_RED_AFTER_MS * 2 + 2, held],
      ]),
    ).toEqual([null, null, null, null, ['Roadmap'], null, null]);
  });

  test('an outage after the announcement neither ends it nor starts it over', () => {
    const online = model({ Roadmap: refused });
    const away = model({ Roadmap: refused }, offline);
    expect(
      shown([
        [0, online],
        [SYNC_RED_AFTER_MS, online],
        [SYNC_RED_AFTER_MS + 1, away],
        [SYNC_RED_AFTER_MS * 9, away],
        [SYNC_RED_AFTER_MS * 9 + 1, online],
      ]),
    ).toEqual([null, ['Roadmap'], ['Roadmap'], ['Roadmap'], ['Roadmap']]);
  });

  test('an outage when the 60 s end holds the announcement until Cloud is reachable again', () => {
    const online = model({ Roadmap: refused });
    const away = model({ Roadmap: refused }, offline);
    expect(
      shown([
        [0, online],
        [30_000, away],
        [SYNC_RED_AFTER_MS, away],
        [SYNC_RED_AFTER_MS * 2, away],
        [SYNC_RED_AFTER_MS * 2 + 1, online],
      ]),
    ).toEqual([null, null, null, null, ['Roadmap']]);
  });

  test('nextAt names the instant the announcement is due only while that is still ahead', () => {
    const clock = createMenuUpdateAlertClock(5_000);
    const online = model({ Roadmap: refused });
    const away = model({ Roadmap: refused }, offline);
    expect(clock.nextAt()).toBeNull();
    clock.observe(online, START);
    expect(clock.nextAt()).toBe(START + 5_000);
    clock.observe(away, START + 1_000);
    expect(clock.nextAt()).toBe(START + 5_000);
    clock.observe(away, START + 5_000);
    expect(clock.nextAt()).toBeNull();
    clock.observe(online, START + 6_000);
    expect(clock.nextAt()).toBeNull();
    clock.observe(model({ Roadmap: synced }), START + 7_000);
    expect(clock.nextAt()).toBeNull();
  });
});
