import {
  FOLDER_SYNC_REFUSAL_CODES,
  type FolderSyncBrain,
  type FolderSyncRefusalCode,
  type FolderSyncReply,
} from '@inkeep/openknowledge-core/server';
import { CREATE_FROM_FOLDER_REFUSALS } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import { readCreateFromFolderReply } from './create-from-folder.ts';

const BRAIN: FolderSyncBrain = {
  id: '0195ca00-0000-7000-8000-0000000000a1',
  name: 'Trip journal',
  alias: 'trip-journal',
  qualifiedName: 'acme/trip-journal',
  url: 'https://cloud.example.com',
};
const FOLDER = '/demo/Field notes';

function bound(result: 'synced' | 'syncing'): FolderSyncReply {
  return {
    kind: 'report',
    report: {
      result,
      created: true,
      brain: BRAIN,
      folder: FOLDER,
      phase: null,
      pending: 0,
      next: '',
    },
  };
}

function madeNotSynced(code: string): FolderSyncReply {
  return {
    kind: 'report',
    report: {
      result: 'created-not-synced',
      created: true,
      brain: BRAIN,
      folder: FOLDER,
      failure: { code, message: 'm' },
      retry: {
        command: 'open-knowledge-cloud brains create_from_folder',
        op: {
          kind: 'create_from_folder',
          folder: FOLDER,
          name: 'Trip journal',
          alias: 'trip-journal',
          workspaceId: 'org-acme',
          uploadConsent: true,
        },
      },
      next: '',
    },
  };
}

function bindFailure(
  code: string,
  marks: { needsApproval?: boolean; unreadable?: boolean } = {},
): FolderSyncReply {
  return {
    kind: 'report',
    report: {
      result: 'created-not-synced',
      created: true,
      brain: BRAIN,
      folder: FOLDER,
      failure: { code, message: 'm', ...marks },
      retry: {
        brain: BRAIN.id,
        command: 'open-knowledge-cloud brains bind_folder',
        op: { kind: 'bind_folder', folder: FOLDER, uploadConsent: false },
      },
      next: '',
    },
  };
}

function refusal(code: FolderSyncRefusalCode): FolderSyncReply {
  return { kind: 'refused', code, message: 'm', retryable: false };
}

const CONSENT: FolderSyncReply = {
  kind: 'refused',
  code: 'upload-consent-required',
  message: 'The folder has 3 files.',
  retryable: false,
  files: 3,
  bytes: 32_841,
  countComplete: true,
  uploadTo: 'a new Cloud brain in the workspace Acme',
};

