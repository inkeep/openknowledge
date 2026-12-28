import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { newConnectivityBackoff } from './connectivity-retry';
import type { CreatePageResult } from './create-page-request';
import {
  createKeyStillRemembered,
  createNewPage,
  type NewPageCreateHost,
  waitToResendCreate,
} from './new-page-create';

type Event =
  | { readonly kind: 'sent'; readonly documentPath: string }
  | { readonly kind: 'renamed'; readonly from: string; readonly to: string }
  | { readonly kind: 'created'; readonly sent: string; readonly created: string }
  | {
      readonly kind: 'refused';
      readonly documentPath: string;
      readonly status: number | 'unconfirmed';
    }
  | { readonly kind: 'waited'; readonly resends: number; readonly atLeastMs: number };

const UNTITLED = storedDocumentPath('untitled.md');

const TAKEN: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 409, title: 'File already exists.', nameTaken: true },
};
const ACCOUNT_CHANGED: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 409, title: 'Account changed' },
};
const BUSY: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 503, title: 'Busy' },
};
const UNCONFIRMED: CreatePageResult = { ok: false, error: { kind: 'unconfirmed' } };
const OFFLINE: CreatePageResult = { ok: false, error: { kind: 'network' } };
const NOT_SENT: CreatePageResult = { ok: false, error: { kind: 'network', notSent: true } };
const BRAIN_OPEN_FAILED: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 503, title: 'The brain did not open.', brainOpenFailed: true },
};
const RATE_LIMITED: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 429, title: 'Slow down', retryAfterMs: 20_000 },
};
const FULL: CreatePageResult = {
  ok: false,
  error: { kind: 'http', status: 507, outOfStorage: true },
};

function created(path: string): CreatePageResult {
  return { ok: true, path: storedDocumentPath(path), documentId: 'created-document' };
}

