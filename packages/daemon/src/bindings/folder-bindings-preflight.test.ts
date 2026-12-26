import type {
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test, vi } from 'vitest';
import { UnsupportedBrainFilesystemError } from '../folder-publication.ts';
import {
  type Harness,
  makeHarness,
  PRINCIPAL_A,
  URL_A,
} from './folder-bindings-harness.test-helper.ts';
import type { FolderBranchDiscovery } from './folder-git-coverage.ts';

const NOTES = '/Users/me/Documents/Notes';

const PROPOSAL: CloudFolderBranchProposal = {
  confirmable: true,
  repositories: [
    {
      coverageRoot: '',
      relation: 'root',
      layout: 'main',
      worktreeRoot: NOTES,
      head: { kind: 'branch', ref: 'refs/heads/work', resolved: true },
      suggestedRef: 'refs/heads/work',
      chosenRef: null,
      selectableRefs: ['refs/heads/main', 'refs/heads/work'],
      omittedRefs: 0,
    },
  ],
  blockers: [],
};

const WORK: CloudFolderBranchSelection[] = [{ coverageRoot: '', branchRef: 'refs/heads/work' }];

const DISCOVERY: FolderBranchDiscovery = {
  proposal: PROPOSAL,
  unfinishedOperations: [],
  problems: () => [],
};

