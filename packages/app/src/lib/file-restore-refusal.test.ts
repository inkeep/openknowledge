import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { AssetItem } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { assertAssetReady } from '@/lib/asset-read';
import { restoreAssetVersion } from '@/lib/asset-versions-client';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { i18n } from '@/lib/i18n';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { uploadingAssetItem } from '@/test-utils/file-items.test-helper';
import {
  fileRestoreRefusalCopy,
  fileRestoreRefusalOf,
  fileRestoreRefusalRelists,
} from './file-restore-refusal';

function refusalOfRead(read: AssetItem) {
  try {
    assertAssetReady(read);
  } catch (error) {
    return fileRestoreRefusalOf(error, 'read');
  }
  throw new Error('the asset read was ready');
}

test.each([
  ['incomplete', 'upload-unfinished'],
  ['uploading', 'uploading'],
] as const)(
  'a restore that reads a file whose status is %s is refused as %s',
  (status, refusal) => {
    expect(refusalOfRead(uploadingAssetItem('media/clip.mp4', status))).toBe(refusal);
  },
);

function laterOutageApi() {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () =>
      publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'),
  });
}

async function failureOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => expect.unreachable('the call resolved'),
    (error: unknown) => error,
  );
}

test('a restore answered 503 under a code this build does not know may have applied', async () => {
  const error = await failureOf(
    laterOutageApi().brains.assets.versions.restore({
      params: { brainId: 'brain-one', assetId: 'asset-one', version: 'v-1' },
      body: { ifMatch: '"etag-one"' },
    }),
  );
  expect(fileRestoreRefusalOf(error, 'write')).toBe('unconfirmed');
});

test('the lookup before a restore, answered 503 under a code this build does not know, reads as unavailable', async () => {
  const error = await failureOf(
    laterOutageApi().brains.assets.lookup({ brainId: 'brain-one', path: 'media/clip.mp4' }),
  );
  expect(fileRestoreRefusalOf(error, 'read')).toBe('unavailable');
});

describe('what a refused restore says, and whether the list is read again', () => {
  const UNCONFIRMED = {
    copy: 'Couldn’t confirm the restore. The list shows the file’s current version.',
    relists: true,
  };
  const EDITOR_NEEDED = {
    copy: 'Only editors can restore a version. Ask a brain Owner or Editor for edit access.',
    relists: false,
  };

  beforeEach(() => {
    vi.stubGlobal('window', { location: new URL('http://local/') });
    setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  });

  afterEach(() => {
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test.for<{
    readonly when: string;
    readonly answer: () => Response | Promise<Response>;
    readonly says: { readonly copy: string; readonly relists: boolean };
  }>([
    {
      when: 'a teammate changed the file',
      answer: () =>
        publicApiError(412, 'PRECONDITION_FAILED', 'Precondition failed', {
          type: 'urn:openknowledge:error:precondition-failed',
          etag: '"sha256-newer"',
        }),
      says: { copy: 'This file changed since you opened its history', relists: true },
    },
    {
      when: 'the file was deleted',
      answer: () =>
        publicApiError(404, 'NOT_FOUND', 'Asset not found.', {
          type: 'urn:openknowledge:error:asset-not-found',
        }),
      says: { copy: 'This file was deleted, so its versions can’t be restored.', relists: true },
    },
    {
      when: 'the member cannot edit',
      answer: () =>
        publicApiError(403, 'INSUFFICIENT_ROLE', 'Forbidden', {
          permission: 'can_edit',
          reasons: ['insufficient_role'],
        }),
      says: EDITOR_NEEDED,
    },
    {
      when: 'the member cannot edit, nor can anyone',
      answer: () =>
        publicApiError(403, 'INSUFFICIENT_ROLE', 'Forbidden', {
          permission: 'can_edit',
          reasons: ['insufficient_role', 'workspace_read_only'],
        }),
      says: EDITOR_NEEDED,
    },
    {
      when: 'the workspace is read-only',
      answer: () =>
        publicApiError(409, 'WORKSPACE_READ_ONLY', 'This workspace is read-only.', {
          permission: 'can_edit',
          reasons: ['workspace_read_only'],
        }),
      says: {
        copy: 'This workspace is read-only until a workspace owner subscribes.',
        relists: false,
      },
    },
    {
      when: 'the file left its skill folder',
      answer: () =>
        publicApiError(400, 'BAD_REQUEST', 'Not in a skill folder', {
          type: 'urn:openknowledge:error:invalid-request',
          field: 'version',
        }),
      says: {
        copy: 'This version is a skill file, and this file is no longer in a skill folder. Move it into a skill folder to restore this version.',
        relists: false,
      },
    },
    {
      when: 'the request itself is invalid',
      answer: () =>
        publicApiError(400, 'BAD_REQUEST', 'Invalid request', {
          type: 'urn:openknowledge:error:invalid-request',
        }),
      says: { copy: 'Restore failed. The file is unchanged.', relists: false },
    },
    {
      when: 'the file is still uploading',
      answer: () => publicApiError(409, 'ASSET_NOT_READY', 'Not ready', { state: 'uploading' }),
      says: { copy: 'This file is still uploading. Try again once it finishes.', relists: false },
    },
    {
      when: 'the bytes of the version are gone',
      answer: () => publicApiError(410, 'VERSION_UNREADABLE', 'No longer stored'),
      says: { copy: 'This version can no longer be read.', relists: false },
    },
    {
      when: 'the brain failed to finish opening',
      answer: () =>
        publicApiError(503, 'SERVICE_UNAVAILABLE', 'Project failed to open', {
          reason: 'unavailable',
          type: 'urn:openknowledge:error:brain-open-failed',
        }),
      says: { copy: "This brain couldn't finish opening, so editing is off.", relists: false },
    },
    {
      when: 'it committed before its answer failed',
      answer: () =>
        publicApiError(503, 'SERVICE_UNAVAILABLE', 'Restored, but could not be read', {
          committed: true,
        }),
      says: UNCONFIRMED,
    },
    {
      when: 'the server failed',
      answer: () => publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Internal server error'),
      says: UNCONFIRMED,
    },
    {
      when: 'the answer was lost',
      answer: () => Promise.reject(new TypeError('Failed to fetch')),
      says: UNCONFIRMED,
    },
    {
      when: 'the answer names no version',
      answer: () => Response.json({ etag: '"sha256-restored"' }),
      says: UNCONFIRMED,
    },
    {
      when: 'the answer names no etag',
      answer: () => Response.json({ version: 'v-restored' }),
      says: UNCONFIRMED,
    },
  ])('a file restore refused because $when says so', async ({ answer, says }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer()),
    );

    const error = await failureOf(
      restoreAssetVersion(
        { assetId: assetIdOf('files/archive.zip'), version: 'v-1', ifMatch: '"sha256-current"' },
        takeBrainRequestScope(),
      ),
    );

    const refusal = fileRestoreRefusalOf(error, 'write');
    expect({
      copy: fileRestoreRefusalCopy(refusal, (message) => i18n._(message)),
      relists: fileRestoreRefusalRelists(refusal),
    }).toEqual(says);
  });
});
