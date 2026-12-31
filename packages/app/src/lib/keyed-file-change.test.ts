import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { showBrainWindowInNode } from '@/test-utils/brain-window.test-helper';
import { documentItem, folderItem, symlinkItem } from '@/test-utils/file-items.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import { createFolder, duplicateItem, type FileItem, moveItem } from './brain-files';
import { switchBrainScope } from './brain-scope';
import { sendFileDelete, sendKeyedFileChange } from './keyed-file-change';
import { KEYED_FILE_CHANGE_TIMING, type KeyedFileChangeTiming } from './keyed-file-change-timing';
import { scopeCutOf, takeBrainRequestScope } from './public-api-client';
import { noteServerLost } from './server-reachability';

const NOTE = documentItem('Note.md');
const COPY = documentItem('Note copy.md');
const NOTE_BY_ID = { kind: 'file', path: NOTE.path, id: NOTE.id } as const;
const NOTE_BY_PATH = { kind: 'file', path: NOTE.path } as const;
const LINKS = { rewritten: [], skipped: [], incomplete: null };

const lostAnswer = () => publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout');
const dropped = () => Promise.reject(new TypeError('Failed to fetch'));
const missing = () => publicApiError(404, 'NOT_FOUND', 'Missing', { resource: 'document' });
const copied = () => Response.json(COPY, { status: 201 });

const UNCONFIRMED = {
  ok: false,
  unconfirmed: true,
  message: 'Could not confirm the change. Check Files before trying again.',
};

function timing(overrides: Partial<KeyedFileChangeTiming> = {}) {
  const waits: number[] = [];
  let clock = 0;
  const value: KeyedFileChangeTiming = {
    retryDelaysMs: [500, 1500, 3500],
    retryWindowMs: 20_000,
    now: () => clock,
    jitter: () => 1,
    wait: async (ms) => {
      waits.push(ms);
      clock += ms;
      return true;
    },
    ...overrides,
  };
  return { value, waits };
}

function goingOfflineBeforeTheRetry(): KeyedFileChangeTiming {
  const browser = { onLine: true };
  vi.stubGlobal('navigator', browser);
  return timing({
    wait: async () => {
      browser.onLine = false;
      return true;
    },
  }).value;
}

function answers(...queue: (() => Response | Promise<Response>)[]) {
  const sent: { readonly route: string; readonly body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = `${init?.method} ${brainApiRoute(input)}`;
      if (init?.method === 'GET') return Response.json(NOTE);
      const body = init?.body === undefined ? {} : JSON.parse(String(init.body));
      sent.push({ route, body });
      const next = queue.shift();
      if (next === undefined) throw new Error('no answer queued');
      return next();
    }),
  );
  return sent;
}

beforeEach(() => {
  showBrainWindowInNode();
  noteServerLost();
});