describe('checking a folder before any Cloud brain exists for it', () => {
  test('an empty folder passes, named by its real path', async () => {
    const h = makeHarness({ realpath: () => '/private/notes' });
    expect(await h.manager.preflightFolder(NOTES)).toEqual({
      ok: true,
      folder: '/private/notes',
      populated: false,
    });
  });

  test('a folder with files passes as populated', async () => {
    const h = makeHarness({ folderState: () => 'exists-nonempty' });
    expect(await h.manager.preflightFolder(NOTES)).toEqual({
      ok: true,
      folder: NOTES,
      populated: true,
    });
  });

  test('a relative path, a missing folder and a file are refused', async () => {
    const h = makeHarness();
    expect(await h.manager.preflightFolder('Documents/Notes')).toMatchObject({
      ok: false,
      reason: 'folder-unreadable',
    });
    const missing = makeHarness({ statKind: () => 'missing' });
    expect(await missing.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'folder-missing',
    });
    const file = makeHarness({ statKind: () => 'other' });
    expect(await file.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'not-a-folder',
    });
  });

  test('a folder whose path cannot be inspected is refused as unreadable, not as missing', async () => {
    const denied = makeHarness({
      statKind: () => 'missing',
      realpath: () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    expect(await denied.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'folder-unreadable',
      message: 'That folder could not be read (EACCES).',
    });
    const gone = makeHarness({
      statKind: () => 'missing',
      realpath: () => {
        throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      },
    });
    expect(await gone.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'folder-missing',
    });
  });

  test('a folder that is there but cannot be read is refused as unreadable', async () => {
    const h = makeHarness({ folderState: () => 'free' });
    expect(await h.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'folder-unreadable',
    });
  });

  test('a bind to a folder that cannot be read says so, though its drive check would fail too', async () => {
    const h = makeHarness({
      folderState: () => 'free',
      probeContentFolderPublication: async () => {
        throw new UnsupportedBrainFilesystemError(NOTES, NOTES, new Error('EPERM'));
      },
    });
    expect(await h.manager.bind(URL_A, 'Notes', NOTES)).toMatchObject({
      ok: false,
      reason: 'folder-unreadable',
      folder: NOTES,
    });
    expect(h.bindings).toEqual([]);
  });

  test('the home folder is refused as an unsafe location, the same way a bind refuses it', async () => {
    const h = makeHarness({ discoverBrainRoot: async () => 'home-directory' });
    const refusal = {
      ok: false,
      reason: 'unsafe-location',
      unsafeLocation: 'home-directory',
    };
    expect(await h.manager.preflightFolder(NOTES)).toMatchObject(refusal);
    expect(await h.manager.bind(URL_A, 'Notes', NOTES)).toMatchObject(refusal);
  });

  test('a folder inside another brain on this computer is refused', async () => {
    const h = makeHarness({ discoverBrainRoot: async () => 'inside-project' });
    expect(await h.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'inside-project',
    });
  });

  test('a folder another Cloud brain already syncs, or one inside it, is refused', async () => {
    const h = makeHarness();
    h.bindings.push({ projectUrl: URL_A, folder: NOTES, principalId: PRINCIPAL_A });
    for (const folder of [NOTES, `${NOTES}/inner`])
      expect(await h.manager.preflightFolder(folder)).toEqual({
        ok: false,
        reason: 'already-bound',
        message: 'Another cloud brain already keeps a local folder there.',
      });
  });

  test('a folder another OpenKnowledge app on this computer already syncs, or one inside or around it, is refused before and at bind, naming that app and where it syncs', async () => {
    const asked: string[] = [];
    const h = makeHarness({
      realpath: (folder) => folder.replace('/typed/', '/Users/me/'),
      otherInstallSyncing: (folder) => {
        asked.push(folder);
        if (folder === NOTES)
          return {
            channel: 'stable',
            productLabel: 'OpenKnowledge (Stable)',
            folder: NOTES,
            projectUrl: 'https://cloud.example.com/brains/terminal-notes',
            relation: 'same',
          };
        if (folder === `${NOTES}/inner`)
          return {
            channel: 'stable',
            productLabel: 'OpenKnowledge (Stable)',
            folder: NOTES,
            projectUrl: 'https://cloud.example.com/brains/terminal-notes',
            relation: 'inside',
          };
        if (folder === '/Users/me/Documents')
          return {
            channel: 'stable',
            productLabel: 'OpenKnowledge (Stable)',
            folder: NOTES,
            projectUrl: 'https://cloud.example.com/brains/terminal-notes',
            relation: 'around',
          };
        return undefined;
      },
    });
    const refused = (synced: string) => ({
      ok: false,
      reason: 'already-bound',
      message: `OpenKnowledge (Stable) on this computer already syncs ${synced}, and one folder is synced by one OpenKnowledge app at a time. Ask the user to stop syncing it in OpenKnowledge (Stable) first, or choose another folder.`,
    });
    expect(await h.manager.preflightFolder('/typed/Documents/Notes')).toEqual(
      refused('this folder'),
    );
    expect(await h.manager.preflightFolder(`${NOTES}/inner`)).toEqual(
      refused(`${NOTES}, which holds this folder`),
    );
    expect(await h.manager.preflightFolder('/Users/me/Documents')).toEqual(
      refused(`${NOTES}, which is inside this folder`),
    );
    expect(asked[0]).toBe(NOTES);
    expect(
      await h.manager.bind(URL_A, 'Notes', NOTES, { confirmSeedFolder: async () => true }),
    ).toMatchObject(refused('this folder'));
    expect(h.hosts).toHaveLength(0);
    expect(h.warnings).toContainEqual({
      context: { product: 'OpenKnowledge (Stable)', relation: 'around' },
      message: 'refused a folder another OpenKnowledge app on this computer syncs',
    });
    expect(await h.manager.preflightFolder('/Users/me/Elsewhere')).toMatchObject({ ok: true });
  });

  test.each([
    [
      'a drive that refuses links',
      new UnsupportedBrainFilesystemError(NOTES, NOTES, new Error('EPERM')),
      'unsupported-project-filesystem',
    ],
    ['a full disk', new Error('ENOSPC: no space left on device'), 'error'],
  ] as const)(
    'a readable folder on %s is refused, and not as unreadable',
    async (_drive, error, reason) => {
      const h = makeHarness({
        probeContentFolderPublication: async () => {
          throw error;
        },
      });
      expect(await h.manager.preflightFolder(NOTES)).toMatchObject({ ok: false, reason });
    },
  );
});

