import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  CLOUD_FOLDER_ASSET_HOLD_REASONS,
  CLOUD_FOLDER_NOT_SYNCED_REASONS,
  type CloudFolderSafety,
  type CloudFolderSafetyHold,
  type CloudFolderSafetyHoldCause,
  carriedHoldDetail,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { ControlError } from '@inkeep/openknowledge-core/server';
import { Command, CommanderError } from 'commander';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  FOLDER_SYNC_NOT_RUNNING,
  FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT,
} from '../background-host/sync/folder-sync-running.ts';
import { ossInstall } from '../brain/oss-install.test-helper.ts';
import {
  cloudFolderSyncCommands,
  type FolderSyncBinding,
  type FolderSyncControl,
  type FolderSyncStuckFile,
  type FolderSyncUnavailable,
} from './folder-sync.ts';
import { switchConfirmText } from './folder-sync-text.ts';
import { readFolderListing } from './host-control.ts';

const URL_A = 'https://cloud.example/projects/aaaa';
const URL_B = 'https://cloud.example/projects/bbbb';
const URL_C = 'https://cloud.example/projects/cccc';
const FOLDER_A = '/Users/me/Notes';
const FOLDER_B = '/Users/me/Specs';

function hold(kind: string, detail: CloudFolderSafetyHold['detail'] = {}): CloudFolderSafetyHold {
  return { kind, since: 1000, detail };
}

function safety(
  holds: readonly CloudFolderSafetyHold[],
  overrides: Partial<CloudFolderSafety> = {},
): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation: 7,
    phase: holds.length > 0 ? 'paused' : 'ready',
    holds,
    rescanRequired: false,
    ...overrides,
  };
}

const COVERAGE = {
  coverageRevision: 'rev-1',
  policyRevision: 0,
  policyState: 'none',
  confirmable: true,
  eligibility: 'held',
  repositories: [
    {
      coverageRoot: '',
      relation: 'root',
      layout: 'main',
      worktreeRoot: FOLDER_A,
      head: { kind: 'branch', ref: 'refs/heads/main', resolved: true },
      suggestedRef: 'refs/heads/main',
      chosenRef: 'refs/heads/trunk',
      selectableRefs: ['refs/heads/main'],
      omittedRefs: 0,
    },
    {
      coverageRoot: 'sub/repo',
      relation: 'child',
      layout: 'main',
      worktreeRoot: `${FOLDER_A}/sub/repo`,
      head: { kind: 'branch', ref: 'refs/heads/dev', resolved: true },
      suggestedRef: 'refs/heads/dev',
      chosenRef: null,
      selectableRefs: ['refs/heads/dev'],
      omittedRefs: 0,
    },
  ],
  blockers: [],
  associations: [
    {
      coverageRoot: '',
      state: 'branch-mismatch',
      expectedRef: 'refs/heads/trunk',
      actualRef: 'refs/heads/main',
      cause: null,
      path: null,
    },
  ],
};

const REVIEW_REVISION = 'd'.repeat(64);

const REVIEW_COUNTS = {
  affected: 3,
  deleted: 2,
  byClass: { additions: 1, edits: 0, renames: 0, deletions: 2 },
  byLane: {
    document: { additions: 1, edits: 0, renames: 0, deletions: 2 },
    asset: { additions: 0, edits: 0, renames: 0, deletions: 0 },
  },
  relatedEdits: 0,
  outsideBinding: 0,
  operations: 3,
  stagedChoices: 0,
  localEffects: { restores: 0, replacements: 0, renames: 0, deletions: 0 },
};

const REVIEW_SUMMARY = {
  reviewId: 'review-1',
  revision: REVIEW_REVISION,
  sequence: 1,
  createdAtMs: 10,
  detectorVersion: 1,
  counts: REVIEW_COUNTS,
  zeroChange: false,
  dependenciesPending: false,
  keptPausedAtMs: null,
  stale: false,
};

interface Call {
  readonly method: string;
  readonly args: readonly unknown[];
}

type Answers = Record<string, (args: readonly unknown[]) => unknown>;

function fakeHost(
  options: {
    readonly folders?: readonly FolderSyncBinding[] | FolderSyncUnavailable;
    readonly answers?: Answers;
    readonly unavailableCalls?: FolderSyncUnavailable;
    readonly running?: boolean;
  } = {},
) {
  const calls: Call[] = [];
  let folders = options.folders ?? [{ projectUrl: URL_A, folder: FOLDER_A }];
  const answers: Answers = {
    safetyStatus: () => ({ ok: true, status: safety([hold('root-missing', { cause: 'absent' })]) }),
    retiredFolders: () => [],
    ...options.answers,
  };
  const control: FolderSyncControl = {
    running: async () => options.running ?? true,
    folders: async () => folders,
    call: async (method, args) => {
      calls.push({ method, args });
      if (options.unavailableCalls !== undefined) return options.unavailableCalls;
      if (method === 'unbind' && !('unavailable' in folders))
        folders = folders.filter((binding) => binding.projectUrl !== args[0]);
      const answer = answers[method];
      return { value: answer === undefined ? null : answer(args) };
    },
  };
  return { control, calls };
}

async function run(
  argv: readonly string[],
  host: ReturnType<typeof fakeHost>,
  bindingAt: (cwd: string) => string | null = () => null,
  withRoot = false,
  confirm: (prompt: string) => Promise<boolean | undefined> = async () => false,
  appOwnsSync = false,
) {
  let out = '';
  let err = '';
  const command = cloudFolderSyncCommands({
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
    cwd: '/Users/me/elsewhere',
    lookupName: async () => ({ kind: 'missing' }),
    bindingAt,
    control: async () => host.control,
    appOwnsSync: async () => appOwnsSync,
    confirm,
  }).folderSync;
  const program = withRoot
    ? new Command('openknowledge')
        .enablePositionalOptions()
        .option('--cwd <directory>')
        .option('--brain <selector>')
        .addCommand(command)
    : command;
  const all = (root: typeof command): (typeof command)[] => [
    root,
    ...root.commands.flatMap((child) => all(child)),
  ];
  for (const sub of all(program)) {
    sub.exitOverride();
    sub.configureOutput({
      writeOut: (text) => {
        out += text;
      },
      writeErr: (text) => {
        err += text;
      },
    });
  }
  let code = 0;
  let errorCode: string | null = null;
  try {
    await program.parseAsync([...argv], { from: 'user' });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    code = error.exitCode;
    errorCode = error.code;
  }
  return { code, errorCode, out, err };
}

function json(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

function methods(calls: readonly Call[]): string[] {
  return calls.map((call) => call.method);
}

describe('Git check remedies', () => {
  test('a persistent association is not hidden by a transient first cause', async () => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([
            hold('git-unverified', {
              cause: 'operation-in-progress',
              associations: JSON.stringify([
                { state: 'unverified', cause: 'operation-in-progress' },
                { state: 'unverified', cause: 'git-unavailable' },
              ]),
            }),
          ]),
        }),
      },
    });
    const output = (await run(['status'], host)).out;
    expect(output).toContain('Install Git');
    expect(output.split('\n')[2]).not.toContain('resumes on its own');
    const transient = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([hold('git-unverified', { cause: 'operation-in-progress' })]),
        }),
      },
    });
    expect((await run(['status'], transient)).out).toContain('resumes on its own');
  });

  test.each([
    ['git-unavailable', 'Install Git'],
    ['limit-exceeded', '25,000 folders and 256 repositories'],
    ['unsafe-ownership', 'mark it safe in Git'],
    ['watch-limit', '512 watched directories and 512 polled paths'],
    ['metadata-malformed', 'repair the repository'],
    ['network-path', "Remove the network path from the repository's Git settings"],
    ['unknown', 'Check Git and folder permissions'],
  ])('%s reports an actionable cause in text and JSON', async (cause, remedy) => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({ ok: true, status: safety([hold('git-unverified', { cause })]) }),
      },
    });
    expect((await run(['status'], host)).out).toContain(remedy);
    const output = (await run(['status', '--format', 'json'], host)).out;
    expect(output).toContain(remedy);
    expect(output).not.toContain('resumes on its own');
    const transient = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([hold('git-unverified', { cause: 'operation-in-progress' })]),
        }),
      },
    });
    expect((await run(['status'], transient)).out).toContain('resumes on its own');
  });
});

