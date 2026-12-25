import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import type { FetchApiConfigResult } from './api-config';
import { enterBrain, enterLoneFile, getShownBrain, switchBrainScope } from './brain-scope';
import { initialCollabUrlState, loadCloudBrainConfig, runCollabUrlPoll } from './use-collab-url';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

type Answer = (msIntoPoll: number) => FetchApiConfigResult;
type PollState = ReturnType<typeof initialCollabUrlState>;

function serving(collabUrl: string | null): FetchApiConfigResult {
  return {
    status: 'ok',
    config: { collabUrl, previewUrl: null, port: 3000, singleFile: false },
  };
}

function refused(
  code: Extract<FetchApiConfigResult, { status: 'error' }>['code'],
): FetchApiConfigResult {
  return { status: 'error', code };
}

function unreachable(): never {
  throw new TypeError('Failed to fetch');
}

function recordReads(answer: Answer) {
  const startedAt = Date.now();
  const readAt: number[] = [];
  return {
    readAt,
    async fetchConfig() {
      const ms = Date.now() - startedAt;
      readAt.push(ms);
      return answer(ms);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('waiting for a local server to say where it collaborates', () => {
  const COLLAB = 'ws://localhost:52000/collab';

  function pollLocalServer(answer: Answer) {
    const { readAt, fetchConfig } = recordReads(answer);
    const states: PollState[] = [];
    runCollabUrlPoll({
      fetchConfig,
      fallbackUrl: () => 'ws://localhost:5173/collab',
      now: Date.now,
      setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle),
      onStateChange: (state) => states.push(state),
    });
    return { readAt, states };
  }

  test('a server without the configuration route collaborates at the address that served the page', async () => {
    const { states } = pollLocalServer(() => ({ status: 'absent' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([
      {
        collabUrl: 'ws://localhost:5173/collab',
        attempts: 1,
        terminal: false,
        lastError: null,
      },
    ]);
  });

  test('a server with no port yet is asked again after longer and longer waits, until it has one', async () => {
    const { readAt, states } = pollLocalServer((ms) => serving(ms < 14 * SECOND ? null : COLLAB));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(readAt).toEqual([0, 2 * SECOND, 6 * SECOND, 14 * SECOND]);
    expect(states.slice(0, -1).map(({ lastError }) => lastError)).toEqual(
      Array(3).fill({ kind: 'null-collab' }),
    );
    expect(states.at(-1)).toEqual({
      collabUrl: COLLAB,
      attempts: 4,
      terminal: false,
      lastError: null,
    });
  });

  test('a read that throws counts as a network failure, is logged with its error, and is tried again', async () => {
    const { states } = pollLocalServer((ms) => {
      if (ms === 0) throw new Error('offline snapshot unreadable');
      return serving(COLLAB);
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([
      {
        collabUrl: null,
        attempts: 1,
        terminal: false,
        lastError: { kind: 'error', code: 'network' },
      },
    ]);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('offline snapshot unreadable'),
    );

    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(states.at(-1)?.collabUrl).toBe(COLLAB);
  });

  test('gives up on a server that has no address after 30 seconds', async () => {
    const { readAt, states } = pollLocalServer(() => serving(null));
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(states.some(({ terminal }) => terminal)).toBe(false);

    await vi.advanceTimersByTimeAsync(15 * SECOND);
    expect(states.at(-1)).toMatchObject({ collabUrl: null, terminal: true });
    const readsWhenItGaveUp = readAt.length;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(readAt).toHaveLength(readsWhenItGaveUp);
  });
});

function issued<T>(value: T | undefined): T {
  return value ?? expect.unreachable('a fixture value was refused');
}

const CLOUD_BRAIN_ID = issued(parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4'));
const DEVICE_BRAIN_ID = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const LONE_FILE_DIGEST = await loneFileDigest('/tmp/notes.md');

describe('the collaboration address a window starts with', () => {
  afterEach(() => {
    switchBrainScope({ brainPath: null });
  });

  test.each([
    {
      shows: 'a local brain',
      show: () =>
        enterListedBrain({
          brain: { host: 'device', brainId: DEVICE_BRAIN_ID },
          server: 'http://127.0.0.1:52000',
          name: 'Project',
          folder: '/tmp/project',
        }),
      start: {
        collabUrl: 'ws://127.0.0.1:52000/collab',
        localServer: { origin: 'http://127.0.0.1:52000', brainId: DEVICE_BRAIN_ID },
      },
    },
    {
      shows: 'a lone file',
      show: () =>
        enterLoneFile(
          {
            origin: 'http://127.0.0.1:52001',
            documentName: 'notes',
            fileName: 'notes.md',
            path: '/tmp/notes.md',
          },
          LONE_FILE_DIGEST,
        ),
      start: { collabUrl: 'ws://127.0.0.1:52001/collab' },
    },
    {
      shows: 'a Cloud brain, whose configuration is still to be read',
      show: () =>
        enterBrain({
          brain: {
            host: 'cloud',
            account: {
              server: issued(parseCloudServer('https://ok.example.com')),
              accountId: 'account-a',
            },
            workspaceId: 'workspace-1',
            brainId: CLOUD_BRAIN_ID,
          },
          name: 'Cloud workspace',
        }),
      start: { collabUrl: null },
    },
    { shows: 'no brain', show: () => {}, start: { collabUrl: null } },
  ])('showing $shows', ({ show, start }) => {
    show();
    expect(initialCollabUrlState(getShownBrain())).toEqual({
      ...start,
      attempts: 0,
      terminal: false,
      lastError: null,
    });
  });
});

describe('reading the configuration of a shown Cloud brain', () => {
  const COLLAB = `wss://ok.example.com/brains/${CLOUD_BRAIN_ID}/collab`;
  const LIMIT = 12 * MINUTE;

  function readCloudBrain(answer: Answer, liveCollabUrl?: string) {
    const { readAt, fetchConfig } = recordReads(answer);
    const states: PollState[] = [];
    const signals: AbortSignal[] = [];
    const { cancel } = loadCloudBrainConfig(
      (signal) => {
        signals.push(signal);
        return fetchConfig();
      },
      (state) => states.push(state),
      undefined,
      liveCollabUrl,
    );
    return { readAt, states, signals, cancel };
  }

  test.each([
    { answer: 'refusal', result: refused(403), code: 403 },
    { answer: 'missing route', result: { status: 'absent' }, code: 'invalid-body' },
  ] satisfies ReadonlyArray<{
    answer: string;
    result: FetchApiConfigResult;
    code: number | string;
  }>)(
    'gives up at the first $answer more than 12 minutes into a run of them, and again 12 minutes after Try again',
    async ({ result, code }) => {
      for (const _attempt of ['opening', 'Try again']) {
        const { readAt, states, cancel } = readCloudBrain(() => result);
        await vi.advanceTimersByTimeAsync(20 * MINUTE);

        expect(states.filter(({ terminal }) => terminal)).toEqual([
          expect.objectContaining({ collabUrl: null, lastError: { kind: 'error', code } }),
        ]);
        expect(states.at(-1)?.terminal).toBe(true);
        expect(readAt.at(-2)).toBeLessThanOrEqual(LIMIT);
        expect(readAt.at(-1)).toBeGreaterThan(LIMIT);
        expect(console.warn).toHaveBeenLastCalledWith(
          expect.stringMatching(new RegExp(`giving up.*${code}`)),
        );
        cancel();
      }
    },
  );

  test.each([
    {
      wait: 'refusals that clear within 12 minutes, as of a brain still finishing setup',
      until: 11 * MINUTE,
      meanwhile: () => refused(403),
    },
    {
      wait: 'a brain still importing its content, however long that takes',
      until: 60 * MINUTE,
      meanwhile: () => refused('brain-importing'),
    },
    {
      wait: 'a server it cannot reach, however long that takes, even after a refusal',
      until: 60 * MINUTE,
      meanwhile: (ms: number) => {
        if (ms === 0) return refused(503);
        return Math.floor(ms / MINUTE) % 2 === 0 ? unreachable() : refused('network');
      },
    },
  ])('waits out $wait', async ({ until, meanwhile }) => {
    const { readAt, states, cancel } = readCloudBrain((ms) =>
      ms < until ? meanwhile(ms) : serving(COLLAB),
    );
    await vi.advanceTimersByTimeAsync(until + 15 * SECOND);
    expect(states.some(({ terminal }) => terminal)).toBe(false);
    expect(states.at(-1)).toMatchObject({ collabUrl: COLLAB, lastError: null });

    const readsWhenItConnected = readAt.length;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(readAt).toHaveLength(readsWhenItConnected);
    cancel();
  });

  test('counts the 12 minutes from the first refusal, across unreachable reads and a change of answer', async () => {
    const { readAt, states, cancel } = readCloudBrain((ms) => {
      if (ms === 0) return refused(403);
      return ms < 13 * MINUTE ? unreachable() : refused(500);
    });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);

    expect(states.filter(({ terminal }) => terminal)).toEqual([
      expect.objectContaining({ lastError: { kind: 'error', code: 500 } }),
    ]);
    expect(readAt.at(-2)).toBeLessThan(13 * MINUTE);
    expect(readAt.at(-1)).toBeGreaterThanOrEqual(13 * MINUTE);
    cancel();
  });

  test('cancelling aborts the read in flight, and a cancelled wait starts no other read', async () => {
    const inFlight = readCloudBrain(() => refused(503));
    inFlight.cancel();
    expect(inFlight.signals.map(({ aborted }) => aborted)).toEqual([true]);

    const waiting = readCloudBrain(() => refused(503));
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting.states).toHaveLength(1);
    waiting.cancel();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(waiting.readAt).toEqual([0]);
  });

  test.each([
    { draw: 0, settled: 30 * SECOND },
    { draw: 0.999, settled: 59_970 },
  ])(
    'over a live address, failed reads neither drop it nor end the reading, which slow to one every $settled ms at a random draw of $draw, so two windows fall out of step',
    async ({ draw, settled }) => {
      vi.spyOn(Math, 'random').mockReturnValue(draw);
      const { readAt, states, cancel } = readCloudBrain(
        (ms) => (Math.floor(ms / MINUTE) % 2 === 0 ? refused(503) : unreachable()),
        COLLAB,
      );
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      cancel();

      expect(
        new Set(states.map(({ lastError }) => lastError?.kind === 'error' && lastError.code)),
      ).toEqual(new Set([503, 'network']));
      for (const state of states) {
        expect(state).toMatchObject({ collabUrl: COLLAB, terminal: false });
      }
      const spacing = readAt.slice(1).map((ms, index) => ms - (readAt[index] ?? 0));
      expect(Math.min(...spacing)).toBeGreaterThanOrEqual(2 * SECOND);
      expect(new Set(spacing.slice(-10))).toEqual(new Set([settled]));
    },
  );

  test.each([401, 403])(
    'a %i over a live address drops it for good, is read again within 15 seconds, and gives up 12 minutes after it',
    async (code) => {
      let refusedAt = Number.POSITIVE_INFINITY;
      const { readAt, states, cancel } = readCloudBrain((ms) => {
        if (ms < 13 * MINUTE || ms > refusedAt) return refused(503);
        refusedAt = ms;
        return refused(code);
      }, COLLAB);
      await vi.advanceTimersByTimeAsync(40 * MINUTE);
      cancel();

      const refusal = readAt.indexOf(refusedAt);
      const addresses = states.map(({ collabUrl }) => collabUrl);
      expect(new Set(addresses.slice(0, refusal))).toEqual(new Set([COLLAB]));
      expect(new Set(addresses.slice(refusal))).toEqual(new Set([null]));
      expect(states[refusal]).toMatchObject({
        terminal: false,
        lastError: { kind: 'error', code },
      });
      expect(readAt[refusal + 1]).toBeLessThanOrEqual(refusedAt + 15 * SECOND);
      expect(states.findIndex(({ terminal }) => terminal)).toBe(states.length - 1);
      expect(readAt.at(-1)).toBeGreaterThan(refusedAt + LIMIT);
      expect(readAt.at(-2)).toBeLessThanOrEqual(refusedAt + LIMIT);
    },
  );
});