describe('a folder the system has not let this app into yet', () => {
  const FIRST_LOOKS = [
    ['checking it', (h: Harness) => h.manager.preflightFolder(NOTES)],
    ['syncing a brain with it', (h: Harness) => h.manager.bind(URL_A, 'Notes', NOTES)],
    ['syncing a brain with the one picked', (h: Harness) => h.manager.bind(URL_A, 'Notes')],
    ['moving a brain to it', (h: Harness) => h.manager.change(URL_A, 'Notes')],
    [
      'syncing a converted brain with it',
      (h: Harness) => h.manager.bindPrepared(URL_A, 'Notes', NOTES, { attemptId: 'attempt-1' }),
    ],
  ] as const;

  function unansweredFolder() {
    const asked: string[] = [];
    const looked: string[] = [];
    const answer = Promise.withResolvers<boolean>();
    const looking = Promise.withResolvers<void>();
    const h = makeHarness({
      promptFolder: async () => NOTES,
      folderAnswered: (folder) => {
        asked.push(folder);
        looking.resolve();
        return answer.promise;
      },
      statKind: (folder) => {
        looked.push(folder);
        return 'directory';
      },
      folderState: (folder) => {
        looked.push(folder);
        return 'exists-empty';
      },
      custodyState: async () => 'present',
      readImportStamp: async () => ({
        version: 1,
        attemptId: 'attempt-1',
        workspaceId: 'ws-1',
        folder: NOTES,
        seededAt: '2026-01-01T00:00:00.000Z',
        documents: 1,
        assets: 0,
      }),
    });
    return { h, asked, looked, answer: answer.resolve, looking: looking.promise };
  }

  test.each(FIRST_LOOKS)('%s waits for the answer before it looks inside', async (_, ask) => {
    const { h, asked, looked, answer, looking } = unansweredFolder();
    const waiting = ask(h);
    await looking;
    expect(asked).toEqual([NOTES]);
    expect(looked).toEqual([]);
    expect(h.bindings).toEqual([]);

    answer(true);

    expect(await waiting).toMatchObject({ ok: true, folder: NOTES });
    expect(looked).toContain(NOTES);
  });

  test.each(FIRST_LOOKS)('%s is refused when no answer can be had', async (_, ask) => {
    const { h, looked, answer } = unansweredFolder();
    answer(false);

    expect(await ask(h)).toMatchObject({ ok: false, message: 'That folder could not be read.' });
    expect(looked).toEqual([]);
    expect(h.bindings).toEqual([]);
  });
});

describe('answering a bind for the caller instead of asking the app', () => {
  test("the caller's upload answer is used and the app is not asked", async () => {
    const confirmSeedFolder = vi.fn(async () => false);
    const h = makeHarness({
      folderState: () => 'exists-nonempty',
      hasCloudDocuments: async () => false,
      confirmSeedFolder,
    });
    expect(
      await h.manager.bind(URL_A, 'Notes', NOTES, { confirmSeedFolder: async () => true }),
    ).toEqual({ ok: true, folder: NOTES });
    expect(confirmSeedFolder).not.toHaveBeenCalled();
    expect(h.bindings.map((binding) => binding.folder)).toEqual([NOTES]);
  });

  test('a refused upload answer binds nothing', async () => {
    const h = makeHarness({
      folderState: () => 'exists-nonempty',
      hasCloudDocuments: async () => false,
    });
    const asked = vi.fn(async () => false);
    expect(await h.manager.bind(URL_A, 'Notes', NOTES, { confirmSeedFolder: asked })).toEqual({
      ok: false,
      reason: 'cancelled',
      message: 'Folder upload was cancelled.',
    });
    expect(asked).toHaveBeenCalledWith({ projectUrl: URL_A, folder: NOTES, projectName: 'Notes' });
    expect(h.bindings).toEqual([]);
  });

  test("the caller's branch answer is used for a folder holding a Git repository", async () => {
    const chooseBranches = vi.fn(async () => null);
    const h = makeHarness({ discoverBranches: async () => DISCOVERY, chooseBranches });
    const answered = vi.fn(async () => WORK);
    expect(await h.manager.bind(URL_A, 'Notes', NOTES, { chooseBranches: answered })).toEqual({
      ok: true,
      folder: NOTES,
    });
    expect(answered).toHaveBeenCalledWith(expect.objectContaining({ proposal: PROPOSAL }));
    expect(chooseBranches).not.toHaveBeenCalled();
  });
});