describe('folder-sync status', () => {
  test('json lists every hold ordered by importance with its explanation and resolving command, and the waiting review', async () => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([
            hold('bulk-review-required'),
            hold('branch-mismatch', { coverageRoot: '' }),
            hold('root-missing', { cause: 'absent' }),
          ]),
        }),
        retiredFolders: () => [],
        reviewPage: () => ({
          ok: true,
          status: safety([hold('bulk-review-required')]),
          review: REVIEW_SUMMARY,
        }),
      },
    });
    const result = await run(['status', '--format', 'json'], host);
    expect(result.code).toBe(0);
    const parsed = json(result.out);
    expect(parsed).toMatchObject({
      brainUrl: URL_A,
      folder: FOLDER_A,
      sync: 'on',
      review: { reviewId: 'review-1', revision: REVIEW_REVISION, counts: REVIEW_COUNTS },
      retired: [],
      safety: {
        bindingId: 'binding-1',
        generation: 7,
        phase: 'paused',
        rescanRequired: false,
      },
    });
    const holds = (parsed.safety as { holds: Record<string, unknown>[] }).holds;
    expect(holds.map((entry) => [entry.kind, entry.action])).toEqual([
      ['root-missing', 'reconnect'],
      ['branch-mismatch', 'branch'],
      ['bulk-review-required', 'review'],
    ]);
    for (const entry of holds) {
      expect(entry.since).toBe(1000);
      expect(typeof entry.explanation).toBe('string');
      expect(entry.explanation).not.toBe('');
    }
    expect(holds[0]?.detail).toEqual({ cause: 'absent' });
    expect(host.calls).toEqual([
      { method: 'retiredFolders', args: [URL_A] },
      { method: 'safetyStatus', args: [URL_A] },
      {
        method: 'reviewPage',
        args: [URL_A, { bindingId: 'binding-1', generation: 7, cursor: null }],
      },
    ]);
  });

  test('text names each reason and the command that resolves it with the current generation', async () => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([hold('branch-selection-required'), hold('root-missing')]),
        }),
      },
    });
    const result = await run(['status'], host);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`Folder: ${FOLDER_A}`);
    expect(result.out).toContain('Paused for 2 reasons; each needs its own fix:');
    expect(result.out).toContain(
      `Run: openknowledge folder-sync reconnect --brain ${URL_A} --generation 7`,
    );
    expect(result.out).toContain(
      `Run: openknowledge folder-sync branch --brain ${URL_A} --generation 7`,
    );
  });

  test.each([
    ['bulk-change', true],
    ['staged-choices', false],
    ['link-held', false],
    [undefined, false],
  ])(
    'a review hold caused by %s says whether files were deleted or edited at once',
    async (cause, bulk) => {
      const detail: CloudFolderSafetyHold['detail'] = cause === undefined ? {} : { cause };
      const host = fakeHost({
        answers: {
          safetyStatus: () => ({
            ok: true,
            status: safety([hold('bulk-review-required', detail)]),
          }),
        },
      });
      const text = (await run(['status'], host)).out;
      expect(text).toContain('Nothing syncs until they are reviewed.');
      expect(text.includes('deleted or edited at once')).toBe(bulk);
      const parsed = json((await run(['status', '--format', 'json'], host)).out);
      const [entry] = (parsed.safety as { holds: { kind: string; explanation: string }[] }).holds;
      expect(entry?.kind).toBe('bulk-review-required');
      expect(entry?.explanation.includes('deleted or edited at once')).toBe(bulk);
    },
  );

  test('text counts the edits of a waiting review the way the app does, leaving out link updates in other documents', async () => {
    const counts = {
      ...REVIEW_COUNTS,
      affected: 6,
      byClass: { ...REVIEW_COUNTS.byClass, edits: 3 },
      byLane: {
        ...REVIEW_COUNTS.byLane,
        document: { ...REVIEW_COUNTS.byLane.document, edits: 3 },
      },
      relatedEdits: 2,
    };
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({ ok: true, status: safety([hold('bulk-review-required')]) }),
        reviewPage: () => ({
          ok: true,
          status: safety([hold('bulk-review-required')]),
          review: { ...REVIEW_SUMMARY, counts },
        }),
      },
    });
    const text = (await run(['status'], host)).out;
    expect(text).toContain(
      'Review review-1 waits with 1 addition, 1 edit, 0 renames and 2 deletions.',
    );
  });

  test('status still names the waiting review when its first page cannot be made', async () => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({ ok: true, status: safety([hold('bulk-review-required')]) }),
        reviewPage: () => ({
          ok: false,
          reason: 'failed',
          message: 'review page exceeds limit',
          status: safety([hold('bulk-review-required')]),
          review: REVIEW_SUMMARY,
          staleReasons: [],
          missingVariants: [],
        }),
      },
    });
    const result = await run(['status', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(json(result.out)).toMatchObject({
      review: { reviewId: 'review-1', revision: REVIEW_REVISION, counts: REVIEW_COUNTS },
    });
    expect((await run(['status'], host)).out).toContain('Review review-1 waits with');
  });

  test('a settling folder says it waits for local changes to finish, a ready one does not', async () => {
    const settling = fakeHost({
      answers: { safetyStatus: () => ({ ok: true, status: safety([], { phase: 'settling' }) }) },
    });
    expect((await run(['status'], settling)).out).toContain('Waiting for local changes to finish');
    const ready = fakeHost({
      answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
    });
    const readyResult = await run(['status'], ready);
    expect(readyResult.code).toBe(0);
    expect(readyResult.out).toContain('Safety phase: ready');
    expect(readyResult.out).not.toContain('Waiting for local changes to finish');
  });

  test('a brain whose folder sync is off shows its retired records and pending results without asking for status', async () => {
    const host = fakeHost({
      answers: {
        retiredFolders: () => [
          {
            projectUrl: URL_C,
            folder: '/Users/me/Old',
            cause: 'turned-off',
            retiredAt: 5000,
            sync: 'off',
            recovery: 'not-implemented',
          },
          {
            projectUrl: URL_C,
            folder: '/Users/me/Older',
            cause: 'changed-folder',
            retiredAt: 4000,
            sync: 'off',
            recovery: 'settled',
          },
        ],
      },
    });
    const result = await run(['status', '--brain', URL_C, '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(json(result.out)).toEqual({
      brainUrl: URL_C,
      folder: null,
      sync: 'off',
      syncState: null,
      safety: null,
      review: null,
      retired: [
        {
          folder: '/Users/me/Old',
          cause: 'turned-off',
          retiredAt: 5000,
          sync: 'off',
          recovery: 'not-implemented',
          resultsPending: true,
        },
        {
          folder: '/Users/me/Older',
          cause: 'changed-folder',
          retiredAt: 4000,
          sync: 'off',
          recovery: 'settled',
          resultsPending: false,
        },
      ],
      next: expect.stringContaining('brains bind_folder --brain cccc --op.folder <folder>'),
    });
    expect(methods(host.calls)).toEqual(['retiredFolders']);
    const text = await run(['status', '--brain', URL_C], host);
    expect(text.out).toContain('previous operation results pending');
  });

  test('a URL that carries no brain ID leaves the brain to fill in, since bind_folder takes no URL', async () => {
    const result = await run(
      ['status', '--brain', 'https://app.openknowledge.com/acme/handbook', '--format', 'json'],
      fakeHost(),
    );
    expect(result.code).toBe(0);
    expect(json(result.out).next).toContain(
      'brains bind_folder --brain <ID or scope/name> --op.folder <folder>',
    );
  });
});

describe('folder-sync brain resolution', () => {
  const two = [
    { projectUrl: URL_A, folder: FOLDER_A },
    { projectUrl: URL_B, folder: FOLDER_B },
  ];

  test('the synced folder the command runs in picks the brain', async () => {
    const host = fakeHost({ folders: two });
    const result = await run(['status', '--format', 'json'], host, () => URL_B);
    expect(result.code).toBe(0);
    expect(json(result.out)).toMatchObject({ brainUrl: URL_B, folder: FOLDER_B });
    expect(host.calls).toContainEqual({ method: 'safetyStatus', args: [URL_B] });
  });

  test('a dormant working folder cannot select a sync target on either server', async () => {
    ossInstall('https://cloud.example');
    const other = 'https://other.example/brains/aaaa';
    for (const folders of [two, two.slice(0, 1)]) {
      const host = fakeHost({ folders });
      const result = await run(['status', '--json'], host, () => other);
      expect(result.code).toBe(64);
      expect(json(result.out)).toMatchObject({ error: { code: 'brain-required' } });
      expect(result.out).not.toContain('other.example');
      expect(host.calls).toEqual([]);
    }
  });

  test('the only synced folder is used, a brain id selects among several', async () => {
    const single = fakeHost();
    expect(json((await run(['status', '--format', 'json'], single)).out)).toMatchObject({
      brainUrl: URL_A,
    });
    const byId = fakeHost({ folders: two });
    expect(
      json((await run(['status', '--brain', 'bbbb', '--format', 'json'], byId)).out),
    ).toMatchObject({ brainUrl: URL_B, folder: FOLDER_B });
  });

  test('a brain named by either address form finds its synced folder, and the host is asked under the address it listed', async () => {
    const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const earlier = `https://cloud.example/projects/${id}`;
    const brain = `https://cloud.example/brains/${id}`;
    const current = fakeHost({ folders: [{ projectUrl: brain, folder: FOLDER_A }, two[1]] });
    expect(
      json((await run(['status', '--brain', earlier, '--format', 'json'], current)).out),
    ).toMatchObject({ brainUrl: brain, folder: FOLDER_A });
    expect(current.calls).toContainEqual({ method: 'safetyStatus', args: [brain] });
    const otherBuild = fakeHost({ folders: [{ projectUrl: earlier, folder: FOLDER_A }, two[1]] });
    expect(
      json((await run(['status', '--format', 'json'], otherBuild, () => brain)).out),
    ).toMatchObject({ brainUrl: earlier, folder: FOLDER_A });
    expect(otherBuild.calls).toContainEqual({ method: 'safetyStatus', args: [earlier] });
  });

  test('several folders and no choice, or an unknown id, are usage errors that ask nothing of the host', async () => {
    const several = fakeHost({ folders: two });
    const ambiguous = await run(['status', '--format', 'json'], several);
    expect(ambiguous.code).toBe(64);
    expect(json(ambiguous.out)).toMatchObject({ error: { code: 'brain-required' } });
    expect(several.calls).toEqual([]);
    const unknown = fakeHost({ folders: two });
    const missing = await run(['status', '--brain', 'zzzz', '--format', 'json'], unknown);
    expect(missing.code).toBe(64);
    expect(json(missing.out)).toMatchObject({ error: { code: 'brain-not-found' } });
    expect(unknown.calls).toEqual([]);
  });
});

describe('folder-sync reconnect and replace-root', () => {
  const reconnected = () => ({ ok: true, status: safety([hold('bulk-review-required')]) });

  test('reconnect sends the binding id and generation read from status', async () => {
    const host = fakeHost({ answers: { reconnectRoot: reconnected } });
    const result = await run(['reconnect', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(host.calls).toContainEqual({
      method: 'reconnectRoot',
      args: [URL_A, { bindingId: 'binding-1', generation: 7 }],
    });
    expect(json(result.out)).toMatchObject({
      brainUrl: URL_A,
      safety: { holds: [{ kind: 'bulk-review-required' }] },
    });
  });

  test('a stale --generation prints the current state and never sends the command; the current one does', async () => {
    const stale = fakeHost({ answers: { reconnectRoot: reconnected } });
    const refused = await run(['reconnect', '--generation', '6', '--format', 'json'], stale);
    expect(refused.code).toBe(75);
    expect(json(refused.out)).toMatchObject({
      error: { code: 'stale' },
      status: { generation: 7, holds: [{ kind: 'root-missing' }] },
      action: 'status',
    });
    expect(methods(stale.calls)).not.toContain('reconnectRoot');
    const current = fakeHost({ answers: { reconnectRoot: reconnected } });
    const accepted = await run(['reconnect', '--generation', '7', '--format', 'json'], current);
    expect(accepted.code).toBe(0);
    expect(methods(current.calls)).toContain('reconnectRoot');
  });

  test('a different folder at the path is refused with the replacement command as the next step', async () => {
    const host = fakeHost({
      answers: {
        reconnectRoot: () => ({
          ok: false,
          reason: 'identity-changed',
          message: 'the folder at this path is a different folder',
          status: safety([hold('root-replaced', { cause: 'identity-changed' })]),
        }),
      },
    });
    const result = await run(['reconnect', '--format', 'json'], host);
    expect(result.code).toBe(65);
    const parsed = json(result.out);
    expect(parsed).toMatchObject({
      error: { code: 'identity-changed' },
      status: { holds: [{ kind: 'root-replaced' }] },
    });
    expect(String(parsed.action)).toContain('replace-root --confirm');
    const text = await run(['reconnect'], host);
    expect(text.code).toBe(65);
    expect(text.err).toContain('replace-root --confirm');
  });

  test('replace-root needs --confirm before anything reaches the host, then confirms the replacement', async () => {
    const unconfirmed = fakeHost();
    const refused = await run(['replace-root', '--format', 'json'], unconfirmed);
    expect(refused.code).toBe(64);
    expect(json(refused.out)).toMatchObject({ error: { code: 'confirm-required' } });
    expect(String((json(refused.out).error as { message: string }).message)).toContain(
      'approves no deletions',
    );
    expect(unconfirmed.calls).toEqual([]);
    const confirmed = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([hold('root-replaced', { cause: 'identity-changed' })]),
        }),
        confirmRootReplacement: reconnected,
      },
    });
    const result = await run(['replace-root', '--confirm', '--format', 'json'], confirmed);
    expect(result.code).toBe(0);
    expect(confirmed.calls).toContainEqual({
      method: 'confirmRootReplacement',
      args: [URL_A, { bindingId: 'binding-1', generation: 7 }],
    });
  });
});

