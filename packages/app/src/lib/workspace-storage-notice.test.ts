import { expect, test } from 'vitest';
import { workspaceStorageReading } from './workspace-storage-notice';

const IDENTITY = {
  accountId: 'account-ada',
  workspaceId: '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d',
};
const PAGES_LIMIT = 2_000_000_000;
const FILES_LIMIT = 10_000_000_000;
const LIMITS = { documentStorage: PAGES_LIMIT, assetStorage: FILES_LIMIT };

function pages(status: string, usedBytes: number) {
  return { status, usedBytes, limitBytes: PAGES_LIMIT };
}

function files(status: string, usedBytes: number, limitBytes: number | null = FILES_LIMIT) {
  return { status, usedBytes, limitBytes };
}

function reading(
  documentStorage: ReturnType<typeof pages>,
  assetStorage: ReturnType<typeof files>,
) {
  return workspaceStorageReading(IDENTITY.accountId, {
    workspaceId: IDENTITY.workspaceId,
    documentStorage,
    assetStorage,
  });
}

test('a workspace over one limit and near the other is over, naming only the limit it is over', () => {
  expect(reading(pages('near', PAGES_LIMIT), files('over', 11_400_000_000))).toEqual({
    ...IDENTITY,
    status: 'over',
    over: [{ limit: 'assetStorage', usedBytes: 11_400_000_000, limitBytes: FILES_LIMIT }],
    limits: LIMITS,
  });
});

test('a workspace near both limits is near, naming both', () => {
  expect(reading(pages('near', 1_900_000_000), files('near', 9_500_000_000))).toEqual({
    ...IDENTITY,
    status: 'near',
    near: [
      { limit: 'documentStorage', usedBytes: 1_900_000_000, limitBytes: PAGES_LIMIT },
      { limit: 'assetStorage', usedBytes: 9_500_000_000, limitBytes: FILES_LIMIT },
    ],
    limits: LIMITS,
  });
});

test.each([
  ['the API reports within its limits', files('within', 9_500_000_000)],
  ['the API reports in a status this app does not know', files('nearly-over', 9_900_000_000)],
  ['has no cap on what the API reports near', files('near', 99_000_000_000, null)],
])('a workspace that %s shows no notice', (_case, assetStorage) => {
  expect(reading(pages('within', 1_200_000_000), assetStorage)).toEqual({
    ...IDENTITY,
    status: 'within',
  });
});