afterEach(() => {
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const send = (rules: KeyedFileChangeTiming, scope = takeBrainRequestScope()) =>
  sendKeyedFileChange(duplicateItem, { item: NOTE_BY_ID }, { scope }, rules);

const rename = (rules: KeyedFileChangeTiming, item: FileItem) =>
  sendKeyedFileChange(
    moveItem,
    { item, toPath: 'Renamed.md' },
    { scope: takeBrainRequestScope() },
    rules,
  );

describe('sendKeyedFileChange', () => {
  it('sends one idempotency key and resends it with the same body after a lost answer', async () => {
    const sent = answers(lostAnswer, copied);
    const rules = timing();

    expect(await send(rules.value)).toEqual({
      ok: true,
      answer: { kind: 'file', path: 'Note copy.md', id: COPY.id },
    });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({
      route: `POST documents/${NOTE.id}/duplicate`,
      body: { idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    });
    expect(sent[1]).toEqual(sent[0]);
    expect(rules.waits).toEqual([500]);
  });

  it('resends after a dropped connection and settles on the retry answer', async () => {
    const sent = answers(dropped, copied);

    expect(await send(timing().value)).toMatchObject({ ok: true });
    expect(sent[1]?.body.idempotencyKey).toBe(sent[0]?.body.idempotencyKey);
  });

  it('keeps a copy unconfirmed when the brain refuses its retry as busy', async () => {
    const sent = answers(lostAnswer, () => publicApiError(429, 'BRAIN_BUSY', 'Busy'));

    expect(await send(timing().value)).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(2);
  });

  it('keeps a folder create unconfirmed when the connection drops and the retry is refused', async () => {
    const sent = answers(dropped, () => publicApiError(429, 'BRAIN_BUSY', 'Busy'));

    expect(
      await sendKeyedFileChange(createFolder, { path: 'New folder' }, {}, timing().value),
    ).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(2);
  });

  it('reports a missing document when the first attempt is refused', async () => {
    const sent = answers(missing);

    expect(await send(timing().value)).toMatchObject({
      ok: false,
      unconfirmed: false,
      message: 'Missing',
      refusal: { status: 404 },
    });
    expect(sent).toHaveLength(1);
  });

  it('keeps a rename unconfirmed when its retry cannot find the document', async () => {
    const sent = answers(lostAnswer, missing);

    expect(await rename(timing().value, NOTE_BY_ID)).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(2);
  });

  it('does not resend a rename addressed only by path; its outcome stays unknown', async () => {
    const sent = answers(lostAnswer, () => Response.json({ document: NOTE, links: LINKS }));

    expect(await rename(timing().value, NOTE_BY_PATH)).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(1);
  });

  it('does not resend a duplicate addressed only by path; its outcome stays unknown', async () => {
    const sent = answers(lostAnswer, copied);

    expect(
      await sendKeyedFileChange(duplicateItem, { item: NOTE_BY_PATH }, {}, timing().value),
    ).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(1);
  });

  it('resends a create, which names no existing item, with its key', async () => {
    const sent = answers(lostAnswer, () =>
      Response.json(folderItem('New folder'), { status: 201 }),
    );

    expect(
      await sendKeyedFileChange(createFolder, { path: 'New folder' }, {}, timing().value),
    ).toMatchObject({ ok: true, answer: { path: 'New folder' } });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.body.idempotencyKey).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(sent[1]).toEqual(sent[0]);
  });

  it.each([
    ['a taken name', () => publicApiError(409, 'NAME_COLLISION', 'Taken')],
    ['a server error', () => publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Broken')],
    ['a busy brain', () => publicApiError(429, 'BRAIN_BUSY', 'Busy')],
    [
      'a change made before the server failed',
      () => publicApiError(503, 'STORAGE_ERROR', 'Storage failed', { committed: true }),
    ],
    ['an answer it cannot read', () => Response.json({ id: 'doc_1' })],
  ])('does not resend %s', async (_name, answer) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sent = answers(answer, copied);

    expect(await send(timing().value)).toMatchObject({ ok: false });
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['no path', { document: { id: NOTE.id }, links: LINKS }],
    ['no report of its links', { document: NOTE }],
    ['nothing', null],
    ['a list', []],
  ])('never takes a move answered with %s for a move that was made', async (_name, body) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    answers(() => Response.json(body));

    expect(await rename(timing().value, NOTE_BY_ID)).toEqual({ ...UNCONFIRMED, refusal: null });
  });

  it('keeps the first outcome unknown when a retry is not sent because the browser went offline', async () => {
    const sent = answers(lostAnswer, dropped);
    expect(await send(goingOfflineBeforeTheRetry())).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(2);
  });

  it('gives back the lost answer once its retries are used, waiting longer each time', async () => {
    const sent = answers(lostAnswer, lostAnswer, lostAnswer, lostAnswer);
    const rules = timing();

    expect(await send(rules.value)).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(4);
    expect(rules.waits).toEqual([500, 1500, 3500]);
  });

  it('starts no retry that would begin after the retry window', async () => {
    const sent = answers(lostAnswer, lostAnswer, lostAnswer);
    const rules = timing({ retryWindowMs: 1_900 });

    expect(await send(rules.value)).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(2);
    expect(rules.waits).toEqual([500]);
  });

  it('stops after the retry window even if the wall clock steps back during the wait', async ({
    onTestFinished,
  }) => {
    const sent = answers(lostAnswer, copied);
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0);
    const wall = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    onTestFinished(() => {
      elapsed.mockRestore();
      wall.mockRestore();
    });
    const result = await send({
      ...KEYED_FILE_CHANGE_TIMING,
      wait: async () => {
        elapsed.mockReturnValue(21_000);
        wall.mockReturnValue(110_000);
        return true;
      },
    });
    expect(result).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(1);
  });

  it.each([20_001, -1])('keeps the first outcome if the timer wakes at %i ms', async (elapsed) => {
    const sent = answers(lostAnswer, copied);
    let now = 0;
    const rules = timing({
      now: () => now,
      wait: async () => {
        now = elapsed;
        return true;
      },
    });
    expect(await send(rules.value)).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(1);
  });

  it('stops retrying when the brain is left while it waits, and reports the change as cut off in flight', async () => {
    const sent = answers(lostAnswer, lostAnswer);
    const scope = takeBrainRequestScope();
    const rules = timing({
      wait: async (_ms, signal) => {
        switchBrainScope({ brainPath: null });
        return !signal.aborted;
      },
    });

    const error = await send(rules.value, scope).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(scopeCutOf(error)).toBe('in-flight');
    expect(sent).toHaveLength(1);
  });

  it('never makes in the next brain what was asked for in the brain it was left for, when no brain was named', async () => {
    const sent = answers(lostAnswer, lostAnswer);
    const rules = timing({
      wait: async () => {
        switchBrainScope({ brainPath: null });
        return true;
      },
    });

    expect(
      await sendKeyedFileChange(createFolder, { path: 'New folder' }, {}, rules.value),
    ).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(1);
  });
});