describe('folder-sync branches', () => {
  const coverageHost = (answers: Answers = {}) =>
    fakeHost({
      answers: {
        gitCoverage: () => ({
          ok: true,
          status: safety([hold('branch-selection-required')], { generation: 9 }),
          coverage: COVERAGE,
        }),
        confirmGitCoverage: () => ({
          ok: true,
          status: safety([], { generation: 10 }),
          policyRevision: 1,
        }),
        ...answers,
      },
    });

  test('shows the repositories, coverage revision and generation, and the command that switches', async () => {
    const host = coverageHost();
    const result = await run(['branches', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(json(result.out)).toMatchObject({
      brainUrl: URL_A,
      safety: { generation: 9 },
      coverage: { coverageRevision: 'rev-1', repositories: [{ coverageRoot: '' }, {}] },
    });
    expect(methods(host.calls)).not.toContain('confirmGitCoverage');
    const text = await run(['branches'], host);
    expect(text.out).toContain('Coverage revision: rev-1 (generation 9)');
    expect(text.out).toContain(
      `Switch the brain to the checked-out branches with: openknowledge folder-sync branch --brain ${URL_A} --generation 9`,
    );
  });

  test('only lists: switching is the branch command, so --confirm is not an option', async () => {
    const host = coverageHost();
    const result = await run(['branches', '--confirm', '.=main', '--format', 'json'], host);
    expect(result.errorCode).toBe('commander.unknownOption');
    expect(host.calls).toEqual([]);
  });
});

describe('folder-sync branch', () => {
  const pausedHost = (coverage: unknown = COVERAGE, answers: Answers = {}) =>
    fakeHost({
      answers: {
        gitCoverage: () => ({
          ok: true,
          status: safety([hold('branch-mismatch')], { generation: 9 }),
          coverage,
        }),
        confirmGitCoverage: () => ({
          ok: true,
          status: safety([], { generation: 10 }),
          policyRevision: 2,
        }),
        ...answers,
      },
    });
  const syncBranch = (argv: readonly string[], host: ReturnType<typeof fakeHost>) =>
    run(['branch', ...argv], host);

  test('a rejected selection is refused with its problems', async () => {
    const host = pausedHost(COVERAGE, {
      confirmGitCoverage: () => ({
        ok: false,
        reason: 'selection-rejected',
        message: 'the branch selection cannot be confirmed',
        status: safety([hold('branch-mismatch')], { generation: 9 }),
        problems: [{ kind: 'missing-selection', coverageRoot: 'sub/repo', branchRef: null }],
        coverageRevision: null,
      }),
    });
    const result = await syncBranch(['--yes', '--format', 'json'], host);
    expect(result.code).toBe(65);
    expect(json(result.out)).toMatchObject({
      error: { code: 'selection-rejected' },
      problems: [{ kind: 'missing-selection', coverageRoot: 'sub/repo' }],
    });
  });

  test('takes --brain and --json from the folder-sync group like every other subcommand', async () => {
    const host = pausedHost();
    const result = await run(
      ['--brain', URL_A, 'folder-sync', 'branch', '--yes', '--json'],
      host,
      () => null,
      true,
    );
    expect(result.code).toBe(0);
    expect(json(result.out)).toMatchObject({ brainUrl: URL_A, switched: true });
  });

  test("switches the brain to each repository's checked-out branch, never to one that is not checked out", async () => {
    const host = pausedHost();
    const result = await syncBranch(['--yes', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(host.calls).toContainEqual({
      method: 'confirmGitCoverage',
      args: [
        URL_A,
        {
          bindingId: 'binding-1',
          generation: 9,
          coverageRevision: 'rev-1',
          selections: [
            { coverageRoot: '', branchRef: 'refs/heads/main' },
            { coverageRoot: 'sub/repo', branchRef: 'refs/heads/dev' },
          ],
        },
      ],
    });
    expect(json(result.out)).toMatchObject({ switched: true, policyRevision: 2 });
  });

  test('Ctrl+C at the question switches nothing and exits as cancelled', async () => {
    const host = pausedHost();
    const result = await run(['branch'], host, undefined, false, async () => undefined);
    expect(result).toMatchObject({ code: 130, out: expect.stringContaining('Cancelled.') });
    expect(host.calls.map(({ method }) => method)).not.toContain('confirmGitCoverage');
  });

  test('says what the switch does before it asks, in the words the local command uses', async () => {
    const host = pausedHost();
    const result = await syncBranch([], host);
    expect(result.out).toContain('Cancelled.');
    expect(result.out).toContain(
      switchConfirmText(
        {
          kind: 'paused',
          action: 'switch',
          repositories: [
            { path: '', lockedBranch: 'trunk', checkedOutBranch: 'main' },
            { path: 'sub/repo', lockedBranch: null, checkedOutBranch: 'dev' },
          ],
          pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'trunk', checkedOutBranch: 'main' }],
        },
        'switch',
      ),
    );
  });

  test('a json run without --yes is a usage error and switches nothing', async () => {
    const host = pausedHost();
    const result = await syncBranch(['--format', 'json'], host);
    expect(result.code).toBe(64);
    expect(json(result.out)).toMatchObject({ error: { code: 'confirmation-required' } });
    expect(methods(host.calls)).not.toContain('confirmGitCoverage');
  });

  test('a branch argument that is not the one checked out is refused', async () => {
    const host = pausedHost();
    const result = await syncBranch(['dev', '--yes', '--format', 'json'], host);
    expect(result.code).toBe(65);
    expect(json(result.out)).toMatchObject({ error: { code: 'not-checked-out' } });
    expect(methods(host.calls)).not.toContain('confirmGitCoverage');
  });

  test('a folder that is not paused is left alone', async () => {
    const host = pausedHost(
      { ...COVERAGE, eligibility: 'eligible', associations: [] },
      {
        gitCoverage: () => ({
          ok: true,
          status: safety([]),
          coverage: { ...COVERAGE, eligibility: 'eligible', associations: [] },
        }),
      },
    );
    const result = await syncBranch(['--yes'], host);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Folder sync is not paused; this brain syncs from trunk.');
    expect(methods(host.calls)).not.toContain('confirmGitCoverage');
  });

  test('a hold that is not about a branch is reported as paused, never as not paused', async () => {
    const coverage = { ...COVERAGE, eligibility: 'eligible', associations: [] };
    const host = pausedHost(coverage, {
      gitCoverage: () => ({
        ok: true,
        status: safety([
          hold('state-repair-needed', {
            source: 'git-coverage',
            cause: 'git-policy-not-persisted',
          }),
        ]),
        coverage,
      }),
    });
    const result = await syncBranch(['--yes', '--format', 'json'], host);
    expect(result.code).toBe(65);
    const answer = json(result.out);
    expect(answer).toMatchObject({ error: { code: 'cannot-switch' } });
    expect(String((answer.error as { message: string }).message)).toContain(
      "This folder's saved sync state couldn't be read or saved",
    );
    expect(result.out).not.toContain('not paused');
    expect(methods(host.calls)).not.toContain('confirmGitCoverage');
  });

  test('an unreadable branch lock is repaired by switching to the checked-out branch', async () => {
    const coverage = {
      ...COVERAGE,
      policyState: 'unreadable',
      eligibility: 'unknown',
      associations: [],
    };
    const host = pausedHost(coverage, {
      gitCoverage: () => ({
        ok: true,
        status: safety(
          [hold('state-repair-needed', { source: 'git-coverage', cause: 'git-policy-unreadable' })],
          { generation: 9 },
        ),
        coverage,
      }),
    });
    const result = await syncBranch(['--yes', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(methods(host.calls)).toContain('confirmGitCoverage');
    expect(json(result.out)).toMatchObject({ switched: true });
  });

  test('a branch change in one repository and a removed repository in another can be switched, as the switch itself allows', async () => {
    const host = pausedHost({
      ...COVERAGE,
      associations: [
        ...COVERAGE.associations,
        {
          coverageRoot: 'gone',
          state: 'repository-unavailable',
          expectedRef: 'refs/heads/main',
          actualRef: null,
          cause: null,
          path: null,
        },
      ],
    });
    const result = await syncBranch(['--yes', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(methods(host.calls)).toContain('confirmGitCoverage');
  });

  test('a detached HEAD is refused with checking out a branch as the way out, not a switch', async () => {
    const associations = [
      {
        coverageRoot: '',
        state: 'detached',
        expectedRef: 'refs/heads/trunk',
        actualRef: null,
        cause: null,
        path: null,
      },
    ];
    const coverage = { ...COVERAGE, associations };
    const host = pausedHost(coverage, {
      gitCoverage: () => ({
        ok: true,
        status: safety([
          hold('branch-mismatch', {
            source: 'git-coverage',
            reason: 'detached',
            associations: JSON.stringify(associations),
          }),
        ]),
        coverage,
      }),
    });
    const result = await syncBranch(['--yes', '--format', 'json'], host);
    expect(result.code).toBe(65);
    const message = String((json(result.out).error as { message: string }).message);
    expect(message).toContain('Check out a branch');
    expect(message).not.toContain('switch the brain to the checked-out branch');
  });

  test('a detached HEAD or a Git operation in progress cannot be switched', async () => {
    const host = pausedHost({
      ...COVERAGE,
      associations: [
        {
          coverageRoot: '',
          state: 'unverified',
          expectedRef: null,
          actualRef: null,
          cause: 'operation-in-progress',
          path: '/Users/me/Notes/.git/MERGE_HEAD',
        },
      ],
    });
    const result = await syncBranch(['--yes', '--format', 'json'], host);
    expect(result.code).toBe(65);
    expect(json(result.out)).toMatchObject({ error: { code: 'cannot-switch' } });
    expect(methods(host.calls)).not.toContain('confirmGitCoverage');
  });
});

describe('folder-sync off and on', () => {
  test('off turns the binding off and shows the retired record', async () => {
    let unbound = false;
    const host = fakeHost({
      answers: {
        unbind: () => {
          unbound = true;
          return null;
        },
        retiredFolders: () =>
          unbound
            ? [
                {
                  projectUrl: URL_A,
                  folder: FOLDER_A,
                  cause: 'turned-off',
                  retiredAt: 9000,
                  sync: 'off',
                  recovery: 'not-attempted',
                },
              ]
            : [],
      },
    });
    const result = await run(['off', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(host.calls).toContainEqual({ method: 'unbind', args: [URL_A] });
    expect(json(result.out)).toMatchObject({
      brainUrl: URL_A,
      sync: 'off',
      retired: [{ folder: FOLDER_A, resultsPending: true }],
    });
  });

  test('off releases the folder of a brain whose sync has no process running', async () => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: false,
          reason: 'not-bound',
          message: 'Cloud sync is not running for this brain.',
          status: null,
        }),
      },
    });
    const result = await run(['off', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(host.calls).toContainEqual({ method: 'unbind', args: [URL_A] });
  });

  test('off with a stale generation leaves folder sync on', async () => {
    const host = fakeHost();
    const result = await run(['off', '--generation', '3', '--format', 'json'], host);
    expect(result.code).toBe(75);
    expect(methods(host.calls)).not.toContain('unbind');
  });

  test('on re-enables with the current binding id and generation', async () => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([hold('binding-disabled', { cause: 'turned-off' })]),
        }),
        reenableFolder: () => ({ ok: true, status: safety([]) }),
      },
    });
    const result = await run(['on', '--format', 'json'], host);
    expect(result.code).toBe(0);
    expect(host.calls).toContainEqual({
      method: 'reenableFolder',
      args: [URL_A, { bindingId: 'binding-1', generation: 7 }],
    });
  });

  test('on for a brain with no active folder explains how to link one and sends nothing', async () => {
    const host = fakeHost();
    const result = await run(['on', '--brain', URL_C, '--format', 'json'], host);
    expect(result.code).toBe(65);
    expect(json(result.out)).toMatchObject({
      error: {
        code: 'not-bound',
        message: expect.stringContaining(
          `Folder sync is off for ${URL_C}. To sync a folder with this brain, choose one in the OpenKnowledge app or run \`openknowledge brains bind_folder --brain cccc --op.folder <folder>\`.`,
        ),
      },
    });
    expect(host.calls).toEqual([]);
  });
});