function host(
  answers: readonly CreatePageResult[],
  signal = new AbortController().signal,
  usable: (documentPath: string) => boolean = () => true,
  adopts: (sent: string, createdPath: string) => boolean = () => true,
): {
  readonly host: NewPageCreateHost;
  readonly events: Event[];
  readonly keys: string[];
  readonly retries: Array<() => Promise<boolean>>;
} {
  const events: Event[] = [];
  const keys: string[] = [];
  const retries: Array<() => Promise<boolean>> = [];
  const queue = [...answers];
  let nextFree = 2;
  let waits = 0;
  return {
    events,
    keys,
    retries,
    host: {
      signal,
      offline: () => false,
      tabClosed: () => false,
      send: async (documentPath, key) => {
        events.push({ kind: 'sent', documentPath });
        keys.push(key);
        const answer = queue.shift();
        if (answer === undefined) throw new Error(`no answer left for ${documentPath}`);
        return answer;
      },
      freeName: () => storedDocumentPath(`untitled-${nextFree++}.md`),
      rename: (from, to) => {
        if (!usable(to)) return false;
        events.push({ kind: 'renamed', from, to });
        return true;
      },
      created: (sent, createdPath) => {
        if (!adopts(sent, createdPath)) return false;
        events.push({ kind: 'created', sent, created: createdPath });
        return true;
      },
      refused: (documentPath, error, retry) => {
        events.push({
          kind: 'refused',
          documentPath,
          status: error.kind === 'http' ? error.status : error.kind,
        });
        if (retry) retries.push(retry.run);
      },
      waitToResend: async (_backoff, _signal, atLeastMs) => {
        events.push({ kind: 'waited', resends: waits++, atLeastMs });
      },
    },
  };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

describe('creating a new page whose tab is already open', () => {
  test('a committed create without an answer ends in recovery without any resend', async () => {
    const run = host([{ ok: false, error: { kind: 'unconfirmed', committed: true } }, TAKEN]);
    expect(await createNewPage(UNTITLED, run.host)).toBe(false);
    expect(run.keys).toHaveLength(1);
    expect(run.retries).toHaveLength(0);
  });

  test('a retry after a lost response and a real collision moves the draft to a free name', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const run = host([OFFLINE, TAKEN, created('untitled-2.md')]);
    expect(await createNewPage(UNTITLED, run.host)).toBe(false);
    clock.mockReturnValue(601_000);
    expect(await run.retries[0]?.()).toBe(true);
    expect(run.events.slice(-3)).toEqual([
      { kind: 'renamed', from: 'untitled.md', to: 'untitled-2.md' },
      { kind: 'sent', documentPath: 'untitled-2.md' },
      { kind: 'created', sent: 'untitled-2.md', created: 'untitled-2.md' },
    ]);
    expect(run.keys[2]).not.toBe(run.keys[0]);
  });

  test('an unanswered create survives two expired keys after a crash', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(500_000);
    const run = host([OFFLINE, OFFLINE, BUSY, created('untitled.md')]);
    const delayed = {
      ...run.host,
      waitToResend: async () => {
        clock.mockReturnValue(run.keys.length === 1 ? 550_000 : 1_090_000);
      },
    };
    expect(
      await createNewPage(UNTITLED, delayed, {
        kind: 'resumed',
        idempotencyKey: 'original',
        firstSentAt: 10_000,
      }),
    ).toBe(true);
    const [original, second, third, repeated] = run.keys;
    expect(original).toBe('original');
    expect(second).not.toBe(original);
    expect(third).not.toBe(second);
    expect(repeated).toBe(third);
    expect(run.retries).toHaveLength(0);
  });

  test('an hour without a connection sends nothing, and the first send after it can still be repeated', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const run = host([OFFLINE, created('untitled.md')]);
    let waits = 0;
    const travelling: NewPageCreateHost = {
      ...run.host,
      offline: () => waits < 3,
      waitToResend: async () => {
        waits += 1;
        if (waits <= 3) clock.mockReturnValue(1_000 + waits * 1_200_000);
      },
    };

    expect(await createNewPage(UNTITLED, travelling)).toBe(true);
    expect(waits).toBe(4);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'created', sent: 'untitled.md', created: 'untitled.md' },
    ]);
    expect(run.keys[1]).toBe(run.keys[0]);
  });

  test.each([
    ['a rate limit', RATE_LIMITED],
    ['a busy server', BUSY],
    ['an unsent request', NOT_SENT],
  ] as const)('replaces the key after %s and a long gap', async (_, first) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const run = host([first, first, created('untitled.md')]);
    const delayed = {
      ...run.host,
      waitToResend: async () => {
        clock.mockReturnValue(Date.now() + 300_000);
      },
    };
    expect(await createNewPage(UNTITLED, delayed)).toBe(true);
    expect(run.keys[1]).toBe(run.keys[0]);
    expect(run.keys[2]).not.toBe(run.keys[0]);
  });

  test('the first request with a fresh key cannot replay an earlier answer', async () => {
    const run = host([created('untitled.md')]);
    const send = vi.fn(run.host.send);
    await createNewPage(
      UNTITLED,
      { ...run.host, send },
      {
        kind: 'resumed',
        idempotencyKey: 'old',
        firstSentAt: Date.now() - 600_000,
      },
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(UNTITLED, expect.any(String), false);
  });

  test('after a lost reply a closed tab saves under a free name without waiting for a click', async () => {
    const run = host([TAKEN, created('untitled-2.md')]);
    const closed = { ...run.host, tabClosed: () => true };
    expect(
      await createNewPage(UNTITLED, closed, {
        kind: 'resumed',
        idempotencyKey: 'old',
        firstSentAt: Date.now() - 600_000,
      }),
    ).toBe(true);
    expect(run.events.at(-1)).toEqual({
      kind: 'created',
      sent: 'untitled-2.md',
      created: 'untitled-2.md',
    });
  });

  test('after a lost reply an open tab asks before it takes a free name, also under a replaced key', async () => {
    const run = host([TAKEN]);
    expect(
      await createNewPage(UNTITLED, run.host, {
        kind: 'resumed',
        idempotencyKey: 'old',
        firstSentAt: Date.now() - 600_000,
      }),
    ).toBe(false);
    expect(run.keys).not.toContain('old');
    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status: 'unconfirmed' },
    ]);
    expect(run.retries).toHaveLength(1);
  });

  test('a manual retry after a long outage uses a new key', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const run = host([...Array<CreatePageResult>(5).fill(UNCONFIRMED), created('untitled.md')]);
    expect(await createNewPage(UNTITLED, run.host)).toBe(false);
    clock.mockReturnValue(601_000);
    expect(await run.retries[0]?.()).toBe(true);
    expect(run.keys[5]).not.toBe(run.keys[0]);
  });

  test.each([
    ['an unconfirmed response', UNCONFIRMED],
    ['a dropped connection', OFFLINE],
    ['a bad gateway', { ok: false, error: { kind: 'http', status: 502 } }],
  ] as const)('keeps the draft when the name is taken after %s', async (_, lost) => {
    const run = host([lost, BUSY, TAKEN]);

    expect(await createNewPage(UNTITLED, run.host)).toBe(false);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'waited', resends: 0, atLeastMs: 0 },
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'waited', resends: 1, atLeastMs: 0 },
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status: 'unconfirmed' },
    ]);
  });

  test('a refusal keeps the page and a retry sends the same name again', async () => {
    const run = host([FULL, created('untitled.md')]);

    expect(await createNewPage(UNTITLED, run.host)).toBe(false);
    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status: 507 },
    ]);

    expect(await run.retries[0]?.()).toBe(true);
    expect(run.events.slice(2)).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'created', sent: 'untitled.md', created: 'untitled.md' },
    ]);
  });

  test('stops renaming after five taken names and reports the last one refused', async () => {
    const run = host([TAKEN, TAKEN, TAKEN, TAKEN, TAKEN]);

    expect(await createNewPage(UNTITLED, run.host)).toBe(false);

    expect(run.events.filter((event) => event.kind === 'sent')).toHaveLength(5);
    expect(run.events.at(-1)).toEqual({
      kind: 'refused',
      documentPath: 'untitled-5.md',
      status: 409,
    });
  });

  test.each([
    ['an unconfirmed', UNCONFIRMED],
    ['a created', created('untitled.md')],
  ])('%s answer that arrives after the brain was left changes nothing', async (_, answer) => {
    const leaving = new AbortController();
    const run = host([], leaving.signal);
    const leavingHost: NewPageCreateHost = {
      ...run.host,
      send: async (documentPath) => {
        run.events.push({ kind: 'sent', documentPath });
        leaving.abort();
        return answer;
      },
    };

    expect(await createNewPage(UNTITLED, leavingHost)).toBe(false);

    expect(run.events).toEqual([{ kind: 'sent', documentPath: 'untitled.md' }]);
  });

  test.each([
    ['a busy server', BUSY, 0],
    ['a rate limit, once it has passed', RATE_LIMITED, 20_000],
  ])(
    'sends again after %s, and ends under the name the server answers with',
    async (_, refusal, atLeastMs) => {
      const run = host([refusal, created('Untitled.md')]);

      expect(await createNewPage(UNTITLED, run.host)).toBe(true);

      expect(run.events).toEqual([
        { kind: 'sent', documentPath: 'untitled.md' },
        { kind: 'waited', resends: 0, atLeastMs },
        { kind: 'sent', documentPath: 'untitled.md' },
        { kind: 'created', sent: 'untitled.md', created: 'Untitled.md' },
      ]);
    },
  );

  test.each([
    ['a 409 that does not say the name is taken', ACCOUNT_CHANGED, 409],
    ['a busy answer from a brain that did not open', BRAIN_OPEN_FAILED, 503],
  ])('%s is refused, neither renamed nor sent again', async (_, refusal, status) => {
    const run = host([refusal]);

    expect(await createNewPage(UNTITLED, run.host)).toBe(false);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status },
    ]);
  });

  test('skips a free name the page cannot move to and moves to the next one', async () => {
    const run = host([TAKEN, created('untitled-3.md')], undefined, (to) => to !== 'untitled-2.md');

    expect(await createNewPage(UNTITLED, run.host)).toBe(true);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'renamed', from: 'untitled.md', to: 'untitled-3.md' },
      { kind: 'sent', documentPath: 'untitled-3.md' },
      { kind: 'created', sent: 'untitled-3.md', created: 'untitled-3.md' },
    ]);
  });

  test('resends of one name carry one idempotency key, and a new name gets a new key', async () => {
    const run = host([NOT_SENT, BUSY, TAKEN, created('untitled-2.md')]);

    expect(await createNewPage(UNTITLED, run.host)).toBe(true);

    const [first, second, third, renamed] = run.keys;
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(renamed).not.toBe(first);
  });

  test('stops on persistently unconfirmed answers and lets the user retry with the same key', async () => {
    const run = host([...Array<CreatePageResult>(5).fill(UNCONFIRMED), created('untitled.md')]);

    expect(await createNewPage(UNTITLED, run.host)).toBe(false);
    expect(run.events.at(-1)).toEqual({
      kind: 'refused',
      documentPath: 'untitled.md',
      status: 'unconfirmed',
    });
    expect(await run.retries[0]?.()).toBe(true);
    expect(new Set(run.keys).size).toBe(1);
  });

  test('keeps trying on the same key while offline, sent or not, and honors later backoff', async () => {
    const run = host([
      OFFLINE,
      NOT_SENT,
      NOT_SENT,
      OFFLINE,
      OFFLINE,
      OFFLINE,
      OFFLINE,
      RATE_LIMITED,
      created('untitled.md'),
    ]);

    expect(await createNewPage(UNTITLED, run.host)).toBe(true);
    expect(run.events).toContainEqual({ kind: 'waited', resends: 7, atLeastMs: 20_000 });
    expect(new Set(run.keys).size).toBe(1);
  });

  test('retrying a created page the tab could not adopt asks for that same page', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const run = host(
      [created('elsewhere'), created('elsewhere')],
      undefined,
      undefined,
      () => false,
    );

    expect(await createNewPage(UNTITLED, run.host)).toBe(false);

    expect(run.events).toEqual([
      { kind: 'sent', documentPath: 'untitled.md' },
      { kind: 'refused', documentPath: 'untitled.md', status: 409 },
    ]);
    expect(await run.retries[0]?.()).toBe(false);
    expect(new Set(run.keys).size).toBe(1);
    clock.mockReturnValue(601_000);
    expect(await run.retries[1]?.()).toBe(false);
    expect(run.keys).toHaveLength(2);
  });
});

