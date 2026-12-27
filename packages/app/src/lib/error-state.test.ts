import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { toast, toastId } from '@/lib/toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { resolveErrorMessage, runWithToast } from './error-state';
import { markThisComputerFailure } from './this-computer-failure';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const VIEW_ONLY =
  'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.';

async function refusalFor(reason: 'permission' | 'superseded'): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: async () =>
      publicApiError(403, 'FORBIDDEN', 'Forbidden', {
        reason,
        permission: 'can_edit',
        retryable: reason === 'superseded',
      }),
  });
  return client.brains.documents
    .create({ brainId: 'project-1', path: 'notes.md', content: '' })
    .catch((error: unknown) => error);
}

test('a refusal for a missing edit permission says the person can only view', async () => {
  expect(resolveErrorMessage(await refusalFor('permission'), 'fallback')).toBe(VIEW_ONLY);
});

test('a refusal because access changed during the request does not say the person can only view', async () => {
  expect(resolveErrorMessage(await refusalFor('superseded'), 'fallback')).not.toBe(VIEW_ONLY);
});

test.each([
  {
    failure: 'a lost connection in a Cloud brain',
    pathname: '/sample-space/sample-brain',
    error: new TypeError('Failed to fetch'),
    title: "You're offline or can't reach the cloud. Reconnect and try again.",
  },
  {
    failure: 'a lost call to this computer while a Cloud brain is open',
    pathname: '/sample-space/sample-brain',
    error: markThisComputerFailure(new TypeError('Failed to fetch')),
    title: 'The server is unavailable right now. Try again in a moment.',
  },
  {
    failure: 'a request that a Cloud brain never answers',
    pathname: '/sample-space/sample-brain',
    error: new DOMException('Request timed out after 30000ms', 'TimeoutError'),
    title: "You're offline or can't reach the cloud. Reconnect and try again.",
  },
  {
    failure: 'a request that a local brain never answers',
    pathname: '/',
    error: new DOMException('Request timed out after 30000ms', 'TimeoutError'),
    title: 'The server is unavailable right now. Try again in a moment.',
  },
  {
    failure: 'any other failure in a Cloud brain',
    pathname: '/sample-space/sample-brain',
    error: new Error('Permission denied'),
    title: 'Permission denied',
  },
  {
    failure: 'a lost connection to a local brain',
    pathname: '/',
    error: new TypeError('Failed to fetch'),
    title: 'The server is unavailable right now. Try again in a moment.',
  },
])('the error toast of a failed action explains $failure', async ({ pathname, error, title }) => {
  vi.stubGlobal('window', { location: { pathname } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const show = vi.spyOn(toast, 'show').mockReturnValue(toastId('shown'));

  await runWithToast(async () => {
    throw error;
  }, 'Action failed');

  expect(show.mock.calls).toEqual([[{ title, tone: 'error' }]]);
});