describe('folder-sync failures', () => {
  test('a background process that is not running is a service error', async () => {
    const host = fakeHost({
      folders: { unavailable: 'not-running', message: 'The background process is not running.' },
    });
    const result = await run(['status', '--format', 'json'], host);
    expect(result.code).toBe(69);
    expect(json(result.out)).toMatchObject({ error: { code: 'host-not-running' } });
    const relayDown = fakeHost({
      unavailableCalls: { unavailable: 'too-new', message: 'A newer process is running.' },
    });
    const tooNew = await run(['status', '--format', 'json'], relayDown);
    expect(tooNew.code).toBe(69);
    expect(json(tooNew.out)).toMatchObject({ error: { code: 'host-too-new' } });
  });

  function stoppedBetweenRequests(runningAnswers: readonly boolean[]) {
    const asked = [...runningAnswers];
    const host = fakeHost();
    host.control.running = async () => asked.shift() ?? false;
    host.control.call = async (method, args) => {
      host.calls.push({ method, args });
      throw new ControlError('busy', FOLDER_SYNC_NOT_RUNNING);
    };
    return host;
  }

  test('a stop that lands between the running check and the folder request reports that folder sync is not running', async () => {
    const plain = await run(['branches'], stoppedBetweenRequests([true, false]));
    expect({ code: plain.code, err: plain.err }).toEqual({
      code: 69,
      err: 'Folder sync is not running now: the app is closed and its icon is not running. It runs while the app or its icon is open. The Show icon setting keeps the icon on after you close the app. Without the app open, `brains sync_folder` in the CLI runs it for about two minutes after it answers, and `brains sync_folder --watch` until Ctrl-C.\n',
    });
    const structured = await run(
      ['branches', '--format', 'json'],
      stoppedBetweenRequests([true, false]),
    );
    expect(structured.code).toBe(69);
    expect(json(structured.out)).toEqual({
      error: {
        code: 'folder-sync-not-running',
        message:
          'Folder sync is not running now: the app is closed and its icon is not running. It runs while the app or its icon is open. The Show icon setting keeps the icon on after you close the app. Without the app open, `brains sync_folder` in the CLI runs it for about two minutes after it answers, and `brains sync_folder --watch` until Ctrl-C.',
      },
    });
  });

  test('when the app is signed in on this computer, not running says to open the app instead of naming brains sync_folder', async () => {
    const result = await run(
      ['branches', '--format', 'json'],
      stoppedBetweenRequests([true, false]),
      () => null,
      false,
      async () => false,
      true,
    );
    expect(result.code).toBe(69);
    expect(json(result.out)).toEqual({
      error: { code: 'folder-sync-not-running', message: FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT },
    });
    expect(FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT).not.toContain('brains sync_folder');
  });

  test('a busy refusal while folder sync still runs stays a failure of the background process', async () => {
    const result = await run(
      ['branches', '--format', 'json'],
      stoppedBetweenRequests([true, true]),
    );
    expect(result.code).toBe(69);
    expect(json(result.out)).toMatchObject({ error: { code: 'host-failed' } });
  });

  function stoppingHostRefuses(refused: string) {
    const host = fakeHost({ running: false });
    const answer = host.control.call;
    host.control.call = async (method, args) => {
      if (method !== refused) return answer(method, args);
      host.calls.push({ method, args });
      throw new ControlError('busy', 'Cloud sync is stopping. Retry once it finishes.');
    };
    return host;
  }

  test.each([
    { command: 'off', refused: 'unbind' },
    { command: 'status', refused: 'retiredFolders' },
  ])(
    '$command refused by a stopping host carries the host message, not that folder sync is not running',
    async ({ command, refused }) => {
      const host = stoppingHostRefuses(refused);
      const result = await run([command, '--format', 'json'], host);
      expect(methods(host.calls)).toContain(refused);
      expect(result.code).toBe(69);
      expect(json(result.out)).toEqual({
        error: {
          code: 'host-failed',
          message:
            'The background process could not answer: Cloud sync is stopping. Retry once it finishes.',
        },
      });
    },
  );

  test('an answer this CLI cannot read is a service error', async () => {
    const host = fakeHost({ answers: { safetyStatus: () => ({ phase: 'paused' }) } });
    const result = await run(['status', '--format', 'json'], host);
    expect(result.code).toBe(69);
    expect(json(result.out)).toMatchObject({ error: { code: 'host-unreadable' } });
  });

  test('no option approves future changes', async () => {
    for (const argv of [
      ['reconnect', '--yes'],
      ['branches', '--all'],
      ['on', '--approve-all'],
    ]) {
      const host = fakeHost();
      const result = await run(argv, host);
      expect(result.errorCode).toBe('commander.unknownOption');
      expect(result.code).not.toBe(0);
      expect(host.calls).toEqual([]);
    }
  });
});

test('status exposes typed independent causes with true ages and bounded scan diagnostics', async () => {
  const causes: CloudFolderSafetyHoldCause[] = [
    { since: 1000, detail: { cause: 'git-policy-unreadable' } },
    {
      since: 2000,
      detail: {
        cause: 'classification-failed',
        scan: 'folder-observation',
        error: `EACCES\n${'x'.repeat(400)}`,
      },
    },
  ];
  const host = fakeHost({
    answers: {
      safetyStatus: () => ({
        ok: true,
        status: safety([{ ...hold('state-repair-needed', causes[0].detail), causes }]),
      }),
    },
  });
  const output = json((await run(['status', '--format', 'json'], host)).out);
  expect(output).toMatchObject({
    safety: {
      holds: [
        {
          causes: [
            { since: 1000, explanation: expect.stringContaining('saved sync state') },
            {
              since: 2000,
              explanation: expect.stringContaining("This folder couldn't be scanned"),
              diagnosticLines: ['Scan: folder-observation', expect.any(String)],
            },
          ],
        },
      ],
    },
  });
  const text = (await run(['status'], host)).out;
  expect(text).toContain('1970-01-01T00:00:01.000Z');
  expect(text).toContain('1970-01-01T00:00:02.000Z');
  expect(text).toContain('resumes once the scan succeeds');
  expect(text).not.toContain('x'.repeat(241));
});

describe('a folder whose sync records cannot be used', () => {
  const brainId = '11111111-1111-4111-8111-111111111111';
  const brainUrl = `https://cloud.example/brains/${brainId}`;
  const backup = `/Users/me/.openknowledge-cloud/backups/${brainId}/2026-12-14T15-00-00.000Z`;
  const notAnswering = () => ({
    ok: false,
    reason: 'not-bound',
    message: 'Folder sync is not running for this brain',
    status: null,
  });
  const hostWith = (kind: 'sync-state-outdated' | 'sync-state-damaged') =>
    fakeHost({
      folders: [
        {
          projectUrl: brainUrl,
          folder: FOLDER_A,
          syncState: {
            readable: true,
            phase: 'paused',
            pending: 0,
            stuck: [],
            unreadableStuck: 0,
            recordsProblem: { kind, backup },
          },
        },
      ],
      answers: { safetyStatus: notAnswering },
    });

  test('status says what happened, how to go on, and where both copies are', async () => {
    const result = await run(['status'], hostWith('sync-state-outdated'));

    expect(result.code).toBe(0);
    expect(result.out).toBe(
      [
        `Folder sync for ${brainUrl}`,
        'This folder needs a fresh copy from the cloud.',
        "An older beta last synced this folder, and this version can't continue from there. Folder sync is off. The files in this folder haven't changed.",
        `  1. Run \`openknowledge folder-sync off --brain ${brainId}\`, then \`openknowledge brains bind_folder --brain ${brainId} --op.folder <new folder>\` with a new, empty folder. OpenKnowledge downloads the cloud copy there. In the app, Choose new folder does both.`,
        '  2. Compare the two folders and copy over edits and new files that are missing. Make renames and deletions again if they never reached the cloud.',
        `Original folder: ${FOLDER_A}`,
        `Backup of the sync records: ${backup}`,
        'Guide: https://openknowledge.com/docs/app/folder-sync#get-a-fresh-copy-from-the-cloud',
        '',
      ].join('\n'),
    );
  });

  test('status --json names the problem, the steps and both paths', async () => {
    const result = await run(['status', '--format', 'json'], hostWith('sync-state-damaged'));

    expect(result.code).toBe(0);
    expect(json(result.out)).toEqual({
      brainUrl,
      folder: FOLDER_A,
      sync: 'on',
      running: true,
      syncState: { readable: true, phase: 'paused', pending: 0, stuck: [], unreadableStuck: 0 },
      problem: {
        kind: 'sync-state-damaged',
        title: "This folder's sync records are damaged.",
        explanation: "Folder sync is off. The files in this folder haven't changed.",
        steps: [expect.stringContaining('brains bind_folder'), expect.stringContaining('Compare')],
        originalFolder: FOLDER_A,
        backup,
        helpUrl: 'https://openknowledge.com/docs/app/folder-sync#get-a-fresh-copy-from-the-cloud',
      },
      safety: null,
      review: null,
      retired: [],
    });
  });

  test('off stops syncing the folder', async () => {
    const host = hostWith('sync-state-outdated');

    expect((await run(['off'], host)).out).toContain(
      'Folder sync is off. The folder keeps its files.',
    );
    expect(host.calls).toContainEqual({ method: 'unbind', args: [brainUrl] });
  });
});

