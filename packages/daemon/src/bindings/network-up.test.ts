import { createServer, type RequestListener, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DaemonEvent } from '@inkeep/openknowledge-daemon';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  askCloudOrigin,
  CLOUD_PROBE_DELAYS_MS,
  CLOUD_RECOVERY_SPREAD_MS,
  type CloudAnswer,
  createCloudReachabilityWatch,
  NETWORK_UP_MIN_SPACING_MS,
  probeCloudOrigin,
} from './network-up.ts';

const URL_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const URL_B = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';

const LOST: DaemonEvent = { kind: 'reachability', reachable: false, detail: 'fetch failed' };
const FOUND: DaemonEvent = { kind: 'reachability', reachable: true, detail: null };
const WAITING: DaemonEvent = {
  kind: 'upload-status',
  relPath: 'notes/photo.jpg',
  status: { kind: 'waiting-for-connection' },
};

function rig(draw = 0.5) {
  const answers = new Map<string, CloudAnswer | Promise<CloudAnswer>>();
  const probes: { projectUrl: string; atMs: number }[] = [];
  const announcements: number[] = [];
  const watch = createCloudReachabilityWatch({
    ask: async (brainUrl) => {
      probes.push({ projectUrl: brainUrl, atMs: Date.now() });
      return answers.get(brainUrl) ?? 'none';
    },
    random: () => draw,
  });
  watch.onNetworkUp(() => announcements.push(Date.now()));
  return { watch, answers, probes, announcements, startMs: Date.now() };
}

