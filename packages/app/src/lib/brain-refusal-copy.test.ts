import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { serverActionRefusal } from '@/test-utils/brain-action-refusal.test-helper';
import { brainRefusalCopy } from './brain-refusal-copy';

test('a denied purge calls for workspace membership even when the guest already edits', async () => {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://app.example.test',
    validation: 'except-outputs',
    fetch: async () =>
      serverActionRefusal('permission', {
        permission: 'can_purge_trash',
        reasons: ['workspace_membership_required'],
      }),
  });
  const copy = await client.brains.trash
    .empty({ brainId: '11111111-2222-4333-8444-555555555555' })
    .then(() => expect.unreachable('the server refused the purge'), brainRefusalCopy);
  expect(copy).toBe('Only workspace members can do this.');
});