describe('folder-sync recheck', () => {
  const path = 'meeting notes/Draft.md';
  const args = ['recheck', path, '--brain', URL_B];
  const folders = [
    { projectUrl: URL_A, folder: FOLDER_A },
    { projectUrl: URL_B, folder: FOLDER_B },
  ];

  test.each([
    ['synced', 'none', 'No further action'],
    ['wait', 'wait', 'Wait'],
    ['compare', 'compare', 'Compare'],
    ['not-stopped', 'status', 'folder-sync status'],
  ])(
    'reports %s and the safe next step for just the requested path',
    async (result, action, hint) => {
      const host = fakeHost({ folders, answers: { recheckUpload: () => ({ ok: true, result }) } });
      const text = await run(args, host);
      expect(text.code).toBe(0);
      expect(text.out).toContain(path);
      expect(text.out).toContain(hint);
      const answer = await run([...args, '--json'], host);
      expect(json(answer.out)).toMatchObject({
        brainUrl: URL_B,
        path,
        result,
        action,
        message: expect.stringContaining(hint),
      });
      const call = { method: 'recheckUpload', args: [URL_B, path] };
      expect(host.calls).toEqual([call, call]);
    },
  );

  test('does not start a recheck on a different brain or a stopped host', async () => {
    const host = fakeHost();
    expect((await run(args, host)).code).toBe(65);
    expect(host.calls).toEqual([]);
    const stopped = fakeHost({ running: false, folders });
    expect((await run(args, stopped)).code).toBe(69);
    expect(stopped.calls).toEqual([]);
  });

  test('reports the host refusal and rejects an unrecognized result', async () => {
    const busy = fakeHost({
      folders,
      answers: { recheckUpload: () => ({ ok: false, reason: 'busy', message: 'Folder is busy.' }) },
    });
    const answer = await run([...args, '--json'], busy);
    expect(answer.code).toBe(75);
    expect(json(answer.out)).toMatchObject({ error: { code: 'busy' }, path, action: 'wait' });
    const unknown = fakeHost({
      folders,
      answers: { recheckUpload: () => ({ ok: true, result: 'unknown' }) },
    });
    expect((await run(args, unknown)).code).toBe(69);
  });

  test('refuses a path outside the synced folder before asking the host', async () => {
    const host = fakeHost({ folders });
    for (const bad of ['/abs/Draft.md', '../Draft.md', 'notes/../Draft.md', '']) {
      const answer = await run(['recheck', bad, '--brain', URL_B, '--json'], host);
      expect(answer.code).toBe(64);
      expect(json(answer.out)).toMatchObject({ error: { code: 'invalid-path' } });
    }
    expect(host.calls).toEqual([]);
  });

  test('refuses a Windows-style path on Windows before asking the host', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    if (platform === undefined) throw new Error('process.platform is not defined');
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', platform);
    });
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const host = fakeHost({ folders });
    for (const bad of [
      'notes\\Draft.md',
      'C:\\notes\\Draft.md',
      'C:/notes/Draft.md',
      'c:Draft.md',
    ]) {
      const answer = await run(['recheck', bad, '--brain', URL_B, '--json'], host);
      expect(answer.code).toBe(64);
      expect(json(answer.out)).toMatchObject({ error: { code: 'invalid-path' } });
    }
    expect(host.calls).toEqual([]);
  });

  test('status sends stopped files a recheck cannot settle to the app, not to recheck', async () => {
    const stopped = (
      relPath: string,
      recovery: Omit<NonNullable<FolderSyncStuckFile['recovery']>, 'lifecycle'>,
    ): FolderSyncStuckFile => ({
      relPath,
      reason: 'internal',
      detail: null,
      owner: 'system',
      recovery: { lifecycle: 'blocked', ...recovery },
    });
    const host = fakeHost({
      folders: [
        {
          projectUrl: URL_B,
          folder: FOLDER_B,
          syncState: {
            readable: true,
            phase: 'needs-attention',
            pending: 0,
            unreadableStuck: 0,
            stuck: [
              stopped('gone.md', { localCopy: 'absent' }),
              stopped('deleted.md', { localCopy: 'present', unsentLocalChange: 'deletion' }),
              stopped('unread.md', {}),
            ],
          },
        },
      ],
      answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
    });
    const text = (await run(['status'], host)).out;
    expect(text).not.toContain('folder-sync recheck');
    expect(text).toContain('Other stopped files are resolved in the folder sync settings');
    const output = json((await run(['status', '--json'], host)).out);
    expect(output).toMatchObject({
      syncState: {
        stuck: [
          { path: 'gone.md', retry: 'stopped' },
          { path: 'deleted.md', retry: 'stopped' },
          { path: 'unread.md', retry: 'stopped' },
        ],
      },
    });
    for (const index of [0, 1, 2]) {
      expect(output).not.toHaveProperty(['syncState', 'stuck', index, 'action']);
    }
  });

  test('status offers a recheck even with zero pending changes', async () => {
    const host = fakeHost({
      folders: [
        {
          projectUrl: URL_B,
          folder: FOLDER_B,
          syncState: {
            readable: true,
            phase: 'needs-attention',
            pending: 0,
            unreadableStuck: 0,
            stuck: [
              {
                relPath: path,
                reason: 'internal',
                detail: null,
                owner: 'system',
                recovery: { lifecycle: 'blocked', localCopy: 'present' },
              },
            ],
          },
        },
      ],
      answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
    });
    const text = (await run(['status'], host)).out;
    expect(text).toContain('folder-sync recheck');
    expect(text).not.toContain('Other stopped files');
    expect(json((await run(['status', '--json'], host)).out)).toMatchObject({
      syncState: { pending: 0, stuck: [{ path, retry: 'stopped', action: 'recheck' }] },
    });
    expect(methods(host.calls)).not.toContain('recheckUpload');
  });
});

test.each([
  ['upload', 'uploading'],
  ['download', 'downloading'],
  ['both', 'syncing'],
])('status reports %s totals for documents and assets in text only', async (direction, label) => {
  const progress = { done: 15, total: 16 };
  const transfer = { direction, documents: { done: 8, total: 8 }, assets: { done: 2, total: 12 } };
  const state = { phase: 'downloading', progress, pending: 1, stuck: [] };
  const host = fakeHost({
    folders: readFolderListing([
      { projectUrl: URL_A, folder: FOLDER_A, state: { ...state, transfer } },
    ]),
    answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
  });
  expect((await run(['status'], host)).out).toContain(
    `Sync: ${label}, documents 8 of 8, assets 2 of 12`,
  );
  expect(json((await run(['status', '--json'], host)).out).syncState).toEqual({
    readable: true,
    ...state,
    unreadableStuck: 0,
  });
});

test('status follows changed files that download after every name has arrived', async () => {
  const state = { phase: 'downloading', progress: { done: 15, total: 16 }, pending: 1, stuck: [] };
  const transfer = {
    direction: 'download',
    documents: { done: 8, total: 8 },
    assets: { done: 8, total: 8 },
  };
  const host = fakeHost({
    folders: readFolderListing([
      { projectUrl: URL_A, folder: FOLDER_A, state: { ...state, transfer } },
    ]),
    answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
  });
  expect((await run(['status'], host)).out).toContain('Sync: 15 of 16 files available');
});

test('status reports files available separately from changes waiting to sync', async () => {
  const host = fakeHost({
    folders: [
      {
        projectUrl: URL_A,
        folder: FOLDER_A,
        syncState: {
          readable: true,
          phase: 'downloading',
          progress: { done: 15, total: 16 },
          pending: 1,
          stuck: [],
          unreadableStuck: 0,
        },
      },
    ],
    answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
  });
  expect((await run(['status'], host)).out).toContain('15 of 16 files available');
  expect(json((await run(['status', '--format', 'json'], host)).out)).toMatchObject({
    syncState: { progress: { done: 15, total: 16 } },
  });
});

test('status lists the files that are not syncing even when nothing pauses the folder', async () => {
  const long = `Timed out after 10000ms waiting for 'memes/archive/meme-019' to settle.\n${'x'.repeat(400)}`;
  const host = fakeHost({
    folders: [
      {
        projectUrl: URL_A,
        folder: FOLDER_A,
        syncState: {
          readable: true,
          phase: 'repairing',
          pending: 2,
          stuck: [
            {
              relPath: 'memes/archive/meme-019.md',
              reason: 'unreachable',
              detail: long,
              owner: 'system',
              recovery: { lifecycle: 'scheduled' },
            },
            {
              relPath: 'memes/archive/meme-014.md',
              reason: 'internal',
              detail: null,
              owner: 'system',
              recovery: { lifecycle: 'exhausted', localCopy: 'present' },
            },
            {
              relPath: 'memes/archive/meme-015.md',
              reason: 'cloud-rejected',
              detail: null,
              owner: 'system',
              recovery: { lifecycle: 'blocked', localCopy: 'present' },
            },
            { relPath: 'memes/clash.md', reason: 'conflict', detail: null, owner: 'user' },
          ],
          unreadableStuck: 1,
        },
      },
    ],
    answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
  });

  const text = (await run(['status'], host)).out;
  const output = json((await run(['status', '--format', 'json'], host)).out);

  expect(text).toContain('Sync: repairing, 2 files wait to sync');
  expect(text).toContain('5 files are not syncing:');
  expect(text).toContain(
    "  - memes/archive/meme-019.md: Timed out after 10000ms waiting for 'memes/archive/meme-019' to settle. x",
  );
  expect(text).not.toContain('x'.repeat(241));
  expect(text).toContain('  - memes/archive/meme-014.md (automatic retries stopped)');
  expect(text).toContain('  - memes/archive/meme-015.md (automatic retries stopped)');
  expect(text).toContain(
    "  - memes/clash.md: The copies here and in the cloud differ, and sync can't tell which to keep. (needs you to resolve it)",
  );
  expect(text).toContain('  and 1 more that this CLI cannot read. Update OpenKnowledge.');
  expect(output.syncState).toEqual({
    readable: true,
    phase: 'repairing',
    pending: 2,
    stuck: [
      { path: 'memes/archive/meme-019.md', reason: 'unreachable', detail: long, retry: 'retrying' },
      {
        path: 'memes/archive/meme-014.md',
        reason: 'internal',
        detail: null,
        retry: 'stopped',
        action: 'recheck',
      },
      {
        path: 'memes/archive/meme-015.md',
        reason: 'cloud-rejected',
        detail: null,
        retry: 'stopped',
        action: 'recheck',
      },
      {
        path: 'memes/clash.md',
        reason: 'conflict',
        detail: "The copies here and in the cloud differ, and sync can't tell which to keep.",
        next: 'To pick the version to keep, choose Resolve for it in the folder sync settings of the OpenKnowledge app.',
        retry: 'needs-you',
      },
    ],
    unreadableStuck: 1,
  });
});

const MIB = 1024 * 1024;
const COPIES_DIFFER = "The copies here and in the cloud differ, and sync can't tell which to keep.";
const PICK_VERSION =
  'To pick the version to keep, choose Resolve for it in the folder sync settings of the OpenKnowledge app.';