describe('what the dialog hears back from the background process', () => {
  test('expired consent asks for a fresh attempt without treating the brain as gone', () => {
    expect(
      readCreateFromFolderReply({
        ...refusal('cloud-brain-required'),
        retryable: false,
        approvalExpired: true,
      })?.answer,
    ).toEqual({ kind: 'refused', reason: 'try-again' });
    expect(readCreateFromFolderReply(madeNotSynced('upload-consent-required'))?.answer).toEqual({
      kind: 'made-not-syncing',
      reason: 'try-again',
      needsApproval: true,
    });
  });

  test.each([
    ['cloud-sign-in-required', 'sign-in'],
    ['cloud-unavailable', 'try-again'],
  ] as const)(
    'an account check that returns %s keeps its recovery step without reusing consent',
    (code, reason) => {
      expect(readCreateFromFolderReply(bindFailure(code, { needsApproval: true }))?.answer).toEqual(
        {
          kind: 'made-not-syncing',
          reason,
          needsApproval: true,
        },
      );
    },
  );

  test('a bind command without consent does not invalidate the desktop creation approval', () => {
    expect(readCreateFromFolderReply(bindFailure('cloud-unavailable'))?.answer).toEqual({
      kind: 'made-not-syncing',
      reason: 'try-again',
    });
  });

  test('a folder with files asks for consent with the count and size the background process measured', () => {
    expect(readCreateFromFolderReply(CONSENT)?.answer).toEqual({
      kind: 'consent-needed',
      files: 3,
      bytes: 32_841,
      countComplete: true,
    });
  });

  test('a consent refusal that does not carry the count, the size and whether the count is complete asks the person to try again', () => {
    const { countComplete: _countComplete, ...withoutCompleteness } = CONSENT;
    expect(readCreateFromFolderReply(withoutCompleteness)?.answer).toEqual({
      kind: 'refused',
      reason: 'try-again',
    });
  });

  test.each(['synced', 'syncing'] as const)(
    'a brain that was made and bound (%s) is where the window goes',
    (result) => {
      expect(readCreateFromFolderReply(bound(result))).toEqual({
        answer: {
          kind: 'created',
          brain: { host: 'cloud', server: 'https://cloud.example.com', brainId: BRAIN.id },
        },
        host: { result, brainId: BRAIN.id },
      });
    },
  );

  test('a bound brain that is blocked is still where the window goes', () => {
    const blocked: FolderSyncReply = {
      kind: 'report',
      report: {
        result: 'blocked',
        blocked: { code: 'review-pending', message: 'm' },
        created: true,
        brain: BRAIN,
        folder: FOLDER,
        phase: null,
        pending: 0,
        next: '',
      },
    };
    expect(readCreateFromFolderReply(blocked)?.answer.kind).toBe('created');
  });

  test.each([
    ['brain-not-ready', 'try-again'],
    ['git-branches-required', 'git-branches'],
    ['cloud-sign-in-required', 'sign-in'],
  ] as const)(
    'a brain made but not synced because of %s says the brain was made, with the reason %s',
    (code, reason) => {
      expect(readCreateFromFolderReply(madeNotSynced(code))).toEqual({
        answer: { kind: 'made-not-syncing', reason },
        host: { result: 'created-not-synced', brainId: BRAIN.id, failureCode: code },
      });
    },
  );

  test.each([
    ['already-bound', 'folder-in-use'],
    ['inside-brain', 'folder-in-use'],
    ['invalid-arguments', 'brain-already-made'],
    ['cloud-brain-required', 'brain-gone'],
    ['folder-missing', 'folder-gone'],
    ['folder-unreadable', 'folder-not-supported'],
    ['unsafe-location', 'folder-not-supported'],
    ['unsupported-project-filesystem', 'folder-not-supported'],
    ['git-branches-required', 'git-branches'],
    ['cloud-sign-in-required', 'sign-in'],
    ['brain-action-permission', 'no-permission'],
    ['cloud-unavailable', 'try-again'],
    ['client-outdated', 'update-app'],
  ] as const)('the refusal %s reads as %s', (code, reason) => {
    expect(readCreateFromFolderReply(refusal(code))).toEqual({
      answer: { kind: 'refused', reason },
      host: { code },
    });
  });

  test('only a folder that could not be read is called unreadable, before and after its brain is made', () => {
    expect(
      readCreateFromFolderReply({ ...refusal('folder-unreadable'), unreadable: true })?.answer,
    ).toEqual({ kind: 'refused', reason: 'folder-unreadable' });
    expect(
      readCreateFromFolderReply(bindFailure('folder-unreadable', { unreadable: true }))?.answer,
    ).toEqual({ kind: 'made-not-syncing', reason: 'folder-unreadable' });
    expect(readCreateFromFolderReply(bindFailure('folder-unreadable'))?.answer).toEqual({
      kind: 'made-not-syncing',
      reason: 'folder-not-supported',
    });
  });

  test('losing an empty brain before it is ready still allows the same name when Cloud says to retry', () => {
    const reply = { ...refusal('cloud-brain-required'), retryable: true };
    expect(readCreateFromFolderReply(reply)?.answer).toEqual({
      kind: 'refused',
      reason: 'try-again',
    });
  });

  test('every refusal the background process can send has a reason the dialog can word', () => {
    for (const code of FOLDER_SYNC_REFUSAL_CODES) {
      const answer = readCreateFromFolderReply(refusal(code))?.answer;
      if (answer?.kind !== 'refused') throw new Error(`${code} did not read as a refusal`);
      expect(CREATE_FROM_FOLDER_REFUSALS).toContain(answer.reason);
    }
  });

  test('a refusal code this app does not know asks the person to try again', () => {
    expect(
      readCreateFromFolderReply({ kind: 'refused', code: 'from-a-newer-host' })?.answer,
    ).toEqual({ kind: 'refused', reason: 'try-again' });
  });

  test('an answer in a shape this app cannot read is reported as unreadable', () => {
    expect(readCreateFromFolderReply(null)).toBeUndefined();
    expect(
      readCreateFromFolderReply({ kind: 'report', report: { result: 'synced' } }),
    ).toBeUndefined();
    expect(
      readCreateFromFolderReply({
        kind: 'report',
        report: { result: 'synced', brain: { ...BRAIN, url: 'not an address' } },
      }),
    ).toBeUndefined();
  });
});
