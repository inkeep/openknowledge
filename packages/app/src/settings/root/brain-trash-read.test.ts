import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BrainActionError, brainActionOptions } from '@/settings/root/brain-action';
import {
  brainTrashReadOptions,
  emptyBrainTrash,
  restoreBrainTrashEntry,
} from '@/settings/root/brain-trash';
import type { BrainSettingsPlace } from '@/settings/root/settings-root';

const brainId =
  parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69') ??
  expect.unreachable('the fixture brain id does not parse');

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function placeWithTrash(pageAt: (cursor: string | null) => object): BrainSettingsPlace {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://brain.test',
    fetch: async (url, { method = 'GET' }) =>
      method === 'GET'
        ? Response.json(pageAt(new URL(url).searchParams.get('cursor')))
        : new Response('upstream timed out', { status: 504 }),
  });
  return { brain: { host: 'device', brainId }, connect: async () => ({ api, brainId: 'local' }) };
}

function entry(id: string) {
  return {
    id,
    kind: 'document',
    path: `notes/${id}`,
    deletedAt: '2026-11-12T12:00:00.000Z',
    createdAt: '2026-11-12T12:00:00.000Z',
    expiresAt: '2026-11-19T12:00:00.000Z',
    bytes: 1024,
    fileCount: 1,
  };
}

const UNREADABLE = { kind: 'bundle' };

function trashHolding(items: readonly object[]) {
  return placeWithTrash(() => ({ items, nextCursor: null, retentionDays: 7 }));
}

test('the trash is read page after page, and an entry that cannot be read keeps its place', async () => {
  const place = placeWithTrash((cursor) =>
    cursor === null
      ? { items: [entry('one'), UNREADABLE], nextCursor: 'more', retentionDays: 30 }
      : { items: [entry('two')], nextCursor: null, retentionDays: 30 },
  );
  const trash = await new QueryClient().query(brainTrashReadOptions(place));
  expect(trash).toEqual({
    items: [
      expect.objectContaining({ id: 'one' }),
      { kind: 'unreadable', position: 1 },
      expect.objectContaining({ id: 'two' }),
    ],
    retentionDays: 30,
  });
});

async function outcomeOf(change: Promise<unknown>): Promise<string> {
  return change.then(
    () => 'done',
    (error: unknown) => {
      if (error instanceof BrainActionError) return error.failure.kind;
      throw error;
    },
  );
}

describe('a change to the trash whose answer was lost', () => {
  const restoreOne = (place: BrainSettingsPlace) =>
    new MutationObserver(
      new QueryClient(),
      brainActionOptions(place, restoreBrainTrashEntry),
    ).mutate({ entryId: 'one' });
  const emptyOneAndTwo = (place: BrainSettingsPlace) =>
    new MutationObserver(new QueryClient(), brainActionOptions(place, emptyBrainTrash)).mutate({
      listedEntryIds: ['one', 'two'],
    });

  test.each([
    {
      change: 'a restore',
      send: restoreOne,
      left: 'another entry',
      items: [entry('two')],
      outcome: 'done',
    },
    {
      change: 'a restore',
      send: restoreOne,
      left: 'the entry',
      items: [entry('one')],
      outcome: 'unanswered',
    },
    {
      change: 'a restore',
      send: restoreOne,
      left: 'an entry it cannot read',
      items: [UNREADABLE],
      outcome: 'unanswered',
    },
    {
      change: 'an empty',
      send: emptyOneAndTwo,
      left: 'an entry deleted since',
      items: [entry('three')],
      outcome: 'done',
    },
    {
      change: 'an empty',
      send: emptyOneAndTwo,
      left: 'one of the entries it listed',
      items: [entry('two')],
      outcome: 'failed',
    },
  ])('$change that left $left in the trash ends $outcome', async ({ send, items, outcome }) => {
    expect(await outcomeOf(send(trashHolding(items)))).toBe(outcome);
  });
});