function folderHolding(files: Readonly<Record<string, number>>): string {
  const folder = mkdtempSync(join(tmpdir(), 'ok-folder-sync-status-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  for (const [relPath, bytes] of Object.entries(files)) {
    const path = join(folder, relPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    truncateSync(path, bytes);
  }
  return folder;
}

async function stuckStatus(folder: string, stuck: readonly FolderSyncStuckFile[]) {
  const host = fakeHost({
    folders: [
      {
        projectUrl: URL_A,
        folder,
        syncState: {
          readable: true,
          phase: 'needs-attention',
          pending: 0,
          stuck,
          unreadableStuck: 0,
        },
      },
    ],
    answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
  });
  const text = (await run(['status'], host)).out;
  const { syncState } = json((await run(['status', '--json'], host)).out);
  assert(syncState !== null && typeof syncState === 'object' && 'stuck' in syncState);
  return { text, rows: syncState.stuck };
}

test.each([
  ['block-conflict', 'conflict', COPIES_DIFFER, PICK_VERSION],
  ['create-collision-diverged', 'conflict', COPIES_DIFFER, PICK_VERSION],
  ['name-taken', 'conflict', COPIES_DIFFER, PICK_VERSION],
  ['dropped-local-line', 'conflict', COPIES_DIFFER, PICK_VERSION],
  ['repair-divergence', 'conflict', COPIES_DIFFER, PICK_VERSION],
  [
    'suspect-emptying',
    'conflict',
    "Most of this file's text was deleted, here, in the cloud or both.",
    PICK_VERSION,
  ],
  [
    'conflict-markers',
    'cloud-conflict-markers',
    'The cloud copy has conflict markers.',
    'Remove the markers from the page in the cloud and it syncs on its own.',
  ],
] as const)(
  'status explains a file that is held as %s and says what to do, and --json keeps the code',
  async (code, reason, shown, next) => {
    const { text, rows } = await stuckStatus(FOLDER_A, [
      { relPath: 'notes.md', reason, detail: code, owner: 'user' },
    ]);

    expect(text).toContain(`  - notes.md: ${shown} (needs you to resolve it)\n    Next: ${next}\n`);
    expect(text).not.toContain(code);
    expect(text).not.toContain('Resolve files marked');
    expect(rows).toEqual([{ path: 'notes.md', reason, detail: code, next, retry: 'needs-you' }]);
  },
);

test('status says how far a file is over the upload limit and what to do about it, without sending anyone to the app', async () => {
  const folder = folderHolding({ 'media/demo.mp4': 151 * MIB });
  const { text, rows } = await stuckStatus(folder, [
    {
      relPath: 'media/demo.mp4',
      reason: 'too-large',
      detail: null,
      owner: 'user',
      limitBytes: 100 * MIB,
    },
  ]);

  const detail = 'This file is 151 MiB, larger than the 100 MiB upload limit.';
  const next =
    'Make it 100 MiB or smaller and it syncs on its own. To keep it only on this computer, move it out of the synced folder. Moving it out also deletes any copy already in the cloud.';
  expect(text).toContain(
    `  - media/demo.mp4: ${detail} (needs you to resolve it)\n    Next: ${next}\n`,
  );
  expect(text).not.toContain('folder sync settings');
  expect(rows).toEqual([
    {
      path: 'media/demo.mp4',
      reason: 'too-large',
      detail,
      next,
      retry: 'needs-you',
      limitBytes: 100 * MIB,
      sizeBytes: 151 * MIB,
    },
  ]);
});

test.each([
  { size: '40 MiB', bytes: 40 * MIB },
  { size: '100 MiB', bytes: 100 * MIB },
])(
  'status says a held file that is now $size fits the 100 MiB limit, and leaves its standing to the background process',
  async ({ size, bytes }) => {
    const folder = folderHolding({ 'media/demo.mp4': bytes });
    const { text, rows } = await stuckStatus(folder, [
      {
        relPath: 'media/demo.mp4',
        reason: 'too-large',
        detail: null,
        owner: 'user',
        limitBytes: 100 * MIB,
      },
    ]);

    expect(text).toContain(`It is now ${size}, within the 100 MiB upload limit.`);
    expect(text).toContain('run status again in a minute');
    expect(text).not.toContain('or smaller');
    expect(rows).toMatchObject([{ retry: 'needs-you', sizeBytes: bytes }]);
  },
);

test.each([
  {
    known: 'a file one byte over the limit',
    bytes: 100 * MIB + 1,
    limitBytes: 100 * MIB,
    detail: 'This file is just over the 100 MiB upload limit.',
    next: 'Make it 100 MiB or smaller',
  },
  {
    known: 'a file that is gone',
    bytes: undefined,
    limitBytes: 100 * MIB,
    detail: 'This file is larger than the 100 MiB upload limit.',
    next: 'Make it 100 MiB or smaller',
  },
  {
    known: 'a background process that sends no limit',
    bytes: 151 * MIB,
    limitBytes: undefined,
    detail: 'This file is 151 MiB, larger than the upload limit.',
    next: 'Make it smaller',
  },
])('status explains an oversized file for $known', async ({ bytes, limitBytes, detail, next }) => {
  const folder = folderHolding(bytes === undefined ? {} : { 'demo.mp4': bytes });
  const { rows } = await stuckStatus(folder, [
    { relPath: 'demo.mp4', reason: 'too-large', detail: null, owner: 'user', limitBytes },
  ]);
  expect(rows).toMatchObject([{ detail, next: expect.stringContaining(next), retry: 'needs-you' }]);
});

test('status keeps the reason the background process gives for an oversized cloud document, whose size here does not matter', async () => {
  const detail = "The cloud document is larger than the 4 MiB limit, so it can't sync.";
  const { rows } = await stuckStatus(folderHolding({ 'page.md': 10 }), [
    { relPath: 'page.md', reason: 'too-large', detail, owner: 'user', limitBytes: 4 * MIB },
  ]);
  expect(rows).toEqual([
    { path: 'page.md', reason: 'too-large', detail, retry: 'needs-you', limitBytes: 4 * MIB },
  ]);
});

test('status keeps a permission error alongside its next step', async () => {
  const detail = "EACCES: permission denied, open 'draft.md'";
  const advice = 'Fix the permissions on it and its folder';
  const { text, rows } = await stuckStatus(FOLDER_A, [
    { relPath: 'draft.md', reason: 'permission', detail, owner: 'user' },
  ]);
  expect.soft(rows).toMatchObject([{ detail, next: expect.stringContaining(advice) }]);
  expect(text).toContain(`draft.md: ${detail} (needs you to resolve it)\n    Next: ${advice}`);
});

test.each([
  ['name-refused', 'Rename the file or its folder to sync it.'],
  [
    'reserved-path',
    'The cloud reserves this path. Move it to another folder or rename it to sync it',
  ],
] as const)('status leaves a %s instruction in the detail alone', async (reason, detail) => {
  const { text, rows } = await stuckStatus(FOLDER_A, [
    { relPath: 'draft.md', reason, detail, owner: 'user' },
  ]);
  expect(rows).toEqual([{ path: 'draft.md', reason, detail, retry: 'needs-you' }]);
  expect(text).not.toContain('Next:');
});

test.each([
  ...CLOUD_FOLDER_ASSET_HOLD_REASONS,
  ...CLOUD_FOLDER_NOT_SYNCED_REASONS,
  'conflict' as const,
  'cloud-conflict-markers' as const,
  'path-refused' as const,
  'permission' as const,
])(
  'status gives a reason and a next step for %s when the background process sends no detail',
  async (reason) => {
    const { text, rows } = await stuckStatus(folderHolding({}), [
      { relPath: 'notes/file.bin', reason, detail: null, owner: 'user' },
    ]);
    const [row] = rows as [{ detail: string; next: string }];
    expect(row).toMatchObject({ detail: expect.any(String), next: expect.any(String) });
    expect(text).toContain(`  - notes/file.bin: ${row.detail} (`);
    expect(text).toContain(`    Next: ${row.next}`);
    expect(text).not.toContain('Resolve files marked');
  },
);

test.each([
  { reason: 'conflict', action: 'Resolve' },
  { reason: 'permission', action: 'Try again' },
  { reason: 'lost-access', action: 'Try again' },
  { reason: 'cloud-copy-damaged', action: 'Download again' },
  { reason: 'cloud-redirected', action: 'Download again' },
  { reason: 'cloud-removed-by-member', action: 'Upload again' },
  { reason: 'cloud-folder-deleted', action: 'Upload again' },
] as const)(
  'status names $action for $reason, which stays held until someone chooses it in the app',
  async ({ reason, action }) => {
    const { rows } = await stuckStatus(folderHolding({}), [
      { relPath: 'notes/file.bin', reason, detail: null, owner: 'user' },
    ]);
    expect(rows).toMatchObject([
      { next: expect.stringContaining(`choose ${action} for it in the folder sync settings`) },
    ]);
  },
);

test('status sends a file another account started uploading back to that account only', async () => {
  const { rows } = await stuckStatus(folderHolding({}), [
    { relPath: 'notes/file.bin', reason: 'not-uploader', detail: null, owner: 'user' },
  ]);
  expect(rows).toMatchObject([
    { next: 'Sign in to that account on this computer to continue the upload.' },
  ]);
});

test('status says a credentials file stays on this computer instead of saying it needs the person, and sends no one to settings for it', async () => {
  const host = fakeHost({
    folders: [
      {
        projectUrl: URL_A,
        folder: FOLDER_A,
        syncState: {
          readable: true,
          phase: 'up-to-date',
          pending: 0,
          stuck: [{ relPath: '.env', reason: 'secret-floor', detail: null, owner: 'user' }],
          unreadableStuck: 0,
        },
      },
    ],
    answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
  });

  const text = (await run(['status'], host)).out;
  const output = json((await run(['status', '--format', 'json'], host)).out);

  expect(text).toContain('1 file is not syncing:');
  expect(text).toContain(
    "  - .env: This looks like a credentials file. (stays on this computer)\n    Next: If it holds credentials and there's a copy in the cloud, first update OpenKnowledge on every computer that syncs this brain, including your teammates'. Then delete the copy in the cloud. On a computer with an older version, that can delete the file too. Then replace the credentials. If it holds no credentials and no tool needs its exact name, rename it to sync it.",
  );
  expect(text).not.toContain('needs you to resolve it');
  expect(text).not.toContain('folder sync settings');
  expect(output).toHaveProperty('syncState.stuck', [
    {
      path: '.env',
      reason: 'secret-floor',
      detail: 'This looks like a credentials file.',
      next: expect.stringContaining('Then delete the copy in the cloud.'),
      retry: 'stays-local',
    },
  ]);
});

test('status says to download a cloud file whose path folder sync never syncs, instead of moving it in the cloud', async () => {
  const host = fakeHost({
    folders: [
      {
        projectUrl: URL_A,
        folder: FOLDER_A,
        syncState: {
          readable: true,
          phase: 'needs-attention',
          pending: 0,
          stuck: [
            { relPath: '.azure/x.json', reason: 'inbound-floor', detail: null, owner: 'user' },
          ],
          unreadableStuck: 0,
        },
      },
    ],
    answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
  });

  const output = json((await run(['status', '--format', 'json'], host)).out);

  expect(output).toHaveProperty('syncState.stuck', [
    {
      path: '.azure/x.json',
      reason: 'inbound-floor',
      detail:
        "This cloud file would go in .git, a credentials path or a folder that never syncs, so it isn't synced from the cloud to this computer.",
      next: "Download it from the cloud if you need it here and don't have it. If it holds credentials or nobody needs it in the cloud, first update OpenKnowledge on every computer that syncs this brain, including your teammates'. Then delete the copy in the cloud. On a computer with an older version, that can delete the file too. Replace any credentials it holds.",
      retry: 'needs-you',
    },
  ]);
});

test('status says in words that a file has been on hold since its brain moved to the cloud, in text and in JSON, instead of the marker folder sync keeps for the hold, also when a newer background process names a cause this CLI does not know', async () => {
  const host = fakeHost({
    folders: [
      {
        projectUrl: URL_A,
        folder: FOLDER_A,
        syncState: {
          readable: true,
          phase: 'needs-attention',
          pending: 0,
          stuck: [
            {
              relPath: 'notes/plan.md',
              reason: 'conflict',
              detail: carriedHoldDetail('hard-link'),
              owner: 'user',
            },
            {
              relPath: 'notes/later.md',
              reason: 'conflict',
              detail: 'waiting-before-move:a-cause-added-after-this-cli',
              owner: 'user',
            },
          ],
          unreadableStuck: 0,
        },
      },
    ],
    answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
  });

  const text = (await run(['status'], host)).out;
  const output = json((await run(['status', '--format', 'json'], host)).out);

  expect(text).toContain(
    '  - notes/plan.md: On hold since this brain moved to the cloud (needs you to resolve it)',
  );
  expect(text).toContain(
    '  - notes/later.md: On hold since this brain moved to the cloud (needs you to resolve it)',
  );
  expect(text.split('\n').filter((line) => line.startsWith('    Next: '))).toEqual([
    `    Next: ${PICK_VERSION}`,
    `    Next: ${PICK_VERSION}`,
  ]);
  expect(text).not.toContain('Resolve files marked "needs you"');
  expect(text).not.toContain('waiting-before-move:');
  expect(output).toHaveProperty('syncState.stuck', [
    {
      path: 'notes/plan.md',
      reason: 'conflict',
      detail: 'On hold since this brain moved to the cloud',
      next: PICK_VERSION,
      retry: 'needs-you',
    },
    {
      path: 'notes/later.md',
      reason: 'conflict',
      detail: 'On hold since this brain moved to the cloud',
      next: PICK_VERSION,
      retry: 'needs-you',
    },
  ]);
});

test('status says when the background process reports a sync state it cannot read', async () => {
  const host = fakeHost({
    folders: [{ projectUrl: URL_A, folder: FOLDER_A, syncState: { readable: false } }],
    answers: { safetyStatus: () => ({ ok: true, status: safety([]) }) },
  });

  const text = (await run(['status'], host)).out;
  const output = json((await run(['status', '--format', 'json'], host)).out);

  expect(text).toContain(
    'Sync: unknown; the background process reported a sync state this CLI cannot read. Update OpenKnowledge.',
  );
  expect(output.syncState).toEqual({ readable: false });
});

test('mixed Git causes keep repository-specific remedies with the persistent cause leading', async () => {
  const host = fakeHost({
    answers: {
      safetyStatus: () => ({
        ok: true,
        status: safety([
          hold('git-unverified', {
            cause: 'operation-in-progress',
            associations: JSON.stringify([
              {
                state: 'unverified',
                cause: 'operation-in-progress',
                coverageRoot: 'busy-repo',
                path: '/busy/.git/rebase-merge',
              },
              {
                state: 'unverified',
                cause: 'limit-exceeded',
                coverageRoot: 'large-repo',
                path: null,
              },
            ]),
          }),
        ]),
      }),
    },
  });
  const output = (await run(['status'], host)).out;
  expect(output).toContain(
    'git-unverified: large-repo: This folder is too large to check for Git repositories.',
  );
  expect(output).toContain('busy-repo: A Git operation is still in progress');
  expect(output).toContain('.gitignore');
  expect(output).not.toContain('turn folder sync off');
  expect(output).toContain(
    'https://openknowledge.com/docs/app/folder-sync#ignore-rules-and-limits',
  );
});

test('single-cause JSON has distinct diagnostic lines without repeating its raw cause record', async () => {
  const host = fakeHost({
    answers: {
      safetyStatus: () => ({
        ok: true,
        status: safety([
          hold('state-repair-needed', {
            cause: 'classification-failed',
            scan: 'folder-observation',
            error: 'EACCES',
          }),
        ]),
      }),
    },
  });
  const result = json((await run(['status', '--format', 'json'], host)).out);
  expect(result).toMatchObject({
    safety: { holds: [{ diagnosticLines: ['Scan: folder-observation', 'Error: EACCES'] }] },
  });
  const holds = (result.safety as { holds: Record<string, unknown>[] }).holds;
  expect(holds[0]).not.toHaveProperty('causes');
  expect(holds[0]).not.toHaveProperty('details');
});

test('Git guidance is not repeated and does not require restarting for live ignore rules', async () => {
  const host = fakeHost({
    answers: {
      safetyStatus: () => ({
        ok: true,
        status: safety([
          hold('git-unverified', { cause: 'limit-exceeded', coverageRoot: 'large-repo' }),
        ]),
      }),
    },
  });
  const output = (await run(['status'], host)).out;
  expect(output.match(/large-repo: This folder is too large/g)).toHaveLength(1);
  expect(output).toContain('add exclusions to .gitignore');
  expect(output).not.toContain('turn folder sync off');
  expect(output).not.toContain('Turn back on');
});

test.each([
  ['missing', 'missing or damaged'],
  ['corrupt-hold-detail', 'missing or damaged'],
  ['corrupt-root-identity', 'missing or damaged'],
  ['unknown-hold', 'newer version'],
  ['identity-mismatch', 'different brain address'],
  ['binding-revoked', 'revoked'],
  ['replacement-conflict', 'different replacement'],
  ['binding-not-current', 'just refused'],
  ['unreadable', 'Check disk space and folder permissions, then restart the app'],
])('status explains repair cause %s with its matching recovery step', async (cause, expected) => {
  const host = fakeHost({
    answers: {
      safetyStatus: () => ({ ok: true, status: safety([hold('state-repair-needed', { cause })]) }),
    },
  });
  const output = (await run(['status'], host)).out;
  expect(output).toContain(expected);
  expect(output).not.toContain('Check the reported cause');
});

test.each(['limit-exceeded', 'watch-limit', 'operation-in-progress'])(
  'JSON helpUrl matches the ignore remedy for %s',
  async (cause) => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({ ok: true, status: safety([hold('git-unverified', { cause })]) }),
      },
    });
    const result = json((await run(['status', '--format', 'json'], host)).out);
    expect(result).toHaveProperty('safety.holds.0.kind', 'git-unverified');
    if (cause === 'operation-in-progress')
      expect(result).not.toHaveProperty('safety.holds.0.helpUrl');
    else
      expect(result).toHaveProperty(
        'safety.holds.0',
        expect.objectContaining({
          helpUrl: 'https://openknowledge.com/docs/app/folder-sync#ignore-rules-and-limits',
          helpLabel: 'Ignore rules for folder sync',
        }),
      );
  },
);

