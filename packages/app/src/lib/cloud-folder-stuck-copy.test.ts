import { carriedHoldDetail } from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, describe, expect, test } from 'vitest';
import { i18n } from '@/lib/i18n';
import { assetHoldReasonCopy, cloudFolderStuckDocCopy } from './cloud-folder-stuck-copy';

beforeAll(() => {
  i18n.activate('en');
});

describe('cloud folder growth-limit copy', () => {
  test('a JSON document is described as a document rather than a page', () => {
    expect(
      cloudFolderStuckDocCopy({
        owner: 'user',
        attempts: 1,
        relPath: 'config/data.json',
        reason: 'page-too-large',
        shape: null,
        detail: null,
        limitBytes: 512 * 1024,
      }),
    ).toEqual({
      reason:
        "data.json is larger than the 512 KiB document limit, so your change wasn't uploaded.",
      nextStep:
        'Make the file smaller, or keep it as a read-only file. Keeping it replaces the shared editable document with a file for everyone in this brain.',
    });
  });
});

describe('cloud folder upload-limit copy', () => {
  const oversized = {
    owner: 'user',
    attempts: 1,
    relPath: 'Recordings/review/walkthrough.mp4',
    reason: 'too-large',
    shape: null,
    detail: null,
  } as const;

  test('a file over the upload limit names the limit, says it syncs once smaller and how to keep it local', () => {
    expect(cloudFolderStuckDocCopy({ ...oversized, limitBytes: 100 * 1024 * 1024 })).toEqual({
      reason: 'walkthrough.mp4 is larger than the 100 MiB upload limit.',
      nextStep:
        'Make it 100 MiB or smaller and it syncs on its own. To keep it only on this computer, move it out of the synced folder. Moving it out also deletes any copy already in the cloud.',
    });
  });

  test('a file over a limit the host did not name still says how to recover', () => {
    expect(cloudFolderStuckDocCopy(oversized)).toEqual({
      reason: 'This file is too large to upload',
      nextStep:
        'Make it smaller and it syncs on its own. To keep it only on this computer, move it out of the synced folder. Moving it out also deletes any copy already in the cloud.',
    });
  });
});

describe('cloud folder name-refused copy', () => {
  const folder = 'Résumés'.normalize('NFD');

  test('a page refused in a folder whose name has decomposed accents is told the refused name may be the folder’s', () => {
    expect(
      cloudFolderStuckDocCopy({
        owner: 'user',
        attempts: 1,
        relPath: `${folder}/notes.md`,
        reason: 'name-refused',
        shape: null,
        detail: `'${folder}/notes.md' stays on this computer because '${folder}' has decomposed accents`,
      }),
    ).toEqual({
      reason:
        "The cloud won't accept the name of this file or of a folder it's in. Rename the file or folder to sync it",
      nextStep: null,
    });
  });

  test('an attachment hold in a folder whose name has decomposed accents keeps the general copy', () => {
    expect(
      cloudFolderStuckDocCopy({
        owner: 'user',
        attempts: 1,
        relPath: `${folder}/CON.png`,
        reason: 'name-refused',
        shape: null,
        detail: null,
      }),
    ).toEqual({
      reason: "The cloud won't accept this file's name. Rename it to sync it",
      nextStep: null,
    });
  });
});

describe('cloud folder hold carried over from the move', () => {
  test.each(['both-modified', 'delete-modify'] as const)(
    'a %s hold carried over from the move names its cause and says it has been on hold since the move',
    (shape) => {
      expect(
        cloudFolderStuckDocCopy({
          owner: 'user',
          attempts: 1,
          relPath: 'notes/plan.md',
          reason: 'conflict',
          shape,
          detail: carriedHoldDetail('hard-link'),
        }),
      ).toEqual({
        reason: 'Files with a second hard link',
        nextStep:
          "On hold since this brain moved to the cloud. This file doesn't sync until you resolve it.",
      });
    },
  );

  test('an ordinary conflict keeps its own copy', () => {
    expect(
      cloudFolderStuckDocCopy({
        owner: 'user',
        attempts: 1,
        relPath: 'notes/plan.md',
        reason: 'conflict',
        shape: 'both-modified',
        detail: null,
      }),
    ).toEqual({ reason: 'You and the cloud both changed this file', nextStep: null });
  });

  test('a conflict over a page that lost most of its text says so without naming who removed it', () => {
    expect(
      cloudFolderStuckDocCopy({
        owner: 'user',
        attempts: 1,
        relPath: 'notes/plan.md',
        reason: 'conflict',
        shape: 'both-modified',
        detail: 'suspect-emptying',
      }),
    ).toEqual({
      reason: "Most of this file's text was deleted, on this device, in the cloud or both",
      nextStep: null,
    });
  });
});

describe('attachment hold sentence in the file status', () => {
  test('a folder file the cloud rejected says retries stopped and the file is kept', () => {
    expect(assetHoldReasonCopy('cloud-rejected', 'folder', undefined)).toBe(
      'Automatic retries stopped. Your file is kept. Edit it to try again, or report the problem.',
    );
  });
});
