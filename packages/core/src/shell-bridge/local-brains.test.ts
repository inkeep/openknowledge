import { describe, expect, test } from 'vitest';
import {
  BrainCreateAnswerSchema,
  BrainOpenAnswerSchema,
  BrainOpenEventSchema,
  BrainOpenFailureSchema,
  FolderOpenAnswerSchema,
  LocalBrainsRequestSchema,
  LocalBrainsResultSchema,
} from './local-brains.ts';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const SERVER_ORIGIN = 'http://127.0.0.1:52011';

describe('what a page asks of main about this computer’s brains', () => {
  test.each([
    { kind: 'open', waiterId: 'w1', brainId: BRAIN_ID },
    { kind: 'open', waiterId: 'w1', brainId: BRAIN_ID, stopHolder: true },
    { kind: 'leave', waiterId: 'w1' },
    { kind: 'cancel', waiterId: 'w1' },
    { kind: 'open-folder', waiterId: 'w2' },
    { kind: 'open-folder', waiterId: 'w2', startAt: '/Users/someone/Notes' },
    { kind: 'open-folder', waiterId: 'w2', selection: { id: 'picked-1' } },
    { kind: 'open-folder', waiterId: 'w2', selection: { id: 'picked-1', initialName: 'Notes' } },
    {
      kind: 'create',
      waiterId: 'w3',
      parent: '/Users/someone',
      name: 'Notes',
      initialName: 'Notes',
      editors: ['claude', 'cursor'],
    },
    { kind: 'reveal-folder', brainId: BRAIN_ID },
    { kind: 'check-deletion', brainId: BRAIN_ID, hintCause: 'damaged' },
    { kind: 'delete-unavailable', brainId: BRAIN_ID, expectedCause: 'folder-missing' },
    {
      kind: 'delete-open',
      brainId: BRAIN_ID,
      moveFolderToTrash: false,
      confirmedFolder: '/Users/someone/Notes',
    },
    {
      kind: 'delete-open',
      brainId: BRAIN_ID,
      moveFolderToTrash: true,
      confirmedFolder: '/Users/someone/Notes',
    },
  ])('admits %j', (request) => {
    expect(LocalBrainsRequestSchema.safeParse(request).success).toBe(true);
  });

  test.each([
    [
      'a delete of a record outside the brain store',
      {
        kind: 'delete-open',
        brainId: '../notes',
        moveFolderToTrash: false,
        confirmedFolder: '/Users/someone/Notes',
      },
    ],
    [
      'a delete that does not say which folder the user confirmed',
      { kind: 'delete-open', brainId: BRAIN_ID, moveFolderToTrash: true },
    ],
    ['an empty waiter id', { kind: 'leave', waiterId: '' }],
    [
      'a stop of the holder that is not asked for',
      { kind: 'open', waiterId: 'w1', brainId: BRAIN_ID, stopHolder: false },
    ],
    ['a field the request does not have', { kind: 'cancel', waiterId: 'w1', folder: '/tmp' }],
    [
      'a path for the folder to reveal',
      { kind: 'reveal-folder', brainId: BRAIN_ID, folder: '/tmp' },
    ],
    ['a kind main does not handle', { kind: 'unknown', brainId: BRAIN_ID }],
    [
      'a folder request that both browses and confirms a pick',
      {
        kind: 'open-folder',
        waiterId: 'w2',
        startAt: '/Users/someone/Notes',
        selection: { id: 'picked-1' },
      },
    ],
    [
      'an editor main cannot wire',
      {
        kind: 'create',
        waiterId: 'w3',
        parent: '/a',
        name: 'N',
        initialName: 'N',
        editors: ['emacs'],
      },
    ],
    [
      'a new brain with no name typed for it',
      { kind: 'create', waiterId: 'w3', parent: '/a', name: 'N', editors: [] },
    ],
  ])('refuses %s', (_case, request) => {
    expect(LocalBrainsRequestSchema.safeParse(request).success).toBe(false);
  });

  test('refuses a delete without a folder choice as an invalid request union', () => {
    const parsed = LocalBrainsRequestSchema.safeParse({ kind: 'delete-open', brainId: BRAIN_ID });
    expect(parsed.error?.issues).toMatchObject([{ code: 'invalid_union', path: [] }]);
  });
});