describe('the cloud reachability watch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('a daemon that loses the cloud starts probing, and the first answered probe announces the network is back', async () => {
    const r = rig();

    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    expect(r.probes).toEqual([{ projectUrl: URL_A, atMs: r.startMs + CLOUD_PROBE_DELAYS_MS[0] }]);
    expect(r.announcements).toEqual([]);

    r.answers.set(URL_A, 'up');
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[1]);

    expect(r.announcements).toEqual([
      r.startMs + CLOUD_PROBE_DELAYS_MS[0] + CLOUD_PROBE_DELAYS_MS[1],
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.probes).toHaveLength(2);
  });

  test('unanswered probes back off to the last delay and keep trying at it', async () => {
    const r = rig();

    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(60_000);

    const gaps = r.probes.map(
      (probe, index) => probe.atMs - (index === 0 ? r.startMs : (r.probes[index - 1]?.atMs ?? 0)),
    );
    const cap = CLOUD_PROBE_DELAYS_MS.at(-1) ?? 0;
    expect(gaps.slice(0, CLOUD_PROBE_DELAYS_MS.length)).toEqual([...CLOUD_PROBE_DELAYS_MS]);
    expect(new Set(gaps.slice(CLOUD_PROBE_DELAYS_MS.length))).toEqual(new Set([cap]));
    expect(cap).toBeLessThanOrEqual(10_000);
  });

  test.each<[string, readonly CloudAnswer[], number]>([
    ['a server error', ['failing'], 0.1],
    ['a server error and then no answer', ['failing', 'none'], 0.9],
  ])(
    'after %s, the first good answer is asked for again within a random half minute before the network is announced',
    async (_label, before, draw) => {
      const r = rig(draw);

      r.watch.observe(URL_A, LOST);
      for (const answer of before) {
        r.answers.set(URL_A, answer);
        await vi.advanceTimersToNextTimerAsync();
      }
      r.answers.set(URL_A, 'up');
      await vi.advanceTimersToNextTimerAsync();
      const goodAnswerAtMs = Date.now();
      expect(r.announcements).toEqual([]);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(r.announcements).toEqual([goodAnswerAtMs + draw * CLOUD_RECOVERY_SPREAD_MS]);
    },
  );

  test('a Cloud that fails again within that half minute is not announced, and is asked on', async () => {
    const r = rig();
    r.answers.set(URL_A, 'failing');

    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    r.answers.set(URL_A, 'up');
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[1]);
    r.answers.set(URL_A, 'failing');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.announcements).toEqual([]);

    r.answers.set(URL_A, 'up');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.announcements).toHaveLength(1);
  });

  test('main can start probing a brain with no daemon running, and the first answered probe announces the network is back', async () => {
    const r = rig();

    r.watch.watch(URL_A);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    expect(r.probes).toEqual([{ projectUrl: URL_A, atMs: r.startMs + CLOUD_PROBE_DELAYS_MS[0] }]);
    expect(r.announcements).toEqual([]);

    r.answers.set(URL_A, 'up');
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[1]);

    expect(r.announcements).toEqual([
      r.startMs + CLOUD_PROBE_DELAYS_MS[0] + CLOUD_PROBE_DELAYS_MS[1],
    ]);
  });

  test('asking to probe a brain already being probed does not start a second round', async () => {
    const r = rig();

    r.watch.observe(URL_A, LOST);
    r.watch.watch(URL_A);
    r.watch.watch(URL_A);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);

    expect(r.probes).toHaveLength(1);
  });

  test.each([
    ['a file waiting for the connection', WAITING],
    [
      'a rename made while offline',
      {
        kind: 'upload-status',
        relPath: 'b.png',
        status: { kind: 'pending-rename', from: 'a.png' },
      },
    ],
    [
      'a delete made while offline',
      { kind: 'upload-status', relPath: 'c.png', status: { kind: 'pending-delete' } },
    ],
  ] as const)('%s starts the probe too', async (_label, event) => {
    const r = rig();

    r.watch.observe(URL_A, event);
    r.watch.observe(URL_A, event);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);

    expect(r.probes).toEqual([{ projectUrl: URL_A, atMs: r.startMs + CLOUD_PROBE_DELAYS_MS[0] }]);
  });

  test.each([
    [
      'a retrying upload',
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'retrying' } },
    ],
    [
      'a settling upload',
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'settling' } },
    ],
    [
      'a paused upload',
      {
        kind: 'upload-status',
        relPath: 'a.png',
        status: { kind: 'leg-paused', cause: 'rate-limited' },
      },
    ],
    [
      'a held file',
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'held', reason: 'permission' } },
    ],
    ['a gone file', { kind: 'upload-status', relPath: 'a.png', status: { kind: 'gone' } }],
    ['a scan', { kind: 'scan', done: 1, total: 2 }],
    ['the cloud found again with nothing waiting', FOUND],
  ] as const)('%s starts nothing and announces nothing', async (_label, event) => {
    const r = rig();

    r.watch.observe(URL_A, event as DaemonEvent);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(r.probes).toEqual([]);
    expect(r.announcements).toEqual([]);
  });

  test('the daemon finding the cloud again announces it at once and stops the probe', async () => {
    const r = rig();

    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    r.watch.observe(URL_A, FOUND);

    expect(r.announcements).toEqual([r.startMs + CLOUD_PROBE_DELAYS_MS[0]]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.probes).toHaveLength(1);
  });

  test('two brains coming back together announce the network once', async () => {
    const r = rig();
    r.answers.set(URL_A, 'up');
    r.answers.set(URL_B, 'up');

    r.watch.observe(URL_A, LOST);
    r.watch.observe(URL_B, WAITING);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    r.watch.observe(URL_B, FOUND);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(r.announcements).toHaveLength(1);
  });

  test('a recovery listener sees only the other origin still probing', async () => {
    const { watch, answers } = rig();
    const other = 'https://cloud.example:8443/projects/other';
    const states: boolean[][] = [];
    watch.onNetworkUp(() => states.push([watch.probing(URL_B), watch.probing(other)]));
    watch.watch(URL_A);
    watch.watch(other);
    expect(watch.probing(URL_B)).toBe(true);
    answers.set(URL_A, 'up');
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    expect(states).toEqual([[false, true]]);
    watch.dispose();
    expect(watch.probing(other)).toBe(false);
  });

  test('one origin recovering leaves another origin on its own backoff and spaces announcements', async () => {
    const r = rig();
    const other = 'https://cloud.example:8443/projects/other';
    const slow = Promise.withResolvers<CloudAnswer>();
    r.answers.set(URL_A, slow.promise);
    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(1_000);
    r.watch.observe(URL_B, WAITING);
    r.watch.watch(other);
    r.answers.set(other, 'up');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.announcements).toEqual([r.startMs + 2_000]);

    slow.resolve('none');
    r.answers.set(URL_A, 'up');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.probes).toEqual([
      { projectUrl: URL_A, atMs: r.startMs + 1_000 },
      { projectUrl: other, atMs: r.startMs + 2_000 },
      { projectUrl: URL_A, atMs: r.startMs + 4_000 },
    ]);
    expect(r.announcements).toEqual([r.startMs + 2_000]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.announcements).toEqual([r.startMs + 2_000, r.startMs + 7_000]);
    expect(r.probes).toHaveLength(3);
  });

  test('a brain joining during a probe can report recovery but an unwatched brain cannot', async () => {
    const r = rig();
    const slow = Promise.withResolvers<CloudAnswer>();
    r.answers.set(URL_A, slow.promise);
    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(1_000);
    r.watch.observe(URL_B, FOUND);
    expect(r.announcements).toEqual([]);

    r.watch.observe(URL_B, WAITING);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.probes).toEqual([{ projectUrl: URL_A, atMs: r.startMs + 1_000 }]);
    r.watch.observe(URL_B, FOUND);
    expect(r.announcements).toEqual([Date.now()]);
    slow.resolve('none');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.probes).toHaveLength(1);
    expect(r.announcements).toHaveLength(1);
  });

  test('removing a brain keeps the shared backoff until the last brain is removed', async () => {
    const r = rig();
    const slow = Promise.withResolvers<CloudAnswer>();
    r.answers.set(URL_A, slow.promise);
    r.watch.observe(URL_A, LOST);
    r.watch.watch(URL_B);
    r.watch.observe(URL_B, WAITING);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.probes).toHaveLength(1);

    r.watch.unwatch(URL_A);
    slow.resolve('none');
    r.watch.observe(URL_A, FOUND);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.probes).toEqual([
      { projectUrl: URL_A, atMs: r.startMs + 1_000 },
      { projectUrl: URL_B, atMs: r.startMs + 3_000 },
    ]);

    r.watch.unwatch(URL_B);
    r.watch.observe(URL_B, FOUND);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.probes).toHaveLength(2);
    expect(r.announcements).toEqual([]);
  });

  test('a fresh watch waits for a removed brain’s in-flight request and ignores its answer', async () => {
    const r = rig();
    const first = Promise.withResolvers<CloudAnswer>();
    const next = Promise.withResolvers<CloudAnswer>();
    r.answers.set(URL_A, first.promise);
    r.answers.set(URL_B, next.promise);
    r.watch.watch(URL_A);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.probes).toHaveLength(1);
    r.watch.unwatch(URL_A);
    r.watch.watch(URL_B);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.probes).toHaveLength(1);

    first.resolve('up');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.probes.map((probe) => probe.projectUrl)).toEqual([URL_A, URL_B]);
    expect(r.announcements).toEqual([]);
    r.watch.dispose();
    next.resolve('up');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.announcements).toEqual([]);
    expect(r.probes).toHaveLength(2);
  });

  test('a second recovery inside the spacing is announced when the spacing ends, not dropped', async () => {
    const r = rig();
    r.answers.set(URL_A, 'up');

    r.watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    const firstMs = r.startMs + CLOUD_PROBE_DELAYS_MS[0];
    expect(r.announcements).toEqual([firstMs]);

    r.watch.observe(URL_A, WAITING);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    expect(r.announcements).toEqual([firstMs]);

    await vi.advanceTimersByTimeAsync(NETWORK_UP_MIN_SPACING_MS);
    expect(r.announcements).toEqual([firstMs, firstMs + NETWORK_UP_MIN_SPACING_MS]);
  });

  test('a probe still in flight when the network is announced does not start a new round of probing', async () => {
    let settleSlowProbe: (answer: CloudAnswer) => void = () => {};
    const probes: string[] = [];
    const announcements: number[] = [];
    const watch = createCloudReachabilityWatch({
      ask: (brainUrl) => {
        probes.push(brainUrl);
        const { promise, resolve } = Promise.withResolvers<CloudAnswer>();
        settleSlowProbe = resolve;
        return promise;
      },
    });
    watch.onNetworkUp(() => announcements.push(Date.now()));

    watch.observe(URL_A, LOST);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    watch.observe(URL_A, FOUND);
    settleSlowProbe('none');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(probes).toEqual([URL_A]);
    expect(announcements).toHaveLength(1);
  });

  test('a disposed watch probes nothing more and announces nothing', async () => {
    const r = rig();
    r.answers.set(URL_A, 'up');

    r.watch.observe(URL_A, LOST);
    r.watch.dispose();
    r.watch.observe(URL_B, LOST);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(r.probes).toEqual([]);
    expect(r.announcements).toEqual([]);
  });
});