test('JSON includes the ignore guide for a secondary Git cause', async () => {
  const current = {
    ...hold('git-unverified', { cause: 'operation-in-progress' }),
    causes: [
      { since: 1, detail: { cause: 'operation-in-progress' } },
      { since: 2, detail: { cause: 'watch-limit' } },
    ],
  };
  const host = fakeHost({
    answers: { safetyStatus: () => ({ ok: true, status: safety([current]) }) },
  });
  expect(json((await run(['status', '--format', 'json'], host)).out)).toHaveProperty(
    'safety.holds.0.helpUrl',
    'https://openknowledge.com/docs/app/folder-sync#ignore-rules-and-limits',
  );
});

test.each(['cloud-refresh', 'folder-observation', 'settled-plan'])(
  'scan guidance for %s does not assume a permissions fault',
  async (scan) => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([
            hold('state-repair-needed', {
              cause: 'classification-failed',
              scan,
              error: 'unavailable',
            }),
          ]),
        }),
      },
    });
    const output = (await run(['status'], host)).out;
    expect(output).toContain('resumes once the scan succeeds');
    expect(output).toContain(`Scan: ${scan}`);
    expect(output).toContain('Error: unavailable');
    expect(output).not.toContain('permissions');
  },
);

test('a newer-version repair leads CLI text and JSON without hiding the older custody repair', async () => {
  const current = {
    ...hold('state-repair-needed', { cause: 'unreadable' }),
    causes: [
      { since: 1000, detail: { cause: 'unreadable' } },
      { since: 2000, detail: { cause: 'unsupported-version' } },
    ],
  };
  const host = fakeHost({
    answers: { safetyStatus: () => ({ ok: true, status: safety([current]) }) },
  });
  const text = (await run(['status'], host)).out;
  expect(text).toContain(
    "- state-repair-needed: This folder's sync state was written by a newer version",
  );
  expect(text).toContain('Check disk space and folder permissions');
  const output = json((await run(['status', '--format', 'json'], host)).out);
  expect(output).toHaveProperty(
    'safety.holds.0.explanation',
    expect.stringContaining('newer version'),
  );
  expect(output).toHaveProperty('safety.holds.0.since', 2000);
  expect(output).toHaveProperty('safety.holds.0.detail', { cause: 'unsupported-version' });
  expect(output).toHaveProperty('safety.holds.0.diagnosticLines', ['Cause: unsupported-version']);
  expect(output).toHaveProperty('safety.holds.0.causes', [
    expect.objectContaining({ since: 2000 }),
    expect.objectContaining({ since: 1000 }),
  ]);
});

test.each(['cloud-refresh', 'folder-observation', 'settled-plan'])(
  'the %s diagnostic links to the scan-stage guide in CLI text and JSON',
  async (scan) => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([
            hold('state-repair-needed', {
              cause: 'classification-failed',
              scan,
              error: 'unavailable',
            }),
          ]),
        }),
      },
    });
    const url = 'https://openknowledge.com/docs/app/folder-sync#this-folder-couldnt-be-scanned';
    expect((await run(['status'], host)).out).toContain(`This folder couldn't be scanned: ${url}`);
    expect(json((await run(['status', '--format', 'json'], host)).out)).toHaveProperty(
      'safety.holds.0.helpUrl',
      url,
    );
  },
);