describe('what main answers', () => {
  test('only a brain in use has another window to focus', () => {
    for (const kind of ['delete-open', 'delete-unavailable']) {
      const result = (reason: string, otherWindow?: boolean) =>
        LocalBrainsResultSchema.safeParse({
          kind,
          result: {
            kind: 'refused',
            refusal: {
              reason,
              ...(kind === 'delete-open' ? { message: 'Still running' } : {}),
              ...(otherWindow === undefined ? {} : { otherWindow }),
            },
          },
        }).success;
      expect(result('busy')).toBe(true);
      expect(result('busy', true)).toBe(false);
      expect(result('in-use')).toBe(false);
      expect(result('in-use', false)).toBe(true);
      expect(result('in-use', true)).toBe(true);
    }
  });

  test('a deletion can leave the folder’s status unconfirmed', () => {
    const answer = {
      kind: 'delete-open',
      result: { kind: 'deleted', folder: { path: '/fixture/notes', outcome: 'unconfirmed' } },
    };
    expect(LocalBrainsResultSchema.parse(answer)).toEqual(answer);
  });

  test.each([
    { kind: 'ready', origin: SERVER_ORIGIN },
    {
      kind: 'failed',
      failure: { kind: 'held-by-another-app', message: 'Held.', canStopHolder: true },
    },
    { kind: 'failed', failure: { kind: 'cannot-open', message: null } },
    { kind: 'failed', failure: { kind: 'folder-not-found', folder: '/Users/someone/Notes' } },
    { kind: 'failed', failure: { kind: 'not-on-this-computer', message: 'Not here.' } },
    { kind: 'failed', failure: { kind: 'could-not-start', message: 'Timed out.' } },
    {
      kind: 'failed',
      failure: {
        kind: 'moved-to-cloud',
        conversion: { state: 'converted', projectUrl: 'https://app.example/brains/x' },
      },
    },
    { kind: 'failed', failure: { kind: 'background-process-needs-you' } },
    { kind: 'stopped-waiting' },
  ])('an open answers $kind', (answer) => {
    expect(BrainOpenAnswerSchema.safeParse(answer).success).toBe(true);
  });

  test('a brain server’s origin is on 127.0.0.1, never another loopback name', () => {
    expect(
      BrainOpenAnswerSchema.safeParse({ kind: 'ready', origin: 'http://localhost:52011' }).success,
    ).toBe(false);
    expect(
      BrainOpenAnswerSchema.safeParse({ kind: 'ready', origin: `${SERVER_ORIGIN}/api` }).success,
    ).toBe(false);
  });

  test('an open by folder or a create that set up a new brain names its id when it is ready', () => {
    expect(FolderOpenAnswerSchema.safeParse({ kind: 'ready', origin: SERVER_ORIGIN }).success).toBe(
      false,
    );
    expect(
      FolderOpenAnswerSchema.safeParse({ kind: 'ready', origin: SERVER_ORIGIN, brainId: BRAIN_ID })
        .success,
    ).toBe(true);
    expect(
      BrainCreateAnswerSchema.safeParse({ kind: 'ready', origin: SERVER_ORIGIN, brainId: BRAIN_ID })
        .success,
    ).toBe(true);
  });

  test.each([
    { kind: 'dismissed' },
    { kind: 'brain', brain: { host: 'device', brainId: BRAIN_ID }, enclosing: true },
    {
      kind: 'needs-sign-in',
      folder: '/Users/someone/Synced',
      brain: { host: 'cloud', server: 'https://app.example', brainId: BRAIN_ID },
    },
  ])('an open by folder answers $kind', (answer) => {
    expect(FolderOpenAnswerSchema.safeParse(answer).success).toBe(true);
  });

  test('a create that fails names the reason today’s dialog words', () => {
    expect(
      BrainCreateAnswerSchema.safeParse({
        kind: 'create-failed',
        reason: 'target-not-empty',
        message: 'The folder is not empty.',
      }).success,
    ).toBe(true);
    expect(
      BrainCreateAnswerSchema.safeParse({
        kind: 'create-failed',
        reason: 'disk-full',
        message: 'x',
      }).success,
    ).toBe(false);
  });

  test('each result names the kind of request it answers', () => {
    expect(
      LocalBrainsResultSchema.safeParse({ kind: 'reveal-folder', result: 'revealed' }).success,
    ).toBe(true);
    expect(
      LocalBrainsResultSchema.safeParse({ kind: 'reveal-folder', result: { kind: 'ready' } })
        .success,
    ).toBe(false);
  });
});

describe('what main tells a page while a brain opens', () => {
  test.each([
    { kind: 'importing', waiterId: 'w2', folder: '/Users/someone/Notes' },
    {
      kind: 'progress',
      waiterId: 'w2',
      progress: { phase: 'importing', done: 3, total: 40 },
    },
    { kind: 'identified', waiterId: 'w2', brainId: BRAIN_ID },
  ])('$kind', (event) => {
    expect(BrainOpenEventSchema.safeParse(event).success).toBe(true);
  });

  test('a progress frame carries the start operation’s own phases only', () => {
    expect(
      BrainOpenEventSchema.safeParse({
        kind: 'progress',
        waiterId: 'w2',
        progress: { phase: 'checking', done: 0, total: 1 },
      }).success,
    ).toBe(false);
  });
});

test('an open refusal distinguishes damage from a lock and rejects conflicting evidence', () => {
  const refusal = { kind: 'cannot-open', message: 'Unable to open', unopenableCause: 'damaged' };
  expect(BrainOpenFailureSchema.parse(refusal)).toEqual(refusal);
  expect(
    BrainOpenFailureSchema.safeParse({
      ...refusal,
      lockRefusal: { reason: 'busy', lockPath: '/lock' },
    }).success,
  ).toBe(false);
  expect(
    BrainOpenFailureSchema.safeParse({ ...refusal, unopenableCause: 'folder-unreadable' }).success,
  ).toBe(false);
});

test('unavailable deletion requires a lasting cause and never accepts folder disposal', () => {
  const request = { kind: 'delete-unavailable', brainId: BRAIN_ID };
  for (const fields of [
    { brainId: '..', expectedCause: 'damaged' },
    {},
    { expectedCause: 'folder-unreadable' },
    { expectedCause: 'damaged', moveFolderToTrash: true },
  ])
    expect(LocalBrainsRequestSchema.safeParse({ ...request, ...fields }).success).toBe(false);
});