describe('probing the cloud origin', () => {
  let server: Server | null = null;

  afterEach(async () => {
    const open = server;
    server = null;
    if (open !== null) await new Promise<void>((resolve) => open.close(() => resolve()));
  });

  async function listen(respond: RequestListener): Promise<string> {
    const started = createServer(respond);
    server = started;
    await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', () => resolve()));
    return `http://127.0.0.1:${(started.address() as AddressInfo).port}/projects/p1`;
  }

  const answer =
    (status: number, body: string): RequestListener =>
    (_request, response) => {
      response.writeHead(status);
      response.end(body);
    };
  const cloud: RequestListener = (request, response) =>
    (request.url === '/healthz' ? answer(200, 'ok\n') : answer(404, ''))(request, response);
  const dropsBehindTheHeaders: RequestListener = (_request, response) => {
    response.writeHead(200, { 'content-length': '3' });
    response.write('o', () => response.destroy());
  };
  const signInPage = '<!doctype html><title>Guest network</title>';

  test('32 offline brains share one health check per wave and announce recovery once', async ({
    onTestFinished,
  }) => {
    const pending: Promise<CloudAnswer>[] = [];
    const waiting: ServerResponse[] = [];
    const requests: string[] = [];
    const waves: number[] = [];
    let peakSockets = 0;
    const url = await listen((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      waiting.push(response);
      if (waiting.length !== pending.length) return;
      peakSockets = Math.max(peakSockets, new Set(waiting.map((reply) => reply.socket)).size);
      waves.push(waiting.length);
      const down = waves.length <= 2;
      for (const reply of waiting.splice(0))
        reply.writeHead(down ? 503 : 200).end(down ? '' : 'ok\n');
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ask = askCloudOrigin(fetch);
    const watch = createCloudReachabilityWatch({
      ask(brainUrl) {
        const result = ask(brainUrl);
        pending.push(result);
        return result;
      },
      random: () => 0.5,
    });
    onTestFinished(watch.dispose);
    const announcements: number[] = [];
    watch.onNetworkUp(() => announcements.push(Date.now()));
    for (let i = 0; i < 32; i++) watch.observe(`${url}-${i}`, LOST);

    async function advance(ms: number) {
      vi.advanceTimersByTime(ms);
      await Promise.all(pending);
      pending.length = 0;
    }

    await advance(1_000);
    await advance(2_000);
    expect({ waves, requests: requests.length, peakSockets }).toEqual({
      waves: [1, 1],
      requests: 2,
      peakSockets: 1,
    });
    await advance(4_000);
    expect(announcements).toEqual([]);
    await advance(15_000);
    expect(announcements).toEqual([Date.now()]);
    await advance(60_000);
    expect(announcements).toHaveLength(1);
    expect(waves).toEqual([1, 1, 1, 1]);
    expect(new Set(requests)).toEqual(new Set(['GET /healthz']));
  });

  test.each<[string, RequestListener, CloudAnswer, boolean]>([
    ["Cloud's own answer", cloud, 'up', true],
    ['a Cloud that is failing', answer(503, 'ok\n'), 'failing', true],
    ["the network's own sign-in page", answer(200, signInPage), 'none', false],
    ['a redirect to that page', answer(302, ''), 'none', false],
    ['a network that asks for a sign-in', answer(511, signInPage), 'none', false],
    ['a connection that drops behind the headers', dropsBehindTheHeaders, 'none', false],
  ])('%s', async (_name, respond, expected, reached) => {
    const url = await listen(respond);

    await expect(askCloudOrigin(fetch)(url)).resolves.toBe(expected);
    await expect(probeCloudOrigin(fetch)(url)).resolves.toBe(reached);
  });

  test('a host that refuses the connection is not reachable', async () => {
    const url = await listen(cloud);
    const open = server;
    server = null;
    await new Promise<void>((resolve) => open?.close(() => resolve()));

    await expect(probeCloudOrigin(fetch)(url)).resolves.toBe(false);
  });

  test('a brain address that is not a URL is not reachable', async () => {
    await expect(probeCloudOrigin(fetch)('not a url')).resolves.toBe(false);
  });
});