test('a mixed update and scan pause names the scan guide in CLI text and JSON', async () => {
  const detail = { cause: 'unsupported-version' };
  const current = {
    ...hold('state-repair-needed', detail),
    causes: [
      { since: 1000, detail },
      {
        since: 2000,
        detail: { cause: 'classification-failed', scan: 'cloud-refresh', error: 'unavailable' },
      },
    ],
  };
  const host = fakeHost({
    answers: { safetyStatus: () => ({ ok: true, status: safety([current]) }) },
  });
  const url = 'https://openknowledge.com/docs/app/folder-sync#this-folder-couldnt-be-scanned';
  expect((await run(['status'], host)).out).toContain(`This folder couldn't be scanned: ${url}`);
  expect(json((await run(['status', '--format', 'json'], host)).out)).toHaveProperty(
    'safety.holds.0',
    expect.objectContaining({
      helpUrl: url,
      helpLabel: "This folder couldn't be scanned",
      explanation: expect.stringContaining('newer version'),
    }),
  );
});

describe('root folder target options and structured output', () => {
  const folders = [
    { projectUrl: URL_A, folder: FOLDER_A },
    { projectUrl: URL_B, folder: FOLDER_B },
  ];
  test('root --cwd resolves a relative directory before switching off its binding', async () => {
    const host = fakeHost({ folders });
    const result = await run(
      ['--cwd', '../Specs', 'folder-sync', 'off', '--generation', '7'],
      host,
      (cwd) => (cwd === resolve('/Users/me/elsewhere', '../Specs') ? URL_B : URL_A),
      true,
    );
    expect(result.code).toBe(0);
    expect(host.calls.filter((call) => call.method === 'unbind')).toEqual([
      { method: 'unbind', args: [URL_B] },
    ]);
  });
  test.each([
    { root: URL_B, local: [], expected: URL_B },
    { root: 'bbbb', local: [], expected: URL_B },
    { root: URL_B, local: ['--brain', URL_A], expected: URL_A },
  ])('root brain $root with local $local targets $expected', async ({ root, local, expected }) => {
    const host = fakeHost({ folders });
    const result = await run(
      ['--brain', root, 'folder-sync', 'off', ...local, '--generation', '7'],
      host,
      () => URL_A,
      true,
    );
    expect(result.code).toBe(0);
    expect(host.calls.filter((call) => call.method === 'unbind')).toEqual([
      { method: 'unbind', args: [expected] },
    ]);
  });
  test('a root brain name is refused instead of falling back to the process folder', async () => {
    const host = fakeHost({ folders });
    const result = await run(
      ['--brain', 'team/notes', 'folder-sync', 'off', '--generation', '7'],
      host,
      () => URL_A,
      true,
    );
    expect(result.code).toBe(64);
    expect(host.calls).toEqual([]);
  });
  test.each([
    { argv: ['status', '--json'] },
    { argv: ['--json', 'status'] },
    { argv: ['review', 'status', '--json'] },
  ])('--json produces the same structured result for $argv', async ({ argv }) => {
    const host = () =>
      fakeHost({
        answers: {
          reviewStatus: () => ({
            ok: true,
            status: safety([]),
            review: null,
            freshness: { checked: true, stale: false, reasons: [] },
            settling: null,
            history: [],
          }),
        },
      });
    const alias = await run(argv, host());
    const canonical = await run(
      [...argv.filter((arg) => arg !== '--json'), '--format', 'json'],
      host(),
    );
    expect(alias.code).toBe(0);
    expect(alias.out).toBe(canonical.out);
    expect(() => JSON.parse(alias.out)).not.toThrow();
  });
});

test.each([0, 2])(
  'registration status with pending=%s distinguishes unsent from unknown sent changes',
  async (pending) => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([
            hold('outcome-checking', { cause: 'batch-registration', pending, registrations: 1 }),
          ]),
        }),
      },
    });
    const result = await run(['status'], host);
    expect(result.code).toBe(0);
    if (pending === 0) {
      expect(result.out).toContain('cloud has not confirmed');
      expect(result.out).toContain('not been sent or applied');
      expect(result.out).toContain('retries automatically');
    } else {
      expect(result.out).toContain('A change was sent to the cloud');
      expect(result.out).not.toContain('not been sent or applied');
    }
  },
);

test.each([
  ['the registration alone', [], 'Paused for 2 reasons:'],
  [
    'a branch mismatch as well',
    [hold('branch-mismatch')],
    'Paused for 3 reasons; sync stays paused until every one is resolved:',
  ],
] as const)(
  'registration waiting on an app update with %s promises neither a retry nor a separate fix',
  async (_case, independent, heading) => {
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([
            hold('outcome-checking', { cause: 'batch-registration', pending: 0, registrations: 1 }),
            hold('protocol-upgrade-required', { cause: 'client-outdated' }),
            ...independent,
          ]),
        }),
      },
    });
    const result = await run(['status'], host);
    expect(result.code).toBe(0);
    expect(result.out).toContain('cloud has not confirmed');
    expect(result.out).toContain('Registration waits until OpenKnowledge is updated.');
    expect(result.out).toContain(heading);
    expect(result.out).not.toMatch(/retries automatically|each needs its own fix/);
    const output = (await run(['status', '--format', 'json'], host)).out;
    expect(output).toContain('Registration waits until OpenKnowledge is updated.');
    expect(output).not.toContain('retries automatically');
  },
);

test.each([
  ['Cloud refused this app version', [{ cause: 'client-outdated' }], 'update'],
  ['Cloud did not offer what folder sync needs', [{ cause: 'capabilities' }], 'recheck'],
  ['Cloud answered in a way this app cannot read', [{ cause: 'batch-status' }], 'recheck'],
  [
    'a refusal of this app version joined another cause',
    [{ cause: 'variants-missing' }, { cause: 'client-outdated' }],
    'update',
  ],
] as const)(
  'status when %s asks for an app update only for the refusal',
  async (_case, causes, says) => {
    const [lead] = causes;
    const host = fakeHost({
      answers: {
        safetyStatus: () => ({
          ok: true,
          status: safety([
            {
              ...hold('protocol-upgrade-required', { source: 'folder-sync', ...lead }),
              causes: causes.map((detail) => ({
                since: 1,
                detail: { source: 'folder-sync', ...detail },
              })),
            },
          ]),
        }),
      },
    });
    const update = 'The cloud needs a newer version of OpenKnowledge to sync this folder.';
    const recheck =
      "OpenKnowledge couldn't confirm that the cloud can sync this folder safely. Folder sync checks again on its own.";
    for (const format of [[], ['--format', 'json']]) {
      const { out } = await run(['status', ...format], host);
      expect(out).toContain(says === 'update' ? update : recheck);
      if (says === 'recheck') expect(out).not.toContain(update);
    }
  },
);

const DETACHED = [
  {
    coverageRoot: '',
    state: 'detached',
    expectedRef: 'refs/heads/trunk',
    actualRef: null,
    cause: null,
    path: null,
  },
];

test.each([
  ['a different branch', hold('branch-mismatch'), 'Check that branch out'],
  [
    'no branch checked out',
    hold('branch-mismatch', {
      source: 'git-coverage',
      reason: 'detached',
      associations: JSON.stringify(DETACHED),
    }),
    'Check out a branch in Git',
  ],
] as const)(
  'a repository on %s beside a change waiting on an app update does not promise sync resumes on its own',
  async (_case, branch, remedy) => {
    const status = (holds: readonly CloudFolderSafetyHold[]) =>
      fakeHost({ answers: { safetyStatus: () => ({ ok: true, status: safety(holds) }) } });
    const waiting = status([
      hold('outcome-checking', { cause: 'batch-registration', pending: 1, registrations: 1 }),
      hold('protocol-upgrade-required', { cause: 'client-outdated' }),
      branch,
    ]);
    for (const format of [[], ['--format', 'json']]) {
      const output = (await run(['status', ...format], waiting)).out;
      expect(output).toContain(remedy);
      expect(output).not.toContain('resumes on its own');
    }
    expect((await run(['status'], status([branch]))).out).toContain('resumes on its own');
  },
);

test.each([
  [
    'a repository on a different branch while another is busy',
    hold('branch-mismatch', {
      associations: JSON.stringify([
        {
          coverageRoot: 'docs',
          state: 'branch-mismatch',
          expectedRef: 'refs/heads/trunk',
          actualRef: 'refs/heads/topic',
          cause: null,
          path: null,
        },
        {
          coverageRoot: 'notes',
          state: 'unverified',
          expectedRef: null,
          actualRef: null,
          cause: 'operation-in-progress',
          path: null,
        },
      ]),
    }),
    ['Check that branch out'],
  ],
  [
    'Git checks still in progress',
    hold('git-unverified', {
      cause: 'operation-in-progress',
      associations: JSON.stringify([
        { state: 'unverified', cause: 'operation-in-progress', coverageRoot: 'busy-repo' },
        { state: 'unverified', cause: 'git-settling', coverageRoot: 'settling-repo' },
      ]),
    }),
    [
      'settling-repo: Git is changing in this folder',
      'busy-repo: A Git operation is still in progress',
    ],
  ],
  [
    'a Git check that raced a folder change',
    hold('git-unverified', { cause: 'changed-during-scan', coverageRoot: 'moving-repo' }),
    ['moving-repo: Files in this folder changed while Git was being checked.'],
  ],
  [
    'a Git check that stopped early',
    hold('git-unverified', { cause: 'aborted', coverageRoot: 'stopped-repo' }),
    ['stopped-repo: The Git check stopped before it finished.'],
  ],
] as const)(
  '%s under an app update does not promise sync resumes on its own',
  async (_case, git, remedies) => {
    const status = (holds: readonly CloudFolderSafetyHold[]) =>
      fakeHost({ answers: { safetyStatus: () => ({ ok: true, status: safety(holds) }) } });
    const waiting = status([
      hold('outcome-checking', { cause: 'batch-registration', pending: 1, registrations: 1 }),
      hold('protocol-upgrade-required', { cause: 'client-outdated' }),
      git,
    ]);
    for (const format of [[], ['--format', 'json']]) {
      const output = (await run(['status', ...format], waiting)).out;
      for (const remedy of remedies) expect(output).toContain(remedy);
      expect(output).not.toContain('resumes on its own');
    }
    expect((await run(['status'], status([git]))).out).toContain('resumes on its own');
  },
);

test.each([
  [
    'local-recovery',
    'notes/plan.md could not be read on this computer. Restore access. Folder sync will check again.',
  ],
  [
    'recovery-pending',
    'Recovery for notes/plan.md is waiting. Folder sync will check again. If this continues, check your Cloud sign-in and file access, then contact support.',
  ],
])('status for %s gives recovery guidance and no fresh-review action', async (cause, message) => {
  const host = fakeHost({
    answers: {
      safetyStatus: () => ({
        ok: true,
        status: safety([hold('batch-interrupted', { cause, path: 'notes/plan.md' })]),
      }),
    },
  });
  const plain = await run(['status'], host);
  expect(plain.code).toBe(0);
  expect(plain.out).toContain(message);
  expect(plain.out).not.toContain('need a fresh review');
  const structured = await run(['status', '--format', 'json'], host);
  expect(json(structured.out)).toMatchObject({
    safety: { holds: [{ explanation: message, action: null }] },
  });
});