describe('a create sent again after a crash', () => {
  test('a resumed create cannot tell who took the name when its answer is gone', async () => {
    const run = host([TAKEN]);

    expect(
      await createNewPage(UNTITLED, run.host, {
        kind: 'resumed',
        idempotencyKey: 'key-of-the-crashed-window',
        firstSentAt: Date.now(),
      }),
    ).toBe(false);

    expect(run.keys).toEqual(['key-of-the-crashed-window']);
    expect(run.events.at(-1)).toEqual({
      kind: 'refused',
      documentPath: 'untitled.md',
      status: 'unconfirmed',
    });
  });

  test.each(['resumed', 'answered'] as const)(
    'keeps the key of a %s create through four unconfirmed resends',
    async (kind) => {
      const run = host([
        UNCONFIRMED,
        UNCONFIRMED,
        UNCONFIRMED,
        UNCONFIRMED,
        created('untitled.md'),
      ]);

      expect(
        await createNewPage(UNTITLED, run.host, {
          kind,
          idempotencyKey: 'key-of-the-crashed-window',
          firstSentAt: Date.now(),
        }),
      ).toBe(true);

      expect(run.keys).toEqual(Array(5).fill('key-of-the-crashed-window'));
    },
  );

  test('reuses a key only while the server still remembers it, with a minute to spare', () => {
    const sentAt = 1_000_000;

    expect(createKeyStillRemembered(sentAt, sentAt)).toBe(true);
    expect(createKeyStillRemembered(sentAt, sentAt + 9 * 60_000 - 1)).toBe(true);
    expect(createKeyStillRemembered(sentAt, sentAt + 9 * 60_000)).toBe(false);
    expect(createKeyStillRemembered(sentAt, sentAt - 1)).toBe(false);
  });
});