describe('sendFileDelete', () => {
  const deleted = () => Response.json({ document: NOTE, trashEntry: null });

  const remove = (rules: KeyedFileChangeTiming, item: FileItem = NOTE_BY_ID) =>
    sendFileDelete({ item }, { scope: takeBrainRequestScope() }, rules);

  it('settles on the answer of a retry that deletes the item', async () => {
    const sent = answers(lostAnswer, deleted);

    expect(await remove(timing().value)).toEqual({
      ok: true,
      answer: { id: NOTE.id, path: 'Note.md', trashEntry: null },
    });
    expect(sent).toEqual([
      { route: `DELETE documents/${NOTE.id}`, body: {} },
      { route: `DELETE documents/${NOTE.id}`, body: {} },
    ]);
  });

  it('keeps the first outcome unknown when a retry finds the item already gone', async () => {
    const sent = answers(lostAnswer, missing);

    expect(await remove(timing().value)).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(2);
  });

  it('keeps a delete unconfirmed when the retry is refused for a conflict', async () => {
    const sent = answers(lostAnswer, () =>
      publicApiError(409, 'CONCURRENT_OVERWRITE_REFUSED', 'In conflict'),
    );

    expect(await remove(timing().value)).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(2);
  });

  it('says a first try that finds nothing found nothing', async () => {
    const sent = answers(missing);

    expect(await remove(timing().value)).toMatchObject({
      ok: false,
      unconfirmed: false,
      refusal: { status: 404 },
    });
    expect(sent).toHaveLength(1);
  });

  it('keeps the first outcome unknown when a retry is not sent because the browser went offline', async () => {
    const sent = answers(lostAnswer, dropped);
    expect(await remove(goingOfflineBeforeTheRetry())).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(2);
  });

  it('resends a delete addressed by a link ID', async () => {
    const link = symlinkItem('Link.md', NOTE.path, null);
    const sent = answers(lostAnswer, () => Response.json(link));

    expect(
      await remove(timing().value, { kind: 'file', path: link.path, symlinkId: link.id }),
    ).toMatchObject({ ok: true });
    const request = { route: `DELETE symlinks/${link.id}`, body: {} };
    expect(sent).toEqual([request, request]);
  });

  it('does not resend a delete addressed only by path; its outcome stays unknown', async () => {
    const sent = answers(lostAnswer, deleted);

    expect(await remove(timing().value, NOTE_BY_PATH)).toMatchObject(UNCONFIRMED);
    expect(sent).toHaveLength(1);
  });
});