describe('waiting to send a new page again', () => {
  let page: EventTarget;

  beforeEach(() => {
    page = new EventTarget();
    vi.stubGlobal('window', page);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    return () => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    };
  });

  function connectionComesBack(): void {
    page.dispatchEvent(new Event('online'));
  }

  function waiting(backoff = newConnectivityBackoff(), atLeastMs = 0) {
    const leaving = new AbortController();
    let done = false;
    void waitToResendCreate(backoff, leaving.signal, atLeastMs).then(() => {
      done = true;
    });
    return {
      leave: () => leaving.abort(),
      doneAfter: async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms);
        return done;
      },
    };
  }

  test('ends at once when the connection came back while the send was out', async () => {
    const backoff = newConnectivityBackoff();
    connectionComesBack();

    expect(await waiting(backoff).doneAfter(0)).toBe(true);
  });

  test('is cut short by one recovery, and keeps its backoff after that', async () => {
    const backoff = newConnectivityBackoff();
    const first = waiting(backoff);
    connectionComesBack();
    expect(await first.doneAfter(0)).toBe(true);

    const second = waiting(backoff);
    connectionComesBack();
    expect(await second.doneAfter(3_999)).toBe(false);
    expect(await second.doneAfter(1)).toBe(true);
  });

  test('lasts as long as the server asked, even when the connection comes back sooner', async () => {
    const wait = waiting(newConnectivityBackoff(), 20_000);
    connectionComesBack();

    expect(await wait.doneAfter(19_999)).toBe(false);
    expect(await wait.doneAfter(1)).toBe(true);
  });

  test('ends when the brain it was made in is left', async () => {
    const wait = waiting(newConnectivityBackoff(), 20_000);
    expect(await wait.doneAfter(0)).toBe(false);
    wait.leave();

    expect(await wait.doneAfter(0)).toBe(true);
  });
});
