import {
  chmodSync,
  type Dirent,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CloudFolderBindResult,
  type CloudFolderBranchSelection,
  type CloudFolderState,
  type CloudFolderStateEvent,
  cloudFolderLinked,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { NameSchema } from '@inkeep/openknowledge-core/public-api/schemas';
import type { ControlConnection, FolderSyncReply } from '@inkeep/openknowledge-core/server';
import {
  ACCOUNT_CHANGED_REFUSAL,
  type CloudFolderBinding,
  discoverFolderBranches,
  type FolderBranchDiscovery,
  type FolderPreflight,
  isPlainFolder,
  type LocalBrainAt,
} from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  createGitFixture,
  type GitFixture,
} from '../../../../daemon/src/git-coverage/git-fixture.test-helper.ts';
import type { BrainSetupOutcome } from './brain-credentials.ts';
import {
  type CloudBrain,
  type CloudCall,
  type CloudWorkspace,
  type FolderSyncCloud,
  folderSyncCloud,
} from './folder-sync-cloud.ts';
import { commandWord } from './folder-sync-running.ts';
import { createFolderSyncService, type FolderSyncManager } from './folder-sync-service.ts';
import { createBrainFromFolderHandler } from './host-folder-sync.ts';
import { type PendingFolderBrain, pendingFolderBrains } from './pending-folder-brains.ts';

const ORIGIN = 'https://cloud.example';
const BRAIN_ID = 'a5e2c9d0-4b1f-4c3a-9e8d-7f6a5b4c3d2e';
const BRAIN_URL = `${ORIGIN}/brains/${BRAIN_ID}`;
const answered = <T>(value: T): CloudCall<T> => ({ kind: 'answered', value });

let base: string;
let folder: string;
const unreadable: string[] = [];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'ok-folder-sync-service-'));
  folder = join(base, 'Notes');
  mkdirSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'a.md'), '# A\n');
  writeFileSync(join(folder, 'sub', 'b.md'), '# B\n');
});

afterEach(() => {
  for (const path of unreadable.splice(0)) chmodSync(path, 0o755);
  rmSync(base, { recursive: true, force: true });
});

function state(overrides: Partial<CloudFolderState>): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder,
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1,
    ...overrides,
  };
}

interface Rig {
  readonly created: {
    readonly idempotencyKey: string;
    readonly alias: string;
    readonly name: string;
    readonly workspaceId: string;
  }[];
  readonly binds: string[];
  readonly uploads: string[];
  platform: NodeJS.Platform;
  accountId: string;
  credentialAccount: string;
  cloudReads: number;
  accountRefusal?: Extract<FolderSyncReply, { kind: 'refused' }>;
  creationReads: number;
  bindAnswers: CloudFolderBindResult[];
  afterPass: CloudFolderState;
  preflight: FolderPreflight;
  localBrain: LocalBrainAt;
  folderAnswered: (signal: AbortSignal | undefined) => Promise<boolean>;
  branches: FolderBranchDiscovery | null;
  readonly branchesChosen: (readonly CloudFolderBranchSelection[])[];
  brainHoldsFiles: boolean;
  bindings: CloudFolderBinding[];
  appSignedIn: boolean;
  workspaces: CloudWorkspace[];
  workspaceAnswers: (CloudCall<readonly CloudWorkspace[]> | null)[];
  createAnswers: Awaited<ReturnType<FolderSyncCloud['createBrain']>>[];
  creationAnswers: CloudCall<Pick<CloudBrain, 'status'>>[];
  brainAnswers: CloudCall<CloudBrain>[];
  brain: CloudBrain;
  duringBrainRead: (() => Promise<void>) | null;
  duringWorkspaceRead: (() => Promise<void>) | null;
  duringCreate: (() => void) | null;
  createGate: Promise<void> | null;
  readonly previewed: string[];
  duringPreview: (() => void) | null;
  previewGate: Promise<void> | null;
  previewAnswers: CloudCall<string>[];
  duringBind?: () => void;
  duringLocalBrainCheck?: () => void;
  readonly credentialReads: (string | undefined)[];
  readonly openedFor: string[];
  opening: Promise<BrainSetupOutcome>;
  duringCredential: (() => void) | null;
  credentialGate: Promise<void> | null;
}

const ACME: CloudWorkspace = {
  id: 'ws1',
  alias: 'acme',
  name: 'Acme',
  kind: 'team',
  canCreateBrains: true,
};

const BRAIN: CloudBrain = {
  id: BRAIN_ID,
  name: 'Notes',
  alias: 'notes',
  workspaceId: 'ws1',
  workspaceAlias: 'acme',
  audience: 'team',
  url: `${ORIGIN}/acme/notes/`,
  projectUrl: BRAIN_URL,
  status: 'ready',
};

function rig(now = Date.now, pollMs: (waitedMs: number) => number = () => 1) {
  const listeners = new Set<(event: CloudFolderStateEvent) => void>();
  let current: CloudFolderState | null = null;
  let creating = false;
  const r: Rig = {
    created: [],
    binds: [],
    uploads: [],
    platform: 'linux',
    accountId: 'alice',
    credentialAccount: 'alice',
    cloudReads: 0,
    creationReads: 0,
    bindAnswers: [],
    afterPass: state({}),
    preflight: { ok: true, folder, populated: true },
    localBrain: 'none',
    folderAnswered: async () => true,
    branches: null,
    branchesChosen: [],
    brainHoldsFiles: false,
    bindings: [],
    appSignedIn: false,
    workspaces: [{ id: 'ws1', alias: 'acme', name: 'Acme', kind: 'team', canCreateBrains: true }],
    workspaceAnswers: [],
    createAnswers: [],
    creationAnswers: [],
    brainAnswers: [],
    brain: BRAIN,
    duringBrainRead: null,
    duringWorkspaceRead: null,
    duringCreate: null,
    createGate: null,
    previewed: [],
    duringPreview: null,
    previewGate: null,
    previewAnswers: [],
    credentialReads: [],
    openedFor: [],
    opening: Promise.resolve('ready'),
    duringCredential: null,
    credentialGate: null,
  };
  const manager: FolderSyncManager = {
    folderAnswered: (_folder, asked) => r.folderAnswered(asked),
    localBrainAt: async () => {
      r.duringLocalBrainCheck?.();
      return r.localBrain;
    },
    preflightFolder: async () => r.preflight,
    branchProposal: async () => r.branches?.proposal ?? null,
    bind: async (brainUrl, _name, bound, answers) => {
      r.duringBind?.();
      r.binds.push(`${brainUrl} ${bound}`);
      const scripted = r.bindAnswers.shift();
      if (scripted !== undefined) {
        if (cloudFolderLinked(scripted)) pending.linked(scripted.folder, brainUrl);
        return scripted;
      }
      const asked = { projectUrl: brainUrl, folder: bound ?? folder, projectName: 'Notes' };
      if (!r.brainHoldsFiles && !(await answers?.confirmSeedFolder?.(asked)))
        return { ok: false, reason: 'cancelled', message: 'Folder upload was cancelled.' };
      const found = r.branches;
      if (
        found !== null &&
        !isPlainFolder(found.proposal) &&
        !(
          found.proposal.confirmable &&
          found.proposal.blockers.some((blocker) => blocker.kind === 'detached')
        )
      ) {
        const chosen = await answers?.chooseBranches?.({ ...asked, proposal: found.proposal });
        if (!found.proposal.confirmable)
          return { ok: false, reason: 'branches-blocked', message: 'Git cannot be synced.' };
        if (chosen === null || chosen === undefined)
          return { ok: false, reason: 'cancelled', message: 'The branches were not confirmed.' };
        if (found.problems(chosen).length > 0)
          return { ok: false, reason: 'branch-selection-stale', message: 'Stale branches.' };
        r.branchesChosen.push(chosen);
      }
      if (!r.brainHoldsFiles) r.uploads.push(bound ?? folder);
      pending.linked(folder, brainUrl);
      current = state({ phase: 'syncing', pending: 2 });
      return { ok: true, folder };
    },
    syncPassState: () => current,
    onState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    rescan: async () => {
      current = r.afterPass;
      for (const listener of listeners) listener({ projectUrl: BRAIN_URL, state: current });
      return true;
    },
  };
  const cloud: FolderSyncCloud = {
    origin: ORIGIN,
    get accountId() {
      return r.accountId;
    },
    workspaces: async () => {
      await r.duringWorkspaceRead?.();
      return r.workspaceAnswers.shift() ?? answered(r.workspaces);
    },
    previewAlias: async (workspaceId) => {
      r.previewed.push(workspaceId);
      r.duringPreview?.();
      if (r.previewGate !== null) await r.previewGate;
      return r.previewAnswers.shift() ?? answered('notes');
    },
    createBrain: async (input) => {
      r.created.push({
        idempotencyKey: input.idempotencyKey,
        alias: input.alias,
        name: input.name,
        workspaceId: input.workspaceId,
      });
      r.brain = { ...r.brain, workspaceId: input.workspaceId };
      r.duringCreate?.();
      if (r.createGate !== null) await r.createGate;
      creating = true;
      return r.createAnswers.shift() ?? answered({ brainId: BRAIN_ID });
    },
    brain: async () => {
      await r.duringBrainRead?.();
      if (creating) {
        r.creationReads += 1;
        const creation = r.creationAnswers.shift();
        if (creation?.kind === 'refused') return creation;
        if (creation !== undefined) return answered({ ...r.brain, ...creation.value });
      }
      return r.brainAnswers.shift() ?? answered(r.brain);
    },
  };
  const pending = pendingFolderBrains(join(base, 'host'));
  const start = (store = pending) =>
    createFolderSyncService({
      home: base,
      get platform() {
        return r.platform;
      },
      cliCommand: 'open-knowledge-cloud',
      productName: 'OpenKnowledge Beta',
      hostKind: 'cli',
      appSignedIn: () => r.appSignedIn,
      manager,
      bindings: () => r.bindings,
      syncing: (work) => work(),
      currentPrincipal: () => r.credentialAccount,
      whenBrainOpens: (_brainUrl, accountId) => {
        r.openedFor.push(accountId);
        return r.opening;
      },
      ensureCredential: async (_brainUrl, readAs) => {
        r.credentialReads.push(readAs);
        r.duringCredential?.();
        if (r.credentialGate !== null) await r.credentialGate;
      },
      cloud: async () => {
        r.cloudReads += 1;
        creating = false;
        return r.accountRefusal ?? cloud;
      },
      pending: () => store,
      lockHolder: async () => ({ pid: 4242, lockPath: '/state/locks/notes.lock' }),
      now,
      pollMs,
      quietMs: 0,
    });
  const service = start();
  const restart = () => start(pendingFolderBrains(join(base, 'host')));
  const alreadySynced = (bindings: CloudFolderBinding[]) => {
    r.bindings = bindings;
    current = state({});
  };
  const holdState = (held: CloudFolderState) => {
    current = held;
  };
  return { r, service, pending, alreadySynced, holdState, cloud, restart };
}

function refusedCall(
  code: Extract<CloudCall<never>, { kind: 'refused' }>['code'],
  retryable: boolean,
  sent: 'not-applied' | 'unknown' = 'not-applied',
): Extract<CloudCall<never>, { kind: 'refused' }> {
  return { kind: 'refused', code, message: `refused ${code}`, sent, retryable };
}

const signal = new AbortController().signal;
const create = (uploadConsent: boolean, waitMs = 5_000) =>
  ({ kind: 'create_from_folder', folder, uploadConsent, waitMs }) as const;

test('a folder with files and no upload consent is refused with its size and who will be able to open it, and nothing is made', async () => {
  const { r, service, pending } = rig();
  const uploadTo =
    'a new Cloud brain in the workspace Acme, which everyone in that workspace can open and edit';
  const refusal = await service(create(false), signal);
  expect(refusal).toMatchObject({
    kind: 'refused',
    code: 'upload-consent-required',
    files: 2,
    bytes: 8,
    folder,
    uploadTo,
  });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(
    `The folder has 2 files (8 B). Files that ignore rules or size limits skip stay on this computer, and the others upload to ${uploadTo}. Uploading needs the user's consent`,
  );
  expect(refusal.message).toContain('who can open and who can edit the files');
  expect(r.created).toEqual([]);
  expect(pending.get(folder)).toBeNull();
});

function syncFsSpy(spy: { mockRestore(): void }) {
  onTestFinished(() => {
    spy.mockRestore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
}

test('the consent scan sizes up to 16 files at once and includes the last partial batch', async () => {
  for (let size = 1; size <= 33; size++) {
    writeFileSync(join(folder, `${size}.md`), 'x'.repeat(size));
  }
  const { lstat } = fs;
  let active = 0;
  let peak = 0;
  const stats = vi.spyOn(fs, 'lstat').mockImplementation((...args) => {
    active += 1;
    peak = Math.max(peak, active);
    return lstat(...args).finally(() => {
      active -= 1;
    });
  });
  syncFsSpy(stats);
  const { service } = rig();
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    files: 35,
    bytes: 569,
    countComplete: true,
  });
  expect(peak).toBe(16);
});

test('the consent scan includes the last nested file at the 200,000-entry limit', async () => {
  mkdirSync(join(folder, '.git'));
  writeFileSync(join(folder, 'a.md'), 'past the limit');
  const entries = readdirSync(folder, { withFileTypes: true });
  const ignored = entries.find((entry) => entry.name === '.git');
  const sub = entries.find((entry) => entry.name === 'sub');
  const last = entries.find((entry) => entry.name === 'a.md');
  assert.isDefined(ignored);
  assert.isDefined(sub);
  assert.isDefined(last);
  const reader: { readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]> } = fs;
  const listing = vi
    .spyOn(reader, 'readdir')
    .mockResolvedValueOnce([...Array<Dirent>(199_998).fill(ignored), sub, last]);
  syncFsSpy(listing);
  const { service } = rig();
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    files: 1,
    bytes: 4,
    countComplete: false,
  });
});

test('the consent scan counts a file that vanishes after listing and reports the remaining bytes as a lower bound', async () => {
  const gone = join(folder, 'gone.md');
  writeFileSync(gone, 'removed');
  const { lstat } = fs;
  const stats = vi.spyOn(fs, 'lstat').mockImplementation((path, options) => {
    if (path === gone) rmSync(gone);
    return lstat(path, options);
  });
  syncFsSpy(stats);
  const { service } = rig();
  const refusal = await service(create(false), signal);
  expect(existsSync(gone)).toBe(false);
  expect(refusal).toMatchObject({
    code: 'upload-consent-required',
    files: 3,
    bytes: 8,
    countComplete: false,
  });
});

test('the consent scan skips symlinks, Git metadata and OpenKnowledge configuration folders', async () => {
  for (const name of ['.git', '.ok', '.openknowledge', '.open-knowledge']) {
    mkdirSync(join(folder, name));
    writeFileSync(join(folder, name, 'hidden.md'), 'hidden');
  }
  symlinkSync(join(folder, 'sub'), join(folder, 'linked'), 'junction');
  symlinkSync(join(folder, 'a.md'), join(folder, 'linked.md'));
  const { service } = rig();
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    files: 2,
    bytes: 8,
    countComplete: true,
  });
});

describe('the folder of a local brain', () => {
  test('the upload question of a command names that brain, and after the yes the folder is made into a cloud brain', async () => {
    const { r, service } = rig();
    r.localBrain = { name: 'Field\u001b[2J notes' };
    const question = await service(create(false), signal);
    expect(question).toMatchObject({
      code: 'upload-consent-required',
      files: 2,
      localBrain:
        'The folder is already the local brain “Field\\u001b[2J notes” on this computer. If a cloud brain syncs with it too, two brains write to the same files. To put the local brain online instead, open it in the OpenKnowledge app and choose Move to cloud.',
    });
    if (question.kind !== 'refused') throw new Error('unreachable');
    expect(question.message).toContain(question.localBrain);
    expect(question.message).toContain('tell the user about that local brain, the folder');
    expect(r.created).toEqual([]);

    const { approvalId } = question;
    const made = reportOf(await service({ ...create(true), approvalId }, signal));
    expect(made).toMatchObject({ result: 'synced', created: true });
    expect(made.next).toMatch(
      /^The folder is already the local brain “Field\\u001b\[2J notes” on this computer\. .* stop syncing the folder\. Synced\./,
    );
    expect(made.next).not.toContain('Move to cloud');
  });

  test('the upload question for an existing cloud brain names a brain that is moving, and the yes links the folder', async () => {
    const { r, service } = rig();
    r.localBrain = { name: 'Field notes', movingToCloud: true };
    expect(await service(bind(false), signal)).toMatchObject({
      code: 'upload-consent-required',
      localBrain: expect.stringMatching(
        /“Field notes”.* is moving to the cloud\. .*Wait for the move to finish in the OpenKnowledge app, or stop the move there\.$/,
      ),
    });
    expect(reportOf(await service(bind(true), signal))).toMatchObject({
      result: 'synced',
      next: expect.stringContaining(
        '“Field notes” on this computer, which is moving to the cloud.',
      ),
    });
  });

  test.each(['create_from_folder', 'bind_folder'] as const)(
    '%s warns even when the link needs no upload question',
    async (kind) => {
      const { r, service } = rig();
      r.localBrain = { name: 'Field notes' };
      r.preflight = { ok: true, folder, populated: false };
      r.brainHoldsFiles = true;
      r.duringBind = () => {
        r.localBrain = 'none';
      };
      const request = kind === 'create_from_folder' ? create(false) : bind(false);
      const linked = reportOf(await service(request, signal));
      expect(linked.result).toBe('synced');
      expect(linked.next).toContain('The folder is already the local brain “Field notes”');
      expect(linked.next).toContain('two brains write to the same files');
      expect(linked.next).toContain('Synced.');
    },
  );

  test.each([
    {
      call: 'bind_folder',
      request: () => bind(true),
      reply: { kind: 'refused', code: 'cloud-unavailable', retryable: true },
    },
    {
      call: 'create_from_folder',
      request: () => create(true),
      reply: {
        kind: 'report',
        report: { result: 'created-not-synced', failure: { code: 'cloud-unavailable' } },
      },
    },
  ])(
    '$call links nothing once the caller cancels while the folder is checked for a local brain',
    async ({ request, reply }) => {
      const { r, service } = rig();
      const caller = new AbortController();
      r.duringLocalBrainCheck = () => caller.abort();
      expect(await service(request(), caller.signal)).toMatchObject(reply);
      expect(r.binds).toEqual([]);
    },
  );

  test('a retry of a brain that was made but not linked links the folder without a second question', async () => {
    const { r, service } = rig();
    r.localBrain = { name: 'Field notes' };
    r.bindAnswers = [{ ok: false, reason: 'error', message: 'The folder could not be read.' }];
    const made = reportOf(await service(create(true), signal));
    if (made.result !== 'created-not-synced' || made.retry.op.kind !== 'bind_folder')
      throw new Error('Expected a brain that is not linked');
    expect(reportOf(await service({ ...bind(false), ...made.retry.op }, signal))).toMatchObject({
      result: 'synced',
    });
    expect(r.created).toHaveLength(1);
  });

  test.each<[string, LocalBrainAt]>([
    ['cannot be read', 'unreadable'],
    ['was not checked in time', 'unanswered'],
  ])('a brain that %s leaves the upload question of a command as it was', async (_, localBrain) => {
    const { r, service } = rig();
    r.localBrain = localBrain;
    const question = await service(create(false), signal);
    expect(question).toMatchObject({ code: 'upload-consent-required', files: 2 });
    expect(question).not.toHaveProperty('localBrain');
    if (question.kind !== 'refused') throw new Error('unreachable');
    expect(question.message).not.toContain('local brain');
  });

  test.each<[string, LocalBrainAt, object]>([
    ['is in use', { name: 'Field notes' }, { code: 'inside-brain', retryable: false }],
    ['cannot be read', 'unreadable', { code: 'inside-brain', retryable: false }],
    ['was not checked in time', 'unanswered', { code: 'cloud-unavailable', retryable: true }],
  ])(
    'the app makes no cloud brain from it while the local brain %s, not even after a yes',
    async (_, localBrain, refusal) => {
      const { r, service } = rig();
      r.localBrain = localBrain;
      const app: ControlConnection = {
        id: 1,
        client: 'app',
        topics: new Set(),
        ask: async () => null,
      };
      expect(
        await createBrainFromFolderHandler(service)(
          { folder, name: 'Notes', workspaceId: 'ws1', uploadConsent: true, waitMs: 20_000 },
          app,
          () => undefined,
        ),
      ).toMatchObject({ kind: 'refused', folder, ...refusal });
      expect(r.created).toEqual([]);
    },
  );
});

test('the time a person takes to let the app into a folder does not come off the time for making a brain from it', async () => {
  let clock = 0;
  const { r, service } = rig(() => clock);
  r.folderAnswered = async () => {
    clock += 60_000;
    return true;
  };
  r.creationAnswers = [answered({ status: 'pending' })];

  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(clock).toBe(60_000);
  expect(r.uploads).toEqual([folder]);
});

test('the time a person takes to let the app into a folder does not come off the time for syncing a brain with it', async () => {
  let clock = 0;
  const { r, service } = rig(() => clock);
  r.brain = { ...BRAIN, status: 'pending' };
  r.folderAnswered = async () => {
    clock += 60_000;
    return true;
  };
  const opening = Promise.withResolvers<BrainSetupOutcome>();
  r.opening = opening.promise;

  const answer = service(bind(true), signal);
  await vi.waitFor(() => expect(r.binds).toHaveLength(1));
  opening.resolve('ready');

  expect(reportOf(await answer)).toMatchObject({ result: 'synced' });
});

test('the time Cloud takes to find the brain comes off the time for syncing it with a folder', async () => {
  let clock = 0;
  const { r, service } = rig(() => clock);
  r.brain = { ...BRAIN, status: 'pending' };
  r.duringBrainRead = async () => {
    clock += 60_000;
  };
  r.opening = new Promise(() => undefined);

  expect(reportOf(await service({ ...bind(true), waitMs: 60_000 }, signal))).toMatchObject({
    result: 'syncing',
  });
});

test.each([
  ['making a brain from it', () => create(true)],
  [
    'syncing a brain with it',
    () =>
      ({
        kind: 'bind_folder',
        folder,
        brainId: BRAIN_ID,
        uploadConsent: true,
        waitMs: 5_000,
      }) as const,
  ],
])(
  'a call canceled while a folder waits for an answer makes and syncs nothing: %s',
  async (_, request) => {
    const { r, service } = rig();
    const caller = new AbortController();
    const asked = Promise.withResolvers<AbortSignal | undefined>();
    const folderAnswer = Promise.withResolvers<boolean>();
    r.folderAnswered = (waiting) => {
      asked.resolve(waiting);
      return folderAnswer.promise;
    };

    const answer = service(request(), caller.signal);
    const waiting = await asked.promise;
    caller.abort();
    expect(waiting?.aborted).toBe(true);
    folderAnswer.resolve(false);

    expect(await answer).toMatchObject({
      kind: 'refused',
      code: 'cloud-unavailable',
      retryable: true,
      folder,
    });
    expect(r.created).toEqual([]);
    expect(r.binds).toEqual([]);
  },
);

async function askForUpload(service: ReturnType<typeof rig>['service'], name?: string) {
  const answer = await service({ ...create(false), name }, signal);
  if (answer.kind !== 'refused' || !answer.approvalId)
    throw new Error('Expected an upload question with an approval ID');
  return { ...create(true), name, approvalId: answer.approvalId };
}

test('only the latest question can approve creation, even in the same workspace after restart', async () => {
  const { r, service, restart } = rig();
  const first = await askForUpload(service);
  const latest = await askForUpload(service);
  const reopened = restart();
  expect(await reopened(first, signal)).toMatchObject({ kind: 'refused' });
  expect(r.created).toEqual([]);
  expect(reportOf(await reopened(latest, signal))).toMatchObject({ result: 'synced' });
  expect(await reopened(latest, signal)).toMatchObject({ kind: 'refused' });
  expect(r.created).toHaveLength(1);
  expect(r.uploads).toEqual([folder]);
});

test('an approval cannot move to a different account, workspace, name or alias', async () => {
  const { service, r } = rig();
  const answer = await askForUpload(service);
  r.workspaces = [ACME, BETA];
  for (const change of [
    { name: 'Other' },
    { alias: 'other' },
    { workspaceId: BETA.id },
    { approvalId: 'unknown' },
    { uploadConsent: false },
  ]) {
    expect(await service({ ...answer, ...change }, signal)).toMatchObject({
      kind: 'refused',
      code: 'cloud-brain-required',
      retryable: false,
      approvalExpired: true,
    });
  }
  r.accountId = 'bob';
  expect(await service(answer, signal)).toMatchObject({ kind: 'refused', approvalExpired: true });
  expect(r.created).toEqual([]);
  expect(r.uploads).toEqual([]);
});

test('a fresh question can replace an unconfirmed creation for a different destination', async () => {
  const { service, r } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  await service(create(true), signal);
  const answer = await askForUpload(service, 'Letters');
  expect(reportOf(await service(answer, signal)).result).toBe('synced');
  expect(r.created[1]?.name).toBe('Letters');
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('retiring an older creation leaves the approval for a new destination intact', async () => {
  const { service, r, pending } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  await service({ ...create(true), name: 'Earlier' }, signal);
  const answer = await askForUpload(service, 'Notes');
  pending.drop(folder);
  expect(reportOf(await service(answer, signal)).result).toBe('synced');
  expect(r.uploads).toEqual([folder]);
});

test('a pending creation on another Cloud origin cannot block a new approval', async () => {
  const { service, r, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  const first = pending.get(folder);
  if (!first) throw new Error('Missing pending creation');
  pending.put({ ...first, origin: 'https://other.example.com' });
  const answer = await askForUpload(service);
  expect(reportOf(await service(answer, signal)).result).toBe('synced');
  expect(r.created[1]?.idempotencyKey).not.toBe(first.idempotencyKey);
});

test.each(['Notes', 'Letters'])(
  'a confirmation cannot adopt or erase an intervening creation of %s',
  async (name) => {
    const { service, r, pending } = rig();
    const answer = await askForUpload(service, 'Notes');
    r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
    await service({ ...create(true), name }, signal);
    const reservation = pending.get(folder);
    expect(reservation).toMatchObject({ name, brainId: null });
    expect(await service(answer, signal)).toMatchObject({ approvalExpired: true });
    expect(pending.get(folder)).toEqual(reservation);
    expect(r.created).toHaveLength(1);
    expect(r.uploads).toEqual([]);
  },
);

test('a replacement cannot overwrite a brain confirmed during the workspace lookup', async () => {
  const { service, r, pending } = rig(() => 0);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCreate = () => entered.resolve();
  r.createGate = release.promise;
  r.creationAnswers = [answered({ status: 'pending' })];
  const first = service({ ...create(true, 0), name: 'Notes' }, signal);
  await entered.promise;
  const answer = await askForUpload(service, 'Letters');
  r.duringWorkspaceRead = async () => {
    release.resolve();
    await first;
  };
  expect(await service(answer, signal)).toMatchObject({ approvalExpired: true });
  expect(pending.get(folder)).toMatchObject({ name: 'Notes', brainId: BRAIN_ID });
  expect(r.created).toHaveLength(1);
  expect(r.uploads).toEqual([]);
});

test('when a pending creation disappears during a workspace lookup the question must be refreshed', async () => {
  const { service, r, pending } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  await service(create(true), signal);
  r.duringWorkspaceRead = async () => {
    pending.drop(folder);
  };
  expect(await service(create(false), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    retryable: true,
  });
  r.duringWorkspaceRead = null;
  expect(reportOf(await service(await askForUpload(service), signal)).result).toBe('synced');
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('a pending retry stays on the same approval and cannot restart sync after a link', async () => {
  const { service, r, pending } = rig();
  const answer = await askForUpload(service);
  r.creationAnswers = [answered({ status: 'pending' })];
  const result = reportOf(await service({ ...answer, waitMs: 0 }, signal));
  if (result.result !== 'created-not-synced') throw new Error('Expected a pending brain');
  expect(result.retry.command).toContain(`--op.approvalId ${answer.approvalId}`);
  expect(result.retry.op).toMatchObject({ approvalId: answer.approvalId });
  pending.linked(folder, BRAIN_URL);
  expect(await service(answer, signal)).toMatchObject({ kind: 'refused' });
  expect(r.created).toHaveLength(1);
  expect(r.uploads).toEqual([]);
});

test('the retry returned for a pending brain reuses its approval, even after restart', async () => {
  const { service, r, restart } = rig();
  const answer = await askForUpload(service);
  r.creationAnswers = [answered({ status: 'pending' })];
  const made = reportOf(await service({ ...answer, waitMs: 0 }, signal));
  if (made.result !== 'created-not-synced' || made.retry.op.kind !== 'create_from_folder')
    throw new Error('Expected a pending creation');
  const finished = await restart()({ ...made.retry.op, waitMs: 5000 }, signal);
  expect(reportOf(finished).result).toBe('synced');
  expect(r.created[1]).toEqual(r.created[0]);
  expect(r.uploads).toEqual([folder]);
});

test('when binding fails, the recovery command never turns an approval ID into blanket consent', async () => {
  const { service, r } = rig();
  const answer = await askForUpload(service);
  r.bindAnswers = [{ ok: false, reason: 'error', message: 'Folder temporarily unavailable.' }];
  const made = reportOf(await service(answer, signal));
  if (made.result !== 'created-not-synced') throw new Error('Expected a failed link');
  expect(made.retry.op).toMatchObject({ kind: 'bind_folder', uploadConsent: false });
  expect(made.retry.command).not.toContain('--op.uploadConsent');
  expect(made.failure).not.toHaveProperty('needsApproval');
  expect(reportOf(await service(answer, signal)).result).toBe('synced');
  expect(r.created[1]).toEqual(r.created[0]);
  expect(r.uploads).toEqual([folder]);
});

test.each([
  ['cloud-unavailable', ACCOUNT_CHANGED_REFUSAL.message],
  ['cloud-cli-sign-in-required', 'Sign in to this brain before keeping a local folder.'],
] as const)(
  'a %s account refusal at bind keeps boolean-only consent out of the retry',
  async (code, message) => {
    const { service, r } = rig();
    r.bindAnswers = [{ ok: false, reason: 'unavailable', message }];
    const result = reportOf(await service(create(true), signal));
    expect(result).toMatchObject({
      result: 'created-not-synced',
      brain: { id: BRAIN_ID },
      failure: { code, needsApproval: true },
      retry: { op: { kind: 'bind_folder', uploadConsent: false } },
    });
    if (result.result !== 'created-not-synced') throw new Error('Expected a failed link');
    expect(result.retry.command).not.toContain('--op.uploadConsent');
    expect(r.uploads).toEqual([]);
  },
);

test('an account change at bind commit preserves the brain and asks again on the next attempt', async () => {
  const { service, r } = rig();
  const answer = await askForUpload(service);
  r.bindAnswers = [ACCOUNT_CHANGED_REFUSAL];
  const result = reportOf(await service(answer, signal));
  expect(result).toMatchObject({
    result: 'created-not-synced',
    brain: { id: BRAIN_ID },
    failure: { code: 'cloud-unavailable', needsApproval: true },
    retry: { op: { kind: 'bind_folder', uploadConsent: false } },
  });
  r.credentialAccount = 'bob';
  r.accountId = 'bob';
  const next = await askForUpload(service);
  expect(next.approvalId).not.toBe(answer.approvalId);
  expect(r.created).toHaveLength(1);
  expect(r.uploads).toEqual([]);
});

test('a new question while the alias is chosen invalidates even an explicit destination', async () => {
  const { service, r, pending } = rig();
  const answer = await askForUpload(service);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringPreview = () => entered.resolve();
  r.previewGate = release.promise;
  const creating = service({ ...answer, workspaceId: ACME.id }, signal);
  await entered.promise;
  await askForUpload(service);
  release.resolve();
  expect(await creating).toMatchObject({ kind: 'refused' });
  expect(pending.get(folder)).toBeNull();
  expect(r.created).toEqual([]);
});

test('a definitive creation failure retires the approval with the pending record', async () => {
  const { service, r } = rig();
  const answer = await askForUpload(service);
  r.createAnswers = [refusedCall('alias-taken', false)];
  expect(await service(answer, signal)).toMatchObject({ code: 'alias-taken' });
  expect(await service(answer, signal)).toMatchObject({ kind: 'refused' });
  expect(r.created).toHaveLength(1);
  expect(r.uploads).toEqual([]);
});

test.each([
  ['cloud-sign-in-required', 'Sign in again.', false],
  ['cloud-unavailable', 'Try again shortly.', true],
] as const)(
  'a failed account check after creation preserves %s and drops consent',
  async (code, message, retryable) => {
    const { service, r } = rig();
    const answer = await askForUpload(service);
    r.duringCredential = () => {
      r.accountRefusal = { kind: 'refused', code, message, retryable };
    };
    const result = reportOf(await service(answer, signal));
    expect(result).toMatchObject({
      result: 'created-not-synced',
      brain: { id: BRAIN_ID },
      failure: { code, message, needsApproval: true },
      retry: { brain: BRAIN_ID, op: { kind: 'bind_folder', uploadConsent: false } },
      next: expect.stringContaining(message),
    });
    expect(r.binds).toEqual([]);
    expect(r.uploads).toEqual([]);
  },
);

test.each(['credential', 'account', 'bind'] as const)(
  'a changed %s after creation keeps the brain and requires fresh consent',
  async (when) => {
    const { service, r } = rig();
    const answer = await askForUpload(service);
    if (when === 'credential') r.credentialAccount = 'bob';
    if (when === 'account')
      r.duringCredential = () => {
        r.accountId = 'bob';
      };
    if (when === 'bind')
      r.duringBind = () => {
        r.credentialAccount = 'bob';
      };
    const result = reportOf(await service(answer, signal));
    expect(result).toMatchObject({
      result: 'created-not-synced',
      brain: { id: BRAIN_ID },
      failure: { code: 'upload-consent-required' },
      retry: { op: { uploadConsent: false } },
    });
    if (result.result !== 'created-not-synced') throw new Error('Expected recovery');
    expect(result.retry.command).not.toMatch(/approvalId|uploadConsent/);
    expect(r.binds).toHaveLength(when === 'bind' ? 1 : 0);
    expect(r.uploads).toEqual([]);
  },
);

test('a new question during a replay stops the older call before it resends the creation', async () => {
  const { service, r } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  const answer = await askForUpload(service);
  r.duringBrainRead = async () => {
    r.duringBrainRead = null;
    await askForUpload(service);
  };
  expect(await service(answer, signal)).toMatchObject({ approvalExpired: true });
  expect(r.created).toHaveLength(1);
});

test('a superseded confirmation reports the brain that Cloud just made', async () => {
  const { service, r } = rig();
  const answer = await askForUpload(service);
  r.duringBrainRead = async () => {
    r.duringBrainRead = null;
    await askForUpload(service);
  };
  expect(reportOf(await service(answer, signal))).toMatchObject({
    result: 'created-not-synced',
    brain: { id: BRAIN_ID },
    retry: { op: { uploadConsent: false } },
  });
  expect(r.binds).toEqual([]);
  expect(r.uploads).toEqual([]);
});

test('in a personal workspace the consent answer says only the user will be able to open the files', async () => {
  const { r, service } = rig();
  r.workspaces = [
    { id: 'ws9', alias: 'jane', name: 'Jane', kind: 'personal', canCreateBrains: true },
  ];
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the personal workspace Jane, which only you can open and edit until you invite somebody',
  });
  expect(r.created).toEqual([]);
});

test('in a workspace of a kind this version does not know the consent answer names no audience', async () => {
  const { r, service } = rig();
  r.workspaces = [{ id: 'ws8', alias: 'lab', name: 'Lab', kind: null, canCreateBrains: true }];
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Lab',
  });
  expect(r.created).toEqual([]);
});

test('a folder preflight refuses is refused before Cloud is asked', async () => {
  const { r, service } = rig();
  r.preflight = {
    ok: false,
    reason: 'unsafe-location',
    unsafeLocation: 'home-directory',
    message: 'That is your home folder.',
  };
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'unsafe-location',
    unsafeLocation: 'home-directory',
  });
  expect(r.cloudReads).toBe(0);
});

test.each([
  ['darwin', true],
  ['linux', false],
] as const)(
  'an unreadable folder in Documents names where macOS keeps that permission only on a Mac: %s',
  async (platform, named) => {
    const { r, service } = rig();
    r.platform = platform;
    const documents = join(base, 'Documents', 'notes');
    const unreadable = {
      ok: false,
      reason: 'folder-unreadable',
      message: 'That folder could not be read.',
    } as const;
    r.preflight = unreadable;
    r.bindAnswers = [unreadable];
    const answers = [
      await service({ ...create(true), folder: documents }, signal),
      await service({ ...bind(true), folder: documents }, signal),
    ];
    for (const answer of answers) {
      if (answer.kind !== 'refused') throw new Error('Expected a refusal');
      expect(answer.code).toBe('folder-unreadable');
      expect(answer.message).toContain('That folder could not be read.');
      expect(answer.message.includes('Privacy & Security > Files & Folders')).toBe(named);
    }
  },
);

test.each([
  ['folder-unreadable', { unreadable: true }],
  ['error', {}],
] as const)(
  'a folder refused with %s is marked unreadable only when it could not be read',
  async (reason, mark) => {
    const { r, service } = rig();
    const message = 'ENOSPC: no space left on device';
    const refusal = { ok: false, reason, message } as const;
    const marked = { code: 'folder-unreadable', message, ...mark };
    r.preflight = refusal;
    expect(await service(create(true), signal)).toEqual({
      kind: 'refused',
      retryable: false,
      folder,
      ...marked,
    });
    r.preflight = { ok: true, folder, populated: true };
    r.bindAnswers = [refusal, refusal];
    const made = await service(create(true), signal);
    if (made.kind !== 'report' || made.report.result !== 'created-not-synced')
      throw new Error('Expected a brain without its folder');
    expect(made.report.failure).toEqual(marked);
    expect(await service(bind(true), signal)).toEqual({
      kind: 'refused',
      retryable: false,
      folder,
      code: 'folder-unreadable',
      message,
    });
  },
);

test('with consent, the folder becomes a new brain and the answer waits for a finished pass', async () => {
  const { r, service, pending } = rig();
  const reply = await service(create(true), signal);
  expect(reply).toMatchObject({
    kind: 'report',
    report: {
      result: 'synced',
      created: true,
      brain: { id: BRAIN_ID, qualifiedName: 'acme/notes' },
      folder,
      phase: 'up-to-date',
      pending: 0,
    },
  });
  expect(r.binds).toEqual([`${BRAIN_URL} ${folder}`]);
  expect(pending.get(folder)).toBeNull();
});

test('a brain created but not bound is reported with its retry, and the retry finishes the same brain', async () => {
  const { r, service, pending } = rig();
  r.bindAnswers = [{ ok: false, reason: 'error', message: 'The folder could not be read.' }];
  const first = (await service(create(true), signal)) as Extract<
    FolderSyncReply,
    { kind: 'report' }
  >;
  expect(first.report).toMatchObject({
    result: 'created-not-synced',
    brain: { id: BRAIN_ID },
    failure: { code: 'folder-unreadable' },
    retry: { op: { kind: 'bind_folder', folder, uploadConsent: true } },
  });
  expect((pending.get(folder) as PendingFolderBrain).brainId).toBe(BRAIN_ID);

  const second = await service(create(true), signal);
  expect(second).toMatchObject({ kind: 'report', report: { result: 'synced', created: true } });
  expect(r.created).toHaveLength(2);
  expect(r.created[1]?.idempotencyKey).toBe(r.created[0]?.idempotencyKey);
  expect(pending.get(folder)).toBeNull();
});

test('a folder whose lock another process holds is blocked with that process and lock path', async () => {
  const { r, service } = rig();
  r.afterPass = state({ phase: 'paused', pauseReason: 'locked' });
  expect(await service(create(true, 50), signal)).toMatchObject({
    kind: 'report',
    report: {
      result: 'blocked',
      blocked: { code: 'locked', holderPid: 4242, lockPath: '/state/locks/notes.lock' },
    },
  });
});

test.each([
  ['sync-state-outdated', 'This folder needs a fresh copy from the cloud.'],
  ['sync-state-damaged', "This folder's sync records are damaged."],
] as const)(
  'a folder paused for %s is blocked with what happened, how to go on and where both copies are',
  async (pauseReason, title) => {
    const { r, service } = rig();
    r.afterPass = state({ phase: 'paused', pauseReason, syncStateBackup: '/home/backups/one' });
    const blocked = reportOf(await service(create(true, 50), signal));
    expect(blocked).toMatchObject({ result: 'blocked', blocked: { code: 'needs-attention' } });
    if (blocked.result !== 'blocked') throw new Error('unreachable');
    expect(blocked.blocked.message).toContain(title);
    expect(blocked.blocked.message).toContain(`folder-sync off --brain ${BRAIN_ID}\``);
    expect(blocked.blocked.message).toContain(`brains bind_folder --brain ${BRAIN_ID} --op.folder`);
    expect(blocked.blocked.message).toContain(`Original folder: ${folder}`);
    expect(blocked.blocked.message).toContain('Backup of the sync records: /home/backups/one');
  },
);

test('a pass still working at the deadline answers syncing', async () => {
  const { r, service } = rig();
  r.afterPass = state({ phase: 'syncing', pending: 3 });
  expect(await service(create(true, 50), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'syncing', pending: 3 },
  });
});

test('the app asking for a brain from a folder is answered as soon as the folder is linked, while its first pass is still syncing', async () => {
  const { r, service } = rig();
  r.afterPass = state({ phase: 'syncing', pending: 3 });
  const app: ControlConnection = { id: 1, client: 'app', topics: new Set(), ask: async () => null };
  const askFromApp = createBrainFromFolderHandler(service);

  const reply = await askFromApp(
    { folder, name: 'Notes', workspaceId: 'ws1', uploadConsent: true, waitMs: 20_000 },
    app,
    () => undefined,
  );

  expect(reply).toMatchObject({
    kind: 'report',
    report: {
      result: 'syncing',
      created: true,
      brain: { id: BRAIN_ID, qualifiedName: 'acme/notes' },
      folder,
      phase: 'syncing',
      pending: 2,
    },
  });
  expect(r.binds).toEqual([`${BRAIN_URL} ${folder}`]);
  expect(r.uploads).toEqual([folder]);
});

test('with more than one workspace able to hold it, the brain is not created until one is named, and a workspace that cannot hold it is not offered', async () => {
  const { r, service } = rig();
  r.workspaces.push(
    { id: 'ws2', alias: 'beta', name: 'Beta', kind: 'team', canCreateBrains: true },
    { id: 'ws3', alias: 'gamma', name: 'Gamma', kind: 'team', canCreateBrains: false },
  );
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [
      { id: 'ws1', name: 'Acme' },
      { id: 'ws2', name: 'Beta' },
    ],
  });
  expect(r.created).toEqual([]);
  expect(await service({ ...create(true), workspaceId: 'beta' }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
});

test('when the chosen workspace disappears, the refusal lists the others and the next call must name one before anything is created', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  const lost = await service(create(true), signal);
  r.workspaces.splice(0, r.workspaces.length, {
    id: 'ws2',
    alias: 'beta',
    name: 'Beta',
    kind: 'team',
    canCreateBrains: true,
  });
  expect(lost).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (lost.kind !== 'refused') throw new Error('unreachable');
  expect(lost.message).toContain('Ask the user which workspace to use instead');
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);

  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);

  expect(await service({ ...create(true), workspaceId: 'ws2' }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2']);
});

test('a workspace that disappears while an unanswered creation is replayed keeps that creation, so it is replayed again once the workspace is back', async () => {
  const { r, service, pending } = rig();
  r.createAnswers.push(refusedCall('cloud-unavailable', true, 'unknown'));
  await service(create(true), signal);
  const recorded = pending.get(folder) as PendingFolderBrain;
  expect(recorded).not.toBeNull();

  r.createAnswers.push(refusedCall('workspace-required', false));
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(pending.get(folder)).toEqual(recorded);

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced', created: true },
  });
  expect(r.created.map((entry) => [entry.idempotencyKey, entry.alias])).toEqual([
    [recorded.idempotencyKey, recorded.alias],
    [recorded.idempotencyKey, recorded.alias],
    [recorded.idempotencyKey, recorded.alias],
  ]);
});

test('naming a workspace to see what a populated folder would upload does not let a later unnamed call pick one without a new consent step', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  await service(create(true), signal);
  r.workspaces.splice(0, r.workspaces.length, {
    id: 'ws2',
    alias: 'beta',
    name: 'Beta',
    kind: 'team',
    canCreateBrains: true,
  });
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    kind: 'refused',
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the workspace Beta, which everyone in that workspace can open and edit',
  });
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
});

test('a lost destination keeps its refusal when the workspaces cannot be listed, without the lookup error text', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  r.workspaceAnswers.push(null, refusedCall('cloud-unavailable', true));
  const unlisted = await service(create(true), signal);
  expect(unlisted).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  expect(unlisted).not.toHaveProperty('workspaces');
  if (unlisted.kind !== 'refused') throw new Error('unreachable');
  expect(unlisted.message).toContain('could not be listed right now');
  expect(unlisted.message).not.toContain('refused cloud-unavailable');
});

test('a lost destination with no other workspace able to hold the brain says so instead of asking the user to choose', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  r.workspaceAnswers.push(null, answered([]));
  const none = await service(create(true), signal);
  expect(none).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  expect(none).not.toHaveProperty('workspaces');
  if (none.kind !== 'refused') throw new Error('unreachable');
  expect(none.message).toContain(
    'No other workspace this account belongs to can hold a new brain.',
  );
  expect(none.message).not.toContain('Ask the user which workspace');
});

test('a process the standalone CLI started refuses while the app is signed in', async () => {
  const { r, service } = rig();
  r.appSignedIn = true;
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'app-account-owns-sync' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain('The OpenKnowledge Beta app is signed in on this computer');
  expect(r.cloudReads).toBe(0);
});

test('a sync pass for a folder that is not synced is refused', async () => {
  const { service } = rig();
  expect(
    await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal),
  ).toMatchObject({ kind: 'refused', code: 'not-bound' });
});

test('a sync pass for a synced folder reports the finished pass', async () => {
  const { r, service } = rig();
  r.bindings = [{ projectUrl: BRAIN_URL, folder, principalId: 'p1' }];
  await service(create(true), signal);
  r.afterPass = state({ phase: 'up-to-date', pending: 0 });
  expect(
    await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal),
  ).toMatchObject({ kind: 'report', report: { result: 'synced', created: false } });
});

type Report = Extract<FolderSyncReply, { kind: 'report' }>['report'];

function reportOf(reply: FolderSyncReply): Report {
  if (reply.kind !== 'report') throw new Error(`expected a report, got ${JSON.stringify(reply)}`);
  return reply.report;
}

const bind = (uploadConsent: boolean) =>
  ({ kind: 'bind_folder', folder, brainId: BRAIN_ID, uploadConsent, waitMs: 5_000 }) as const;

test('a blocked Guest bind uses the qualified name without a workspace membership', async () => {
  const { r, service } = rig();
  r.workspaces = [];
  r.afterPass = state({ phase: 'paused', pauseReason: 'folder-missing' });
  const blocked = reportOf(await service(bind(true), signal));
  expect(blocked).toMatchObject({ result: 'blocked', blocked: { code: 'folder-missing' } });
  if (blocked.result !== 'blocked') throw new Error('unreachable');
  expect(blocked.blocked.message).toContain(`folder-sync reconnect --brain acme/notes\`.`);
});

test('a folder that gains files between the check and the bind sends the agent back to ask, and its retry carries no consent', async () => {
  const { r, service } = rig();
  r.preflight = { ok: true, folder, populated: false };
  const created = reportOf(await service(create(false), signal));
  expect(created).toMatchObject({
    result: 'created-not-synced',
    failure: { code: 'upload-consent-required' },
    retry: {
      brain: 'acme/notes',
      op: { kind: 'bind_folder', folder, uploadConsent: false },
    },
  });
  if (created.result !== 'created-not-synced') throw new Error('unreachable');
  expect(created.failure.message).toContain('2 files');
  expect(created.failure.message).toContain(
    'the others upload to the Cloud brain acme/notes, which everyone in its workspace and any Guest Editor can open and edit, and any Guest Viewer can open.',
  );
  expect(created.retry.command).not.toContain('--op.uploadConsent');
  expect(created.next).toMatch(
    /Only if the user agrees, finish by running `[^`]+ --op\.uploadConsent`/,
  );
  expect(r.uploads).toEqual([]);
});

test('a new brain whose folder is linked but could not start syncing is reported as blocked, not as a brain the folder still has to be bound to', async () => {
  const { r, service, pending, alreadySynced } = rig();
  alreadySynced([]);
  r.bindAnswers = [{ ok: false, reason: 'not-started', folder, message: 'spawn EAGAIN' }];
  r.afterPass = state({ phase: 'error', lastError: 'spawn EAGAIN', startRetry: 'waiting' });
  expect(reportOf(await service(create(true), signal))).toMatchObject({
    result: 'blocked',
    created: true,
    folder,
    phase: 'error',
    blocked: { code: 'error', message: expect.stringContaining('folder-sync status') },
  });
  expect(r.binds).toHaveLength(1);
  expect(pending.get(folder)).toBeNull();
});

test('the app asking for a brain from a folder that is linked but could not start syncing is answered at once as blocked, not as syncing', async () => {
  const { r, service, alreadySynced, holdState } = rig();
  alreadySynced([]);
  r.bindAnswers = [{ ok: false, reason: 'not-started', folder, message: 'spawn EAGAIN' }];
  holdState(state({ phase: 'error', lastError: 'spawn EAGAIN', startRetry: 'waiting' }));
  r.afterPass = state({});
  const app: ControlConnection = { id: 1, client: 'app', topics: new Set(), ask: async () => null };

  const reply = await createBrainFromFolderHandler(service)(
    { folder, name: 'Notes', workspaceId: 'ws1', uploadConsent: true, waitMs: 20_000 },
    app,
    () => undefined,
  );

  expect(reply).toMatchObject({
    kind: 'report',
    report: {
      result: 'blocked',
      created: true,
      folder,
      phase: 'error',
      blocked: { code: 'error', message: expect.stringContaining('folder-sync status') },
    },
  });
  expect(r.binds).toHaveLength(1);
});

test('a new brain whose folder sync Cloud refuses to register for an app below its minimum version keeps that brain, asks for the update, and syncs into the same brain after it', async () => {
  const { r, service, pending } = rig();
  r.afterPass = state({
    phase: 'paused',
    safety: {
      bindingId: 'binding-1',
      generation: 4,
      phase: 'paused',
      rescanRequired: false,
      holds: [
        {
          kind: 'protocol-upgrade-required',
          since: 1,
          detail: { cause: 'client-outdated', refusal: 'client-outdated', source: 'folder-sync' },
        },
      ],
    },
  });
  const held = reportOf(await service(create(true), signal));
  expect(held).toMatchObject({
    result: 'blocked',
    created: true,
    brain: { id: BRAIN_ID, qualifiedName: 'acme/notes' },
    blocked: { code: 'needs-attention' },
  });
  if (held.result !== 'blocked') throw new Error('unreachable');
  expect(held.blocked.message).toContain('Update the app');
  expect(held.blocked.message).toContain(
    'The folder stays linked to the Cloud brain acme/notes, so do not make another brain for it',
  );
  expect(held.blocked.message).toContain(
    `\`open-knowledge-cloud brains sync_folder --op.folder ${commandWord(folder)}\``,
  );
  expect(pending.get(folder)).toBeNull();

  r.bindings = [{ projectUrl: BRAIN_URL, folder, principalId: 'p1' }];
  r.afterPass = state({ phase: 'up-to-date', pending: 0 });
  expect(
    await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal),
  ).toMatchObject({ kind: 'report', report: { result: 'synced', brain: { id: BRAIN_ID } } });
  expect(r.created).toHaveLength(1);
  expect(r.uploads).toEqual([folder]);
});

test('a new brain whose folder sync hold names the app version only as a later cause still asks for the update', async () => {
  const { r, service } = rig();
  r.afterPass = state({
    phase: 'paused',
    safety: {
      bindingId: 'binding-1',
      generation: 4,
      phase: 'paused',
      rescanRequired: false,
      holds: [
        {
          kind: 'protocol-upgrade-required',
          since: 1,
          detail: { cause: 'registration', source: 'folder-sync' },
          causes: [
            { since: 1, detail: { cause: 'registration', source: 'folder-sync' } },
            {
              since: 2,
              detail: {
                cause: 'client-outdated',
                refusal: 'client-outdated',
                source: 'folder-sync',
              },
            },
          ],
        },
      ],
    },
  });
  const held = reportOf(await service(create(true), signal));
  if (held.result !== 'blocked') throw new Error('expected a blocked report');
  expect(held.blocked.code).toBe('needs-attention');
  expect(held.blocked.message).toContain('Update the app');
  expect(held.blocked.message).toContain(
    'The folder stays linked to the Cloud brain acme/notes, so do not make another brain for it',
  );
  expect(held.blocked.message).not.toContain('folder-sync status');
});

test('a new brain whose folder sync is held for a reason other than the app version, or whose folder went missing, keeps that step instead of asking for an update', async () => {
  const upgradeHold = (cause: string) => ({
    kind: 'protocol-upgrade-required',
    since: 1,
    detail: { cause, source: 'folder-sync' },
  });
  const safety = (cause: string) => ({
    bindingId: 'binding-1',
    generation: 4,
    phase: 'paused' as const,
    rescanRequired: false,
    holds: [upgradeHold(cause)],
  });

  const batchStatus = rig();
  batchStatus.r.afterPass = state({ phase: 'paused', safety: safety('batch-status') });
  const unknownBatch = reportOf(await batchStatus.service(create(true), signal));
  if (unknownBatch.result !== 'blocked') throw new Error('expected a blocked report');
  expect(unknownBatch.blocked.code).toBe('needs-attention');
  expect(unknownBatch.blocked.message).toContain('folder-sync status');
  expect(unknownBatch.blocked.message).not.toContain('Update the app');

  const missing = rig();
  missing.r.afterPass = state({
    phase: 'paused',
    pauseReason: 'folder-missing',
    safety: safety('client-outdated'),
  });
  const gone = reportOf(await missing.service(create(true), signal));
  if (gone.result !== 'blocked') throw new Error('expected a blocked report');
  expect(gone.blocked.code).toBe('folder-missing');
  expect(gone.blocked.message).toContain('The folder is gone.');
  expect(gone.blocked.message).not.toContain('Update the app');
});

test('binding a folder with files to an empty brain without consent uploads nothing and asks with its size; with consent it uploads', async () => {
  const { r, service } = rig();
  expect(await service(bind(false), signal)).toMatchObject({
    kind: 'refused',
    code: 'upload-consent-required',
    files: 2,
    bytes: 8,
    uploadTo:
      'the Cloud brain acme/notes, which everyone in its workspace and any Guest Editor can open and edit, and any Guest Viewer can open',
  });
  expect(r.uploads).toEqual([]);
  expect(reportOf(await service(bind(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.uploads).toEqual([folder]);
});

test('binding to a brain only the people added to it can open says so in the consent answer', async () => {
  const { r, service } = rig();
  r.brainAnswers = [answered({ ...BRAIN, audience: 'restricted' })];
  expect(await service(bind(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'the Cloud brain acme/notes, which only the people added to it can open, and only its Editors and Owners can edit',
  });
  expect(r.uploads).toEqual([]);
});

test('binding to a brain whose audience this version cannot name names no audience in the consent answer', async () => {
  const { r, service } = rig();
  r.brainAnswers = [answered({ ...BRAIN, audience: null })];
  expect(await service(bind(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'the Cloud brain acme/notes',
  });
  expect(r.uploads).toEqual([]);
});

test('a creation finished by bind_folder leaves no record, so a later create_from_folder makes a new brain', async () => {
  const { r, service, pending } = rig();
  r.bindAnswers = [{ ok: false, reason: 'error', message: 'The folder could not be read.' }];
  const first = reportOf(await service(create(true), signal));
  expect(first.result).toBe('created-not-synced');
  expect(pending.get(folder)).not.toBeNull();
  expect(reportOf(await service(bind(true), signal))).toMatchObject({ result: 'synced' });
  expect(pending.get(folder)).toBeNull();
  await service(create(true), signal);
  expect(r.created).toHaveLength(2);
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('a call that names another brain while one is being made from the folder is refused and makes nothing', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await service(create(true, 0), signal))).toMatchObject({
    result: 'created-not-synced',
    failure: { code: 'brain-not-ready' },
  });
  r.workspaces.push({
    id: 'ws2',
    alias: 'beta',
    name: 'Beta',
    kind: 'team',
    canCreateBrains: true,
  });
  expect(
    await service({ ...create(true), name: 'Elsewhere', workspaceId: 'beta' }, signal),
  ).toMatchObject({ kind: 'refused', code: 'invalid-arguments' });
  expect(r.created).toHaveLength(1);
});

test('the retry a not-ready brain names, and a retry after an unconfirmed create, finish the same brain with the same key', async () => {
  const { r, service } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    retryable: true,
  });
  r.creationAnswers = [answered({ status: 'pending' })];
  const notReady = reportOf(await service(create(true, 0), signal));
  if (notReady.result !== 'created-not-synced') throw new Error('unreachable');
  expect(notReady.failure.code).toBe('brain-not-ready');
  const { kind: _kind, ...replayed } = notReady.retry.op;
  expect(
    reportOf(await service({ ...create(true), ...replayed, kind: 'create_from_folder' }, signal)),
  ).toMatchObject({ result: 'synced', created: true });
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
  expect(r.created).toHaveLength(3);
});

test('a resend Cloud turns away after the brain was made keeps that brain, so the next retry finishes it with the same key', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  const notReady = reportOf(await service(create(true, 0), signal));
  expect(notReady).toMatchObject({ result: 'created-not-synced', brain: { id: BRAIN_ID } });
  r.createAnswers = [refusedCall('cloud-unavailable', true)];
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    retryable: true,
  });
  expect(pending.get(folder)).toMatchObject({ brainId: BRAIN_ID });
  expect(reportOf(await service(create(true), signal))).toMatchObject({
    result: 'synced',
    created: true,
    brain: { id: BRAIN_ID },
  });
  expect(r.created).toHaveLength(3);
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
});

test('a first create Cloud refuses answers with the refusal as Cloud sent it and frees the folder for a fresh create', async () => {
  const { r, service } = rig();
  r.createAnswers = [refusedCall('alias-taken', false)];
  expect(await service(create(true), signal)).toEqual({
    kind: 'refused',
    code: 'alias-taken',
    message: 'refused alias-taken',
    retryable: false,
    folder,
  });
  expect(reportOf(await service(create(true), signal))).toMatchObject({
    result: 'synced',
    created: true,
  });
  expect(r.created).toHaveLength(2);
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('a resend Cloud refuses for good after the brain was made names that brain and the bind_folder route', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.createAnswers = [refusedCall('brain-action-permission', false)];
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({
    kind: 'refused',
    code: 'brain-action-permission',
    retryable: false,
    folder,
  });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(
    `refused brain-action-permission. The brain ${BRAIN_ID}, which an earlier call made from this folder, exists.`,
  );
  expect(refusal.message).toContain(
    `call \`bind_folder\` with brain ${BRAIN_ID}, folder ${folder} and uploadConsent true, or run \`open-knowledge-cloud brains bind_folder --brain ${BRAIN_ID} --op.folder ${commandWord(folder)} --op.uploadConsent\`.`,
  );
  expect(pending.get(folder)).toMatchObject({ brainId: BRAIN_ID });
});

test('the consent answer names the workspace the call asks for, not another one able to hold the brain', async () => {
  const { r, service } = rig();
  r.workspaces.push({
    id: 'ws2',
    alias: 'jane',
    name: 'Jane',
    kind: 'personal',
    canCreateBrains: true,
  });
  expect(await service({ ...create(false), workspaceId: 'jane' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the personal workspace Jane, which only you can open and edit until you invite somebody',
  });
  expect(r.created).toEqual([]);
});

test('after a create whose answer was lost, a resend whose answer cannot be read keeps the key, so the next call finishes the same brain', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('cloud-unavailable', false, 'unknown'),
  ];
  await service(create(true), signal);
  const refusal = await service(create(true), signal);
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(
    'refused cloud-unavailable. Cloud may still have made the brain acme/notes from this folder',
  );
  expect(pending.get(folder)).not.toBeNull();
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
});

test('a resend whose answer cannot be read names the brain that an earlier call made by its ID', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.createAnswers = [refusedCall('cloud-unavailable', false, 'unknown')];
  expect(await service(create(true), signal)).toMatchObject({
    code: 'cloud-unavailable',
    message: `refused cloud-unavailable. The brain ${BRAIN_ID}, which an earlier call made from this folder, exists. The next call resends the same request and finishes it.`,
  });
});

test('a sign-in that ends after the brain was made is answered as a sign-in, offers no bind route and keeps the brain for the next call', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.createAnswers = [refusedCall('cloud-cli-sign-in-required', false)];
  expect(await service(create(true), signal)).toEqual({
    kind: 'refused',
    code: 'cloud-cli-sign-in-required',
    message: 'refused cloud-cli-sign-in-required',
    retryable: false,
    folder,
  });
  expect(pending.get(folder)).toMatchObject({ brainId: BRAIN_ID });
});

test('a resend that finds the brain an earlier call made gone frees the folder for a new one', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.createAnswers = [refusedCall('cloud-brain-required', false)];
  const refusal = await service(create(true), signal);
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.code).toBe('cloud-brain-required');
  expect(refusal.message).toContain(
    `The brain ${BRAIN_ID}, which an earlier call made from this folder, is gone, so the next call makes a new one`,
  );
  expect(refusal.message).not.toContain('bind_folder');
  expect(pending.get(folder)).toBeNull();
});

test('after a create whose answer was lost, a taken alias frees the folder and says no brain was made, so the next call takes a fresh key', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('alias-taken', false),
  ];
  await service(create(true), signal);
  const refusal = await service(create(true), signal);
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.code).toBe('alias-taken');
  expect(refusal.message).toContain('refused alias-taken. No brain was made from this folder.');
  expect(pending.get(folder)).toBeNull();
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.created[2]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('after a create whose answer was lost, a lasting refusal frees the folder and names the brain it may have made, with a bind route that asks before it uploads', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('brain-action-permission', false),
  ];
  await service(create(true), signal);
  const refusal = await service(create(true), signal);
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.code).toBe('brain-action-permission');
  expect(refusal.message).toContain(
    'refused brain-action-permission. An earlier call from this folder may already have made the brain acme/notes',
  );
  expect(refusal.message).toContain(
    `call \`bind_folder\` with brain acme/notes, folder ${folder}, or run \`open-knowledge-cloud brains bind_folder --brain acme/notes --op.folder ${commandWord(folder)}\`; otherwise`,
  );
  expect(pending.get(folder)).toBeNull();
});

test('after a create whose answer was lost, an outdated-app refusal of the resend keeps its key, so the call after the update finishes the same brain', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('client-outdated', false),
  ];
  await service(create(true), signal);
  expect(await service(create(true), signal)).toEqual({
    kind: 'refused',
    code: 'client-outdated',
    message:
      'refused client-outdated. An earlier call from this folder may already have made the brain acme/notes. After the update, call again with the same arguments: that call finishes this brain instead of making another.',
    retryable: false,
    folder,
  });
  expect(pending.get(folder)).not.toBeNull();

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced', created: true, brain: { id: BRAIN_ID } },
  });
  expect(r.created).toHaveLength(3);
  expect(new Set(r.created.map((made) => made.idempotencyKey)).size).toBe(1);
});

test('an outdated-app refusal of a resend after the brain was made names that brain and keeps it for the call after the update', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.createAnswers = [refusedCall('client-outdated', false)];
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'client-outdated', retryable: false });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(
    `The brain ${BRAIN_ID}, which an earlier call made from this folder, exists. After the update, call again`,
  );
  expect(pending.get(folder)).toMatchObject({ brainId: BRAIN_ID });
});

test('a resend Cloud turns away after a create whose answer was lost keeps its key, so the next retry finishes the same brain', async () => {
  const { r, service } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('cloud-unavailable', true),
  ];
  for (let call = 0; call < 2; call += 1)
    expect(await service(create(true), signal)).toMatchObject({
      kind: 'refused',
      code: 'cloud-unavailable',
      retryable: true,
    });
  expect(reportOf(await service(create(true), signal))).toMatchObject({
    result: 'synced',
    created: true,
    brain: { id: BRAIN_ID },
  });
  expect(r.created).toHaveLength(3);
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
});

test('a brain deleted while it was being made ends the wait at once with its own code and frees the folder for a new one', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [refusedCall('cloud-brain-required', false)];
  expect(await service(create(true, 60_000), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-brain-required',
  });
  expect(r.creationReads).toBe(1);
  expect(pending.get(folder)).toBeNull();
});

test('a sign-in that ends while the brain is being made is reported as itself, and a passing outage keeps waiting', async () => {
  const { r, service } = rig();
  r.creationAnswers = [refusedCall('cloud-cli-sign-in-required', false)];
  expect(await service(create(true, 60_000), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-cli-sign-in-required',
  });
  r.creationAnswers = [
    refusedCall('cloud-unavailable', true),
    refusedCall('cloud-unavailable', true),
  ];
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.creationReads).toBe(4);
});

test('a new brain is linked from the one read that finds it ready, by the account that made that read', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.creationReads).toBe(2);
  expect(r.credentialReads).toEqual(['alice']);
});

test('the time between checks of a new brain depends on how long the call has waited for it', async () => {
  let time = 5_000;
  const waited: number[] = [];
  const { r, service } = rig(
    () => time,
    (waitedMs) => {
      waited.push(waitedMs);
      return 1;
    },
  );
  r.creationAnswers = [answered({ status: 'pending' }), answered({ status: 'pending' })];
  r.duringBrainRead = async () => {
    time += 300;
  };
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(waited).toEqual([300, 600]);
});

test('a wait Cloud asks for is not cut short, and one longer than the call hands the brain back', async () => {
  const { r, service } = rig();
  const limited = refusedCall('cloud-unavailable', true);
  r.creationAnswers = [{ ...limited, retryAfterMs: 30_000 }];
  expect(reportOf(await service(create(true), signal))).toMatchObject({
    result: 'created-not-synced',
    failure: { code: 'cloud-unavailable' },
  });
  expect(r.creationReads).toBe(1);
});

test('a brain Cloud holds suspended is read again before the folder uses it', async () => {
  const { r, service } = rig();
  r.brain = { ...BRAIN, status: 'suspended' };
  await service(create(true), signal);
  expect(r.credentialReads).toEqual([undefined]);
});

test('the workspace named by its ID is checked while its free address is looked up', async () => {
  const { r, service } = rig();
  const previewed = Promise.withResolvers<void>();
  r.duringPreview = previewed.resolve;
  r.duringWorkspaceRead = () => previewed.promise;
  expect(reportOf(await service({ ...create(true), workspaceId: 'ws1' }, signal))).toMatchObject({
    result: 'synced',
  });
  expect(r.previewed).toEqual(['ws1']);
});

test('a workspace named by its alias has its free address looked up by its ID', async () => {
  const { r, service } = rig();
  r.previewAnswers = [refusedCall('invalid-arguments', false), answered('notes-2')];
  await service({ ...create(true), workspaceId: 'acme' }, signal);
  expect(r.previewed).toEqual(['acme', 'ws1']);
  expect(r.created).toMatchObject([{ workspaceId: 'ws1', alias: 'notes-2' }]);
});

test('a workspace this account cannot use is refused as that, whatever its address lookup answers', async () => {
  const { r, service } = rig();
  r.previewAnswers = [refusedCall('cloud-unavailable', true)];
  expect(await service({ ...create(true), workspaceId: 'ws-other' }, signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws1', name: 'Acme' }],
  });
  expect(r.created).toEqual([]);
});

describe('a brain Cloud accepted and is still setting up', () => {
  const SETTING_UP: CloudBrain = { ...BRAIN, status: 'pending' };
  const sync = (waitMs = 5_000) => ({ kind: 'sync_folder', target: { folder }, waitMs }) as const;

  function accepting() {
    const made = rig();
    made.r.createAnswers = [answered({ brainId: BRAIN_ID, settingUp: SETTING_UP })];
    return made;
  }

  function linked() {
    const made = rig();
    made.alreadySynced([{ projectUrl: BRAIN_URL, folder, principalId: 'alice' }]);
    made.r.brain = SETTING_UP;
    return made;
  }

  test('has its folder linked at once, for the account that made it, and the app is not kept waiting', async () => {
    const { r, service } = accepting();
    r.opening = new Promise(() => undefined);
    const report = reportOf(await service({ ...create(true), answerOnceLinked: true }, signal));
    expect(report).toMatchObject({
      result: 'syncing',
      created: true,
      brain: { id: BRAIN_ID, qualifiedName: 'acme/notes', url: `${ORIGIN}/acme/notes/` },
    });
    expect(r.binds).toEqual([`${BRAIN_URL} ${folder}`]);
    expect(r.openedFor).toEqual(['alice']);
    expect(r.creationReads).toBe(0);
  });

  test('is waited for by a command, which then reports every file synced', async () => {
    const { r, service } = accepting();
    const opening = Promise.withResolvers<BrainSetupOutcome>();
    r.opening = opening.promise;
    const answer = service(create(true), signal);
    await vi.waitFor(() => expect(r.binds).toHaveLength(1));
    opening.resolve('ready');
    expect(reportOf(await answer)).toMatchObject({ result: 'synced', created: true });
  });

  test('leaves its folder linked, and says what it waits for, when a command runs out of time', async () => {
    const { r, service } = accepting();
    r.opening = new Promise(() => undefined);
    const report = reportOf(await service(create(true, 20), signal));
    expect(report.result).toBe('syncing');
    expect(report.next).toContain('Cloud is still setting up the brain');
    expect(r.binds).toHaveLength(1);
  });

  test('is waited for by the sync_folder call that answer asks for', async () => {
    const { r, service } = linked();
    const opening = Promise.withResolvers<BrainSetupOutcome>();
    r.opening = opening.promise;
    const answer = service(sync(), signal);
    await vi.waitFor(() => expect(r.openedFor).toEqual(['alice']));
    opening.resolve('ready');
    expect(reportOf(await answer)).toMatchObject({ result: 'synced', brain: { id: BRAIN_ID } });
  });

  test('keeps sync_folder answering that it waits, not that the brain is unusable', async () => {
    const { r, service } = linked();
    r.opening = new Promise(() => undefined);
    expect(reportOf(await service(sync(20), signal))).toMatchObject({ result: 'syncing' });
  });

  const CREATION_FAILED = { kind: 'refused', code: 'brain-create-failed', retryable: true };

  test('is reported failed when Cloud could not make it', async () => {
    const { r, service } = accepting();
    r.opening = Promise.resolve('gone');
    expect(await service(create(true), signal)).toMatchObject(CREATION_FAILED);
  });

  test.each(['while it is waited for', 'before the call'])(
    'is not worth another sync_folder or bind_folder once it failed %s',
    async (when) => {
      for (const request of [sync(), bind(true)]) {
        const { r, service } = linked();
        if (when === 'before the call')
          r.brain = { ...BRAIN, status: 'failed', url: null, projectUrl: null };
        else r.opening = Promise.resolve('gone');
        const refusal = await service(request, signal);
        expect(refusal).toMatchObject({ ...CREATION_FAILED, retryable: false });
        expect(refusal).toMatchObject({ message: expect.stringContaining('create_from_folder') });
      }
    },
  );

  test('is reported failed, not unapproved, when that is why its folder could not be linked', async () => {
    const { r, service } = accepting();
    r.opening = Promise.resolve('gone');
    r.bindAnswers = [ACCOUNT_CHANGED_REFUSAL];
    expect(await service(create(true), signal)).toMatchObject(CREATION_FAILED);
    expect(r.binds).toEqual([`${BRAIN_URL} ${folder}`]);
  });

  test('is reported failed, not unapproved, when that ended its sign-in before the folder was linked', async () => {
    const { r, service } = accepting();
    const approved = await askForUpload(service);
    r.opening = Promise.resolve('gone');
    r.duringCreate = () => {
      r.credentialAccount = 'nobody';
    };
    expect(await service(approved, signal)).toMatchObject(CREATION_FAILED);
    expect(r.binds).toEqual([]);
  });

  test('is not linked to a folder that gained files nobody agreed to upload', async () => {
    const { r, service } = accepting();
    r.preflight = { ok: true, folder, populated: false };
    const report = reportOf(await service(create(false), signal));
    expect(report).toMatchObject({
      result: 'created-not-synced',
      failure: { code: 'upload-consent-required' },
    });
    expect(report.next).toContain(
      'which everyone in its workspace and any Guest Editor can open and edit, and any Guest Viewer can open',
    );
    expect(r.uploads).toEqual([]);
  });

  test('is not linked once another account is signed in', async () => {
    const { r, service } = accepting();
    const approved = await askForUpload(service);
    r.duringCreate = () => {
      r.accountId = 'bob';
    };
    expect(reportOf(await service(approved, signal))).toMatchObject({
      result: 'created-not-synced',
      failure: { needsApproval: true },
    });
    expect(r.binds).toEqual([]);
  });
});

describe('confirming an upload', () => {
  async function asked(service: ReturnType<typeof rig>['service']) {
    const answer = await service({ ...create(false), workspaceId: 'ws1' }, signal);
    if (answer.kind !== 'refused' || !answer.approvalId) throw new Error('no question was asked');
    return { ...create(true), workspaceId: 'ws1', approvalId: answer.approvalId };
  }

  test('uses the address found while the question was open, without looking it up again', async () => {
    const { r, service } = rig();
    r.previewAnswers = [answered('notes-2')];
    const confirmed = await asked(service);
    expect(reportOf(await service(confirmed, signal))).toMatchObject({ result: 'synced' });
    expect(r.previewed).toEqual(['ws1']);
    expect(r.created).toMatchObject([{ alias: 'notes-2' }]);
  });

  test('takes another free address when that one was taken meanwhile, as the same creation', async () => {
    const { r, service, pending } = rig();
    r.previewAnswers = [answered('notes'), answered('notes-2')];
    const confirmed = await asked(service);
    r.createAnswers = [refusedCall('alias-taken', false)];
    const recorded: (string | undefined)[] = [];
    r.duringCreate = () => recorded.push(pending.get(folder)?.alias);
    expect(reportOf(await service(confirmed, signal))).toMatchObject({ result: 'synced' });
    expect(recorded).toEqual(['notes', 'notes-2']);
    expect(r.created.map(({ alias }) => alias)).toEqual(['notes', 'notes-2']);
    expect(new Set(r.created.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(1);
  });

  test('checks the workspace while Cloud makes the brain', async () => {
    const { r, service } = rig();
    const confirmed = await asked(service);
    const creating = Promise.withResolvers<void>();
    r.duringCreate = creating.resolve;
    r.duringWorkspaceRead = () => creating.promise;
    expect(reportOf(await service(confirmed, signal))).toMatchObject({ result: 'synced' });
  });

  test('links the last brain the plan allows, which itself brings the workspace to its limit', async () => {
    const { r, service } = rig();
    const confirmed = await asked(service);
    r.workspaces = [ACME_AT_LIMIT];
    expect(reportOf(await service(confirmed, signal))).toMatchObject({ result: 'synced' });
  });

  test('checks the workspace again when Cloud could not be reached the first time', async () => {
    const { r, service } = rig();
    const confirmed = await asked(service);
    r.workspaceAnswers = [refusedCall('cloud-unavailable', true)];
    expect(reportOf(await service(confirmed, signal))).toMatchObject({ result: 'synced' });
  });

  test('links nothing while Cloud cannot say what the workspace is now', async () => {
    const { r, service } = rig();
    const confirmed = await asked(service);
    const unreachable = refusedCall('cloud-unavailable', true);
    r.workspaceAnswers = [unreachable, unreachable];
    expect(reportOf(await service(confirmed, signal))).toMatchObject({
      result: 'created-not-synced',
      failure: { code: 'cloud-unavailable' },
    });
    expect(r.binds).toEqual([]);
  });

  test.each([
    ['others can now open', [{ ...ACME, kind: 'personal' as const }]],
    ['the account can no longer make brains in', [{ ...ACME, canCreateBrains: false }]],
    ['is gone', []],
  ])('links nothing to a workspace that %s', async (_case, workspaces) => {
    const { r, service } = rig();
    const confirmed = await asked(service);
    r.workspaces = workspaces;
    expect(reportOf(await service(confirmed, signal))).toMatchObject({
      result: 'created-not-synced',
      failure: { needsApproval: true },
    });
    expect(r.binds).toEqual([]);
    expect(r.uploads).toEqual([]);
  });
});

let gitFixture: GitFixture | undefined;

afterEach(() => {
  gitFixture?.cleanup();
  gitFixture = undefined;
});

async function gitFolder(
  shape: 'on a branch' | 'on a detached HEAD' | 'with an unreadable HEAD',
): Promise<{ readonly repo: string; readonly found: FolderBranchDiscovery }> {
  gitFixture = createGitFixture('ok-folder-sync-git-');
  const repo = gitFixture.initRepo(gitFixture.path('Notes'), { branch: 'work' });
  if (shape === 'on a detached HEAD') gitFixture.git(repo, ['checkout', '-q', '--detach']);
  if (shape === 'with an unreadable HEAD') writeFileSync(join(repo, '.git', 'HEAD'), 'not a ref\n');
  const found = await discoverFolderBranches(repo, {
    git: { kind: 'available', git: await gitFixture.trustedGit() },
  });
  return { repo, found };
}

test('a folder on a Git branch passes the check and binds with that branch, with no person asked', async () => {
  const { repo, found } = await gitFolder('on a branch');
  const { r, service } = rig();
  r.preflight = { ok: true, folder: repo, populated: true };
  r.branches = found;
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.created).toHaveLength(1);
  expect(r.branchesChosen).toEqual([[{ coverageRoot: '', branchRef: 'refs/heads/work' }]]);
});

test('a folder on a detached HEAD passes the check and binds without a branch choice', async () => {
  const { repo, found } = await gitFolder('on a detached HEAD');
  expect(found.proposal.confirmable).toBe(true);
  const { r, service } = rig();
  r.preflight = { ok: true, folder: repo, populated: true };
  r.branches = found;
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.branchesChosen).toEqual([]);
});

test('a folder whose Git repository cannot be synced as it is is refused before any Cloud brain exists', async () => {
  const { repo, found } = await gitFolder('with an unreadable HEAD');
  expect(found.proposal.confirmable).toBe(false);
  const { r, service } = rig();
  r.preflight = { ok: true, folder: repo, populated: true };
  r.branches = found;
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'git-branches-required' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(`${join(repo, '.git')} could not be checked`);
  expect(refusal.message).toContain('No Cloud brain was created.');
  expect(r.cloudReads).toBe(0);
  expect(r.created).toEqual([]);
});

test.each([
  ['request-access', 'brain-action-permission', false],
  ['project-missing', 'cloud-brain-required', false],
  ['retry', 'cloud-unavailable', true],
  ['reconnect', 'cloud-unavailable', true],
] as const)('a bind Cloud refuses with advice %s answers %s', async (advice, code, retryable) => {
  const { r, service } = rig();
  r.bindAnswers = [{ ok: false, reason: 'error', message: 'Cloud said no.', advice }];
  expect(await service(bind(true), signal)).toMatchObject({ kind: 'refused', code, retryable });
});

test('a bind refused for sign-in answers the sign-in code, and a local read failure answers folder-unreadable', async () => {
  const { r, service } = rig();
  r.bindAnswers = [
    {
      ok: false,
      reason: 'unavailable',
      message: 'Sign in to this brain before keeping a local folder.',
    },
    { ok: false, reason: 'error', message: 'The folder could not be read.' },
  ];
  expect(await service(bind(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-cli-sign-in-required',
  });
  expect(await service(bind(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'folder-unreadable',
  });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder with a subfolder it cannot read still gets the consent answer, counted as a lower bound',
  async () => {
    const locked = join(folder, 'private');
    mkdirSync(locked);
    writeFileSync(join(locked, 'c.md'), '# C\n');
    chmodSync(locked, 0o000);
    unreadable.push(locked);
    const { service } = rig();
    const refusal = await service(create(false), signal);
    expect(refusal).toMatchObject({
      kind: 'refused',
      code: 'upload-consent-required',
      files: 2,
      bytes: 8,
      countComplete: false,
    });
    if (refusal.kind !== 'refused') throw new Error('unreachable');
    expect(refusal.message).toContain('at least 2 files');
  },
);

test('a relative folder on a connection with no folder, and a home folder of another user, are refused as not absolute; ~/ resolves against home', async () => {
  const { service, alreadySynced } = rig();
  for (const named of ['Notes', '~someone/Notes'])
    expect(
      await service({ kind: 'sync_folder', target: { folder: named }, waitMs: 1_000 }, signal),
    ).toMatchObject({ kind: 'refused', code: 'folder-not-absolute' });
  alreadySynced([{ projectUrl: BRAIN_URL, folder, principalId: 'p1' }]);
  expect(
    reportOf(
      await service({ kind: 'sync_folder', target: { folder: '~/Notes' }, waitMs: 1_000 }, signal),
    ),
  ).toMatchObject({ result: 'synced', folder });
});

test('a folder recorded under another letter case is found by its real path where the disk ignores case', async (context) => {
  const recorded = join(base, 'notes');
  if (!existsSync(recorded)) context.skip();
  const { service, alreadySynced } = rig();
  alreadySynced([{ projectUrl: BRAIN_URL, folder: recorded, principalId: 'p1' }]);
  expect(
    reportOf(await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal)),
  ).toMatchObject({ result: 'synced', folder: recorded });
});

test('a sync pass named by brain finds the folder synced with that brain', async () => {
  const { service, alreadySynced } = rig();
  alreadySynced([{ projectUrl: BRAIN_URL, folder, principalId: 'p1' }]);
  expect(
    reportOf(
      await service({ kind: 'sync_folder', target: { brainId: BRAIN_ID }, waitMs: 1_000 }, signal),
    ),
  ).toMatchObject({ result: 'synced', folder });
});

test('a brain deleted after a creation was left unfinished no longer blocks a call that names a new brain', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.brainAnswers = [refusedCall('cloud-brain-required', false)];
  expect(reportOf(await service({ ...create(true), name: 'Elsewhere' }, signal))).toMatchObject({
    result: 'synced',
    created: true,
  });
  expect(r.created.map((sent) => sent.name)).toEqual(['Notes', 'Elsewhere']);
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
  expect(pending.get(folder)).toBeNull();
});

function cloudAnswering(body: unknown, status = 200): FolderSyncCloud {
  return folderSyncCloud({
    origin: ORIGIN,
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async () => Response.json(body, { status }),
  });
}

const FAILED_BRAIN_READ = {
  id: BRAIN_ID,
  kind: 'cloud',
  brainId: BRAIN_ID,
  workspaceId: 'ws1',
  name: 'Notes',
  alias: BRAIN_ID,
  description: '',
  status: 'failed',
  createdAt: '2026-12-05T10:00:00.000Z',
  updatedAt: '2026-12-05T10:10:00.000Z',
  ...brainCapabilities({ kind: 'creation_failed' }),
  lastOpenedAt: null,
  owners: [],
};

test('a creation Cloud reports as failed no longer blocks a brain the call names', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.brainAnswers = [await cloudAnswering(FAILED_BRAIN_READ).brain(BRAIN_ID)];
  expect(reportOf(await service({ ...create(true), name: 'Elsewhere' }, signal))).toMatchObject({
    result: 'synced',
    created: true,
  });
  expect(r.created.map((sent) => sent.name)).toEqual(['Notes', 'Elsewhere']);
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('a call that names no brain does not carry its consent to a new brain after the earlier one failed', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.brainAnswers = [await cloudAnswering(FAILED_BRAIN_READ).brain(BRAIN_ID)];
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'brain-create-failed' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain('call again with its workspaceId, name or alias');
  expect(r.created).toHaveLength(1);
});

test('a resent create Cloud answers with a failed brain ends as failed with its reason, without another read or an upload', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  await service(create(true), signal);
  r.createAnswers = [
    await cloudAnswering(FAILED_BRAIN_READ, 201).createBrain({
      workspaceId: 'ws1',
      name: 'Notes',
      alias: 'notes',
      idempotencyKey: 'k',
    }),
  ];
  const unread = [refusedCall('cloud-unavailable', true)];
  r.creationAnswers = [...unread];
  r.brainAnswers = [...unread];
  const refusal = await service(create(true, 0), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'brain-create-failed' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toBe('Cloud could not create the brain.');
  expect(r.creationAnswers).toHaveLength(1);
  expect(r.brainAnswers).toHaveLength(1);
  expect(r.uploads).toEqual([]);
  expect(pending.get(folder)).toBeNull();
});

test('a delayed create answer leaves alone the record a newer call saved for the same folder', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  await service(create(true), signal);
  const earlier = pending.get(folder);
  if (earlier === null) throw new Error('unreachable');
  const newer = { ...earlier, name: 'Elsewhere', alias: 'elsewhere', idempotencyKey: 'newer-key' };
  for (const answer of [
    answered({ brainId: BRAIN_ID }),
    await cloudAnswering(FAILED_BRAIN_READ, 201).createBrain({
      workspaceId: 'ws1',
      name: 'Notes',
      alias: 'notes',
      idempotencyKey: 'k',
    }),
  ]) {
    pending.put(earlier);
    r.createAnswers = [answer];
    r.duringCreate = () => pending.put(newer);
    r.creationAnswers = [answered({ status: 'failed' })];
    const reply = await service(create(true, 0), signal);
    expect(reply).toMatchObject({ kind: 'refused', code: 'brain-create-failed' });
    if (reply.kind !== 'refused') throw new Error('unreachable');
    expect(reply.message).toBe('Cloud could not create the brain.');
    expect(pending.get(folder)).toEqual(newer);
  }
});

test('a creation whose brain was synced some other way, such as from the app, no longer blocks a new brain', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.bindings = [{ projectUrl: BRAIN_URL, folder: join(base, 'Elsewhere'), principalId: 'p1' }];
  await service({ ...create(true), name: 'Second' }, signal);
  expect(r.created.map((sent) => sent.name)).toEqual(['Notes', 'Second']);
});

test('a create Cloud never confirmed does not block a call that names a new brain, and is not offered for deletion', async () => {
  const { r, service } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  await service(create(true), signal);
  const second = await service({ ...create(true), name: 'Elsewhere' }, signal);
  expect(second).not.toMatchObject({ kind: 'refused' });
  expect(r.created.map((sent) => sent.name)).toEqual(['Notes', 'Elsewhere']);
});

test('a refusal for a brain still being made names a step the agent can take and one only the user can, by the address the brain has now', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.brain = { ...BRAIN, name: 'Field notes', alias: 'field-notes' };
  const refusal = await service({ ...create(true), name: 'Elsewhere' }, signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'invalid-arguments' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain('Call again without name, alias and workspaceId');
  expect(refusal.message).toContain('acme/field-notes, named Field notes.');
  expect(refusal.message).toContain('ask the user to delete acme/field-notes in');
  expect(refusal.message).not.toContain('acme/notes');
});

test('a wait that runs out on Cloud refusals reports the last refusal, not a brain still being prepared', async () => {
  const { r, service } = rig();
  r.creationAnswers = Array.from({ length: 50 }, () => refusedCall('cloud-unavailable', true));
  const report = reportOf(await service(create(true, 0), signal));
  expect(report).toMatchObject({
    result: 'created-not-synced',
    failure: { code: 'cloud-unavailable', message: 'refused cloud-unavailable' },
  });
});

test('an account that changes while the folder is set up asks for a retry, not a sign-in', async () => {
  const { r, service } = rig();
  r.bindAnswers = [{ ok: false, reason: 'unavailable', message: ACCOUNT_CHANGED_REFUSAL.message }];
  expect(await service(bind(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    retryable: true,
  });
});

test('a folder recorded under a link to it is found by its real path on any disk', async () => {
  const linked = join(base, 'Linked');
  symlinkSync(folder, linked);
  const { service, alreadySynced } = rig();
  alreadySynced([{ projectUrl: BRAIN_URL, folder: linked, principalId: 'p1' }]);
  expect(
    reportOf(await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal)),
  ).toMatchObject({ result: 'synced', folder: linked });
});

const BETA: CloudWorkspace = {
  id: 'ws2',
  alias: 'beta',
  name: 'Beta',
  kind: 'team',
  canCreateBrains: true,
};
const GAMMA: CloudWorkspace = {
  id: 'ws3',
  alias: 'gamma',
  name: 'Gamma',
  kind: 'team',
  canCreateBrains: true,
};
const WORKSPACE_GONE = {
  code: 'NOT_FOUND',
  message: 'Not found',
  data: { resource: 'workspace' },
};
const BRAIN_GONE = {
  code: 'NOT_FOUND',
  message: 'Not found',
  data: { resource: 'brain' },
};
const workspaceGoneOnCreate = () =>
  cloudAnswering(WORKSPACE_GONE, 404).createBrain({
    workspaceId: 'ws1',
    name: 'Notes',
    alias: 'notes',
    idempotencyKey: 'synthetic-key',
  });

test('a consented call that names no workspace does not upload to a workspace other than the one the user was asked about', async () => {
  const { r, service } = rig();
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the workspace Acme, which everyone in that workspace can open and edit',
  });
  r.workspaces = [BETA];

  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  if (unnamed.kind !== 'refused') throw new Error('unreachable');
  expect(unnamed.message).toContain('Ask the user which workspace to use');
  expect(r.created).toEqual([]);
  expect(r.uploads).toEqual([]);

  expect(await service({ ...create(true), workspaceId: 'ws2' }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws2']);
});

test('after a restart, a consented call that names no workspace still does not pick another workspace once the chosen one is gone', async () => {
  const { r, service, restart } = rig();
  r.createAnswers.push(await workspaceGoneOnCreate());
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  r.workspaces = [BETA];

  const restarted = restart();
  expect(await restarted(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
  expect(r.uploads).toEqual([]);
});

test('a retry that names no workspace after the brain being made can no longer be read does not make a new brain in another workspace', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await service(create(true, 0), signal))).toMatchObject({
    result: 'created-not-synced',
  });
  r.workspaces = [BETA];
  r.brainAnswers = [await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID)];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
  expect(r.uploads).toEqual([]);
});

test('the printed retry for a brain still being made names the same workspace, name and alias as the structured retry', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  const notReady = reportOf(await service(create(true, 0), signal));
  if (notReady.result !== 'created-not-synced') throw new Error('unreachable');
  expect(notReady.retry.op).toMatchObject({
    kind: 'create_from_folder',
    workspaceId: 'ws1',
    name: 'Notes',
    alias: 'notes',
    uploadConsent: true,
  });
  expect(notReady.retry.command).toBe(
    `open-knowledge-cloud brains create_from_folder --op.folder ${commandWord(folder)} --op.workspaceId ws1 --op.name Notes --op.alias notes --op.uploadConsent`,
  );
});

test('after the user was asked about another workspace, a consented call that names no workspace does not finish an upload an earlier call started elsewhere', async () => {
  const { r, service, pending } = rig();
  r.workspaces = [ACME, BETA];
  r.createAnswers.push(refusedCall('cloud-unavailable', true, 'unknown'));
  await service({ ...create(true), workspaceId: 'ws1' }, signal);
  const recorded = pending.get(folder) as PendingFolderBrain;
  expect(recorded.workspaceId).toBe('ws1');

  r.workspaces = [BETA];
  r.createAnswers.push(await workspaceGoneOnCreate());
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the workspace Beta, which everyone in that workspace can open and edit',
  });
  r.workspaces = [ACME, BETA];

  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (unnamed.kind !== 'refused') throw new Error('unreachable');
  expect(unnamed.message).toContain('Ask the user which workspace to use');
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws1']);
  expect(r.uploads).toEqual([]);
});

test('a creation that failed after the user chose a workspace does not let a later consented call that names no workspace pick another one', async () => {
  const { r, service } = rig();
  r.createAnswers.push(await workspaceGoneOnCreate());
  await service(create(true), signal);
  r.workspaces = [BETA];
  r.creationAnswers = [answered({ status: 'failed' })];
  expect(await service({ ...create(true), workspaceId: 'ws2' }, signal)).toMatchObject({
    kind: 'refused',
    code: 'brain-create-failed',
  });
  r.workspaces = [GAMMA];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws3', name: 'Gamma' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2']);
  expect(r.uploads).toEqual([]);
});

const askedAboutBetaWhileCreatingInAcme = async (
  r: Rig,
  service: ReturnType<typeof rig>['service'],
): Promise<FolderSyncReply> => {
  r.workspaces = [ACME, BETA];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCreate = () => entered.resolve();
  r.createGate = release.promise;
  const first = service({ ...create(true, 0), workspaceId: 'ws1' }, signal);
  await entered.promise;
  r.duringCreate = null;
  r.createGate = null;
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the workspace Beta, which everyone in that workspace can open and edit',
  });
  release.resolve();
  return first;
};

test('a Cloud answer that arrives after the user was asked about another workspace does not let a later consented call that names no workspace finish the earlier upload', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await askedAboutBetaWhileCreatingInAcme(r, service))).toMatchObject({
    result: 'created-not-synced',
  });

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
  expect(r.uploads).toEqual([]);
});

test('after a creation that Cloud accepted late fails, a consented call that names no workspace goes to the workspace the user was last asked about', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'failed' })];
  expect(await askedAboutBetaWhileCreatingInAcme(r, service)).toMatchObject({
    kind: 'refused',
    code: 'brain-create-failed',
  });
  r.workspaces = [BETA];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2']);
});

test('a Cloud refusal that arrives after the user was asked about another workspace does not stop a later consented call from going to that workspace', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  expect(await askedAboutBetaWhileCreatingInAcme(r, service)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  r.workspaces = [BETA];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2']);
});

test('when Cloud already made the brain in one workspace and the user was last asked about another, the refusal names the call that finishes that brain', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await service({ ...create(true, 0), workspaceId: 'ws1' }, signal))).toMatchObject(
    { result: 'created-not-synced' },
  );
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });

  r.brain = { ...BRAIN, name: 'Field notes', alias: 'field-notes' };
  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (unnamed.kind !== 'refused') throw new Error('unreachable');
  expect(unnamed.message).toContain('call again with ws1 as workspaceId');
  expect(unnamed.message).toContain('the brain acme/field-notes, named Field notes, from');
  expect(unnamed.message).toContain('ask the user to delete acme/field-notes in');
  expect(unnamed.message).not.toContain('acme/notes');
  r.brain = BRAIN;

  expect(await service({ ...create(true), workspaceId: 'ws1' }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws1']);
  expect(r.created[1]?.idempotencyKey).toBe(r.created[0]?.idempotencyKey);
  expect(r.uploads).toEqual([folder]);
});

test('a brain Cloud has not described yet is named by its ID when the user was asked about another workspace meanwhile', async () => {
  const { r, service } = rig();
  r.creationAnswers = [refusedCall('cloud-unavailable', true)];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCreate = () => entered.resolve();
  r.createGate = release.promise;
  const first = service(create(true, 0), signal);
  await entered.promise;
  r.workspaces = [ACME, BETA];
  await service({ ...create(false), workspaceId: 'ws2' }, signal);
  release.resolve();

  const refusal = await first;
  expect(refusal).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(`Cloud already made the brain ${BRAIN_ID} from this folder.`);
  expect(refusal.message).toContain(`ask the user to delete ${BRAIN_ID} in`);
  expect(refusal.message).not.toContain('acme/notes');
});

test('the retry for a brain still being made from a folder whose name has surrounding spaces finishes the same brain once its name is read like any caller-supplied name', async () => {
  const { r, service } = rig();
  const spaced = join(base, ' Notes ');
  mkdirSync(spaced);
  writeFileSync(join(spaced, 'a.md'), '# A\n');
  r.preflight = { ok: true, folder: spaced, populated: true };
  r.creationAnswers = [answered({ status: 'pending' })];
  const notReady = reportOf(
    await service({ ...create(true, 0), folder: spaced, workspaceId: 'ws1' }, signal),
  );
  if (notReady.result !== 'created-not-synced') throw new Error('unreachable');
  const { op } = notReady.retry;
  expect(op.kind).toBe('create_from_folder');
  if (op.kind !== 'create_from_folder') throw new Error('Expected a creation retry');

  expect(
    await service({ ...op, name: NameSchema.parse(op.name), waitMs: 5_000 }, signal),
  ).toMatchObject({ kind: 'report', report: { result: 'synced' } });
  expect(new Set(r.created.map((entry) => entry.idempotencyKey)).size).toBe(1);
});

test('a consented call that names no workspace does not create a brain once the user is asked about another workspace while its alias is being chosen', async () => {
  const { r, service } = rig();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringPreview = () => entered.resolve();
  r.previewGate = release.promise;
  const first = service(create(true), signal);
  await entered.promise;
  r.duringPreview = null;
  r.previewGate = null;
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the workspace Beta, which everyone in that workspace can open and edit',
  });
  release.resolve();

  expect(await first).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  expect(r.created).toEqual([]);
  expect(r.uploads).toEqual([]);
});

test('when no workspace can take a new brain, the refusal for a brain Cloud already made elsewhere still names the call that finishes it', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await service({ ...create(true, 0), workspaceId: 'ws1' }, signal))).toMatchObject(
    { result: 'created-not-synced' },
  );
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
  r.workspaces = [
    { ...ACME, canCreateBrains: false },
    { ...BETA, canCreateBrains: false },
  ];

  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (unnamed.kind !== 'refused') throw new Error('unreachable');
  expect(unnamed.message).toContain('call again with ws1 as workspaceId');
  expect(r.uploads).toEqual([]);
});

const ACME_AT_LIMIT: CloudWorkspace = { ...ACME, canCreateBrains: false, atBrainLimit: true };

const JANE: CloudWorkspace = {
  id: 'ws1',
  alias: 'jane',
  name: 'Jane',
  kind: 'personal',
  canCreateBrains: true,
};

test.each<{
  readonly where: string;
  readonly workspace: CloudWorkspace;
  readonly now: Partial<CloudBrain>;
  readonly uploadTo: string;
}>([
  {
    where: 'a team workspace whose last slot it took',
    workspace: ACME_AT_LIMIT,
    now: {},
    uploadTo:
      'the Cloud brain acme/notes, which everyone in its workspace and any Guest Editor can open and edit, and any Guest Viewer can open',
  },
  {
    where: 'a team workspace with room for more',
    workspace: ACME,
    now: {},
    uploadTo:
      'the Cloud brain acme/notes, which everyone in its workspace and any Guest Editor can open and edit, and any Guest Viewer can open',
  },
  {
    where: 'a team workspace, whose address has changed since,',
    workspace: ACME,
    now: { name: 'Journal', alias: 'journal' },
    uploadTo:
      'the Cloud brain acme/journal, which everyone in its workspace and any Guest Editor can open and edit, and any Guest Viewer can open',
  },
  {
    where: 'a personal workspace',
    workspace: JANE,
    now: { audience: 'restricted' },
    uploadTo:
      'the Cloud brain jane/notes, which only the people added to it can open, and only its Editors and Owners can edit',
  },
])(
  'the upload question for a brain already made in $where names that brain, and the upload finishes it',
  async ({ workspace, now, uploadTo }) => {
    const { r, service, pending } = rig();
    const named = { workspaceId: 'ws1', name: 'Trip journal' };
    r.workspaces = [{ ...workspace, canCreateBrains: true, atBrainLimit: false }];
    r.creationAnswers = [answered({ status: 'pending' })];
    expect(reportOf(await service({ ...create(true, 0), ...named }, signal))).toMatchObject({
      result: 'created-not-synced',
    });
    r.workspaces = [workspace, BETA];
    r.brain = { ...BRAIN, ...now };

    expect(await service({ ...create(false), ...named }, signal)).toMatchObject({
      code: 'upload-consent-required',
      files: 2,
      uploadTo,
    });
    expect(r.created).toHaveLength(1);
    expect(r.uploads).toEqual([]);

    expect(reportOf(await service({ ...create(true), ...named }, signal))).toMatchObject({
      result: 'synced',
      brain: { id: BRAIN_ID },
    });
    expect(r.created.map((sent) => [sent.name, sent.alias])).toEqual([
      ['Trip journal', 'notes'],
      ['Trip journal', 'notes'],
    ]);
    expect(r.created[1]?.idempotencyKey).toBe(r.created[0]?.idempotencyKey);
    expect(pending.get(folder)).toBeNull();
  },
);

test.each<{ readonly change: string; readonly brain: CloudBrain }>([
  { change: 'was made private', brain: { ...BRAIN, audience: 'restricted' } },
  { change: 'moved to another workspace', brain: { ...BRAIN, workspaceId: 'ws2' } },
])(
  'an unfinished brain that $change is not offered for upload, and the refusal says how to sync the folder with it',
  async ({ brain }) => {
    const { r, service, pending } = rig();
    r.creationAnswers = [answered({ status: 'pending' })];
    await service({ ...create(true, 0), workspaceId: 'ws1' }, signal);
    r.workspaces = [ACME_AT_LIMIT, BETA];
    r.brainAnswers = [answered(brain)];

    const refusal = await service({ ...create(false), workspaceId: 'ws1' }, signal);

    expect(refusal).toMatchObject({ kind: 'refused', code: 'invalid-arguments', folder });
    if (refusal.kind !== 'refused') throw new Error('unreachable');
    expect(refusal.message).toContain(`bind_folder --brain ${BRAIN_ID} --op.folder`);
    expect(r.uploads).toEqual([]);
    expect(pending.get(folder)).toMatchObject({ brainId: BRAIN_ID });
  },
);

test.each<{ readonly outcome: string; readonly canceled: boolean }>([
  { outcome: 'was canceled', canceled: true },
  { outcome: 'another question overtook', canceled: false },
])(
  'an upload question that $outcome does not decide where a later approval that names no workspace goes',
  async ({ canceled }) => {
    const { r, service } = rig();
    r.creationAnswers = [answered({ status: 'pending' })];
    await service({ ...create(true, 0), workspaceId: 'ws1' }, signal);
    r.workspaces = [ACME_AT_LIMIT, BETA];
    const askAboutBeta = async () =>
      expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
        code: 'upload-consent-required',
        uploadTo:
          'a new Cloud brain in the workspace Beta, which everyone in that workspace can open and edit',
      });
    const caller = new AbortController();
    if (canceled) await askAboutBeta();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    r.duringBrainRead = () => {
      entered.resolve();
      return release.promise;
    };
    const aboutAcme = service({ ...create(false), workspaceId: 'ws1' }, caller.signal);
    await entered.promise;
    r.duringBrainRead = null;
    if (canceled) caller.abort();
    else await askAboutBeta();
    release.resolve();
    const unasked = await aboutAcme;

    expect(await service(create(true), signal)).toMatchObject({
      kind: 'refused',
      code: 'workspace-required',
    });
    expect(unasked).toMatchObject({
      kind: 'refused',
      code: canceled ? 'cloud-unavailable' : 'workspace-required',
    });
    expect(r.created.map((sent) => sent.workspaceId)).toEqual(['ws1']);
    expect(r.uploads).toEqual([]);
  },
);

test.each<{ readonly loss: string; readonly lose: (r: Rig) => Promise<void> | void }>([
  {
    loss: 'Cloud gave up making it',
    lose: async (r) => {
      r.brainAnswers = [await cloudAnswering(FAILED_BRAIN_READ).brain(BRAIN_ID)];
    },
  },
  {
    loss: 'it is gone',
    lose: async (r) => {
      r.brainAnswers = [await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID)];
    },
  },
  {
    loss: 'it syncs with another folder',
    lose: (r) => {
      r.bindings = [{ projectUrl: BRAIN_URL, folder: join(base, 'Elsewhere'), principalId: 'p1' }];
    },
  },
])(
  'an approval to upload to a brain already made from the folder never makes another one after $loss; a brain with another name needs its own approval',
  async ({ lose }) => {
    const { r, service } = rig();
    const named = { workspaceId: 'ws1' };
    const other = { ...named, alias: 'notes-2' };
    r.creationAnswers = [answered({ status: 'pending' })];
    await service({ ...create(true, 0), ...named }, signal);
    expect(await service({ ...create(false), ...named }, signal)).toMatchObject({
      uploadTo:
        'the Cloud brain acme/notes, which everyone in its workspace and any Guest Editor can open and edit, and any Guest Viewer can open',
    });
    await lose(r);

    const refusal = await service({ ...create(true), ...named }, signal);
    expect(refusal).toMatchObject({ kind: 'refused', code: 'cloud-brain-required', folder });
    if (refusal.kind !== 'refused') throw new Error('unreachable');
    expect(refusal.message).toContain('a different name or alias');
    r.bindings = [];
    const gone = await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID);
    r.brainAnswers = [gone];
    expect(await service({ ...create(false), ...named }, signal)).toMatchObject({
      code: 'cloud-brain-required',
    });

    r.brainAnswers = [gone];
    expect(await service({ ...create(false), ...other }, signal)).toMatchObject({
      code: 'upload-consent-required',
      uploadTo:
        'a new Cloud brain in the workspace Acme, which everyone in that workspace can open and edit',
    });
    r.brainAnswers = [gone];
    expect(await service({ ...create(true), ...named }, signal)).toMatchObject({
      code: 'cloud-brain-required',
    });
    expect(r.created).toHaveLength(1);
    expect(r.uploads).toEqual([]);

    r.brainAnswers = [gone];
    expect(reportOf(await service({ ...create(true), ...other }, signal))).toMatchObject({
      result: 'synced',
    });
    expect(r.created.map((sent) => sent.alias)).toEqual(['notes', 'notes-2']);
    expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
  },
);

test('an approval that names no workspace does not reach another one after the brain it was for is gone', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  await service(create(false), signal);
  r.workspaces = [ACME, BETA];
  r.brainAnswers = [await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID)];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-brain-required',
  });
  expect(r.created).toHaveLength(1);
});

test('a late approval for a brain that is gone uploads nothing while the folder is empty or after an empty brain replaced it', async () => {
  const { r, service } = rig();
  const named = { workspaceId: 'ws1' };
  r.creationAnswers = [answered({ status: 'pending' })];
  await service({ ...create(true, 0), ...named }, signal);
  await service({ ...create(false), ...named }, signal);
  const gone = await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID);
  r.preflight = { ok: true, folder, populated: false };
  r.brainAnswers = [gone];
  expect(await service({ ...create(true), ...named }, signal)).toMatchObject({
    code: 'cloud-brain-required',
  });
  expect(r.created).toHaveLength(1);

  const replacement = 'b1c2d3e4-4b1f-4c3a-9e8d-7f6a5b4c3d2e';
  r.brain = { ...BRAIN, id: replacement };
  r.createAnswers = [answered({ brainId: replacement })];
  r.creationAnswers = [answered({ status: 'pending' })];
  r.brainAnswers = [gone];
  expect(reportOf(await service({ ...create(false, 0), ...named }, signal))).toMatchObject({
    result: 'created-not-synced',
    brain: { id: replacement },
  });
  r.preflight = { ok: true, folder, populated: true };

  r.brain = { ...r.brain, name: 'Field notes', alias: 'field-notes' };
  const late = await service({ ...create(true), ...named }, signal);
  expect(late).toMatchObject({ kind: 'refused', code: 'invalid-arguments', folder });
  if (late.kind !== 'refused') throw new Error('unreachable');
  expect(late.message).toContain('made the brain acme/field-notes, named Field notes, from');
  expect(late.message).toContain(`bind_folder --brain ${replacement} --op.folder`);
  expect(late.message).not.toContain('a different name or alias');
  expect(late.message).not.toContain('--op.uploadConsent');
  expect(r.uploads).toEqual([]);
});

test('a late approval for a brain that is gone says to look for the empty brain Cloud may have made since, before making another', async () => {
  const { r, service, pending } = rig();
  const named = { workspaceId: 'ws1' };
  r.creationAnswers = [answered({ status: 'pending' })];
  await service({ ...create(true, 0), ...named }, signal);
  await service({ ...create(false), ...named }, signal);
  r.preflight = { ok: true, folder, populated: false };
  r.brainAnswers = [await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID)];
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  expect(await service({ ...create(false), ...named }, signal)).toMatchObject({
    code: 'cloud-unavailable',
  });
  const unconfirmed = pending.get(folder);
  expect(unconfirmed).toMatchObject({ brainId: null });
  r.preflight = { ok: true, folder, populated: true };

  const late = await service({ ...create(true), ...named }, signal);

  expect(late).toMatchObject({ kind: 'refused', code: 'cloud-brain-required' });
  if (late.kind !== 'refused') throw new Error('unreachable');
  expect(late.message).toContain("List the user's brains first");
  const question = await service({ ...create(false), ...named }, signal);
  expect(question).toMatchObject({
    kind: 'refused',
    code: 'cloud-brain-required',
    message: expect.stringContaining("List the user's brains first"),
  });
  expect(pending.get(folder)).toEqual(unconfirmed);
  expect(r.uploads).toEqual([]);
});

test('a link completed and stopped during credential setup retires the approval before binding', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  await service(create(false), signal);
  r.duringCredential = () => pending.linked(folder, BRAIN_URL);

  const late = await service(create(true), signal);

  expect(late).toMatchObject({ kind: 'refused', code: 'cloud-brain-required' });
  expect(r.binds).toEqual([]);
  expect(r.uploads).toEqual([]);
});

test('a refused empty-folder retry cannot move a pending upload question to a different workspace', async () => {
  const { r, service, restart } = rig();
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: BETA.id }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: expect.stringContaining('Beta'),
  });

  r.preflight = { ok: true, folder, populated: false };
  r.creationAnswers = [answered({ status: 'pending' })];
  const inAcme = { ...create(false, 0), workspaceId: ACME.id };
  expect(reportOf(await service(inAcme, signal))).toMatchObject({ result: 'created-not-synced' });
  r.createAnswers = [refusedCall('workspace-required', false)];
  expect(await service(inAcme, signal)).toMatchObject({ code: 'workspace-required' });

  r.preflight = { ok: true, folder, populated: true };
  const reopened = restart();
  expect(await reopened(create(true), signal)).toMatchObject({ code: 'workspace-required' });
  expect(r.created).toHaveLength(2);
  expect(r.uploads).toEqual([]);
});

test('after an alias conflict elsewhere, a delayed approval with a fresh alias cannot create in the only available workspace', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: BETA.id }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: expect.stringContaining('Beta'),
  });
  r.createAnswers = [refusedCall('alias-taken', false)];
  expect(await service({ ...create(true), workspaceId: ACME.id }, signal)).toMatchObject({
    code: 'alias-taken',
  });

  r.workspaces = [ACME];
  const late = await service({ ...create(true), alias: 'letters' }, signal);

  expect(late).toMatchObject({ code: 'workspace-required' });
  expect(r.created).toHaveLength(1);
  expect(r.uploads).toEqual([]);
});

test('a Settings link cannot redirect an outstanding approval for a new brain to another workspace', async () => {
  const { r, service, pending, restart } = rig();
  expect(await service(create(false), signal)).toMatchObject({ code: 'upload-consent-required' });
  pending.linked(folder, BRAIN_URL);
  r.workspaces = [BETA];

  const reopened = restart();
  expect(await reopened(create(true), signal)).toMatchObject({ code: 'workspace-required' });
  expect(r.created).toEqual([]);
  expect(r.uploads).toEqual([]);
  expect(await reopened(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: expect.stringContaining('Beta'),
  });
  expect(reportOf(await reopened(create(true), signal))).toMatchObject({ result: 'synced' });
});

test('a retired creation cannot advertise an approved retry while Cloud is still preparing the brain', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' }), answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  await service(create(false), signal);
  r.duringCreate = () => pending.linked(folder, BRAIN_URL);

  expect(await service(create(true, 0), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-brain-required',
  });
  expect(r.uploads).toEqual([]);
});

test('a closed upload question does not choose the workspace for a different empty brain', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  await service(create(false), signal);
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });

  r.preflight = { ok: true, folder, populated: false };
  r.workspaces = [BETA];
  r.brainHoldsFiles = true;
  expect(reportOf(await service({ ...create(false), name: 'Letters' }, signal))).toMatchObject({
    result: 'synced',
  });
  expect(r.created.at(-1)?.workspaceId).toBe(BETA.id);
});

test('a late failure names the replacement that took over during creation, with no approval', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' }), answered({ status: 'failed' })];
  await service(create(true, 0), signal);
  await service(create(false), signal);
  const original = pending.get(folder);
  if (!original) throw new Error('missing original');
  const next = {
    ...original,
    idempotencyKey: 'replacement',
    brainId: 'new-brain',
    alias: 'letters',
  };
  r.duringCreate = () => pending.put(next);
  const reply = await service(create(true), signal);
  expect(reply).toMatchObject({
    kind: 'refused',
    code: 'invalid-arguments',
    message: expect.stringContaining('bind_folder --brain new-brain'),
  });
  expect(pending.get(folder)).toEqual(next);
  expect(r.uploads).toEqual([]);
});

test('an account that can read an unfinished brain but cannot replay its creation gets a link without approval', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  await service(create(false), signal);
  r.createAnswers = [refusedCall('brain-create-failed', false)];
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({
    kind: 'refused',
    code: 'invalid-arguments',
    retryable: false,
    message: expect.stringContaining(`bind_folder --brain ${BRAIN_ID}`),
  });
  if (refusal.kind !== 'refused') throw new Error('unexpected approval');
  expect(refusal.message).not.toContain('uploadConsent');
  expect(pending.get(folder)?.brainId).toBe(BRAIN_ID);
  expect(r.uploads).toEqual([]);
});

test('a fresh question for an older unfinished brain protects its audience through the final Cloud read', async () => {
  const { r, service, pending, restart } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  const record = pending.get(folder);
  if (!record) throw new Error('missing original');
  pending.put({ ...record, workspaceKind: undefined });
  expect(await service(create(false), signal)).toMatchObject({ code: 'upload-consent-required' });
  r.brainAnswers = [answered(BRAIN), answered({ ...BRAIN, audience: 'restricted' })];
  expect(await restart()(create(true), signal)).toMatchObject({ code: 'invalid-arguments' });
  expect(r.uploads).toEqual([]);
});

test('once a brain the user was asked about syncs the folder, a second approval of that question makes no other brain after syncing stops', async () => {
  const { r, service } = rig();
  const named = { workspaceId: 'ws1' };
  r.creationAnswers = [answered({ status: 'pending' })];
  await service({ ...create(true, 0), ...named }, signal);
  await service({ ...create(false), ...named }, signal);
  await service({ ...create(false), ...named }, signal);
  expect(reportOf(await service({ ...create(true), ...named }, signal))).toMatchObject({
    result: 'synced',
  });
  expect(r.uploads).toEqual([folder]);

  expect(await service({ ...create(true), ...named }, signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-brain-required',
  });
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
  expect(r.uploads).toEqual([folder]);

  expect(await service({ ...create(false), ...named, alias: 'notes-2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
});

test('a refusal about a brain an earlier account was asked about does not name that brain or its workspace', async () => {
  const { r, service, pending } = rig();
  const named = { workspaceId: 'ws1', name: 'Trip journal', alias: 'trip-journal' };
  r.creationAnswers = [answered({ status: 'pending' }), answered({ status: 'failed' })];
  await service({ ...create(true, 0), ...named }, signal);
  await service({ ...create(false), ...named }, signal);
  await service({ ...create(true), ...named }, signal);
  expect(pending.get(folder)).toBeNull();
  r.workspaces = [BETA];

  const refusal = await service(create(false), signal);

  expect(refusal).toMatchObject({ kind: 'refused', code: 'cloud-brain-required' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain('a different name or alias');
  expect(refusal.message).not.toMatch(/acme|trip.journal/i);
});

test.each<{ readonly when: string; readonly arrange: (r: Rig) => Promise<void> | void }>([
  {
    when: 'as Cloud is asked to finish it',
    arrange: async (r) => {
      const refusal = await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID);
      if (refusal.kind !== 'refused') throw new Error('unreachable');
      r.createAnswers = [refusal];
    },
  },
  {
    when: 'as Cloud is asked to finish it, which Cloud answers as a conflict',
    arrange: async (r) => {
      r.createAnswers = [refusedCall('brain-create-failed', false)];
      r.brainAnswers = [answered(BRAIN), await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID)];
    },
  },
  {
    when: 'while Cloud prepares it',
    arrange: async (r) => {
      const refusal = await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID);
      if (refusal.kind !== 'refused') throw new Error('unreachable');
      r.creationAnswers = [refusal];
    },
  },
])(
  'an approved brain that goes away $when is refused with how to make another, not with a plain retry',
  async ({ arrange }) => {
    const { r, service } = rig();
    r.creationAnswers = [answered({ status: 'pending' })];
    await service(create(true, 0), signal);
    await service(create(false), signal);
    await arrange(r);

    const refusal = await service(create(true), signal);

    expect(refusal).toMatchObject({ code: 'cloud-brain-required', retryable: false });
    if (refusal.kind !== 'refused') throw new Error('unreachable');
    expect(refusal.message).toContain('a different name or alias');
    expect(r.uploads).toEqual([]);
  },
);

test.each<{ readonly when: string; readonly change: string; readonly arrange: (r: Rig) => void }>([
  {
    when: 'before Cloud takes the approved upload',
    change: 'moves',
    arrange: (r) => {
      r.createAnswers = [refusedCall('brain-create-failed', false)];
      r.brainAnswers = [answered(BRAIN), answered({ ...BRAIN, workspaceId: 'ws2' })];
    },
  },
  {
    when: 'after Cloud takes the approved upload',
    change: 'moves',
    arrange: (r) => {
      r.brainAnswers = [answered(BRAIN), answered({ ...BRAIN, workspaceId: 'ws2' })];
    },
  },
  {
    when: 'after Cloud takes the approved upload',
    change: 'changes who can open it',
    arrange: (r) => {
      r.brainAnswers = [answered(BRAIN), answered({ ...BRAIN, audience: 'restricted' })];
    },
  },
])(
  'a brain that $change $when gets no files, and the refusal says how to sync the folder with it',
  async ({ arrange }) => {
    const { r, service } = rig();
    const named = { workspaceId: 'ws1' };
    r.creationAnswers = [answered({ status: 'pending' })];
    await service({ ...create(true, 0), ...named }, signal);
    await service({ ...create(false), ...named }, signal);
    arrange(r);

    const refusal = await service({ ...create(true), ...named }, signal);

    expect(refusal).toMatchObject({ kind: 'refused', code: 'invalid-arguments', folder });
    if (refusal.kind !== 'refused') throw new Error('unreachable');
    expect(refusal.message).toContain(`bind_folder --brain ${BRAIN_ID} --op.folder`);
    expect(refusal.message).not.toContain('uploadConsent');
    expect(r.uploads).toEqual([]);
  },
);

test('a retry of an upload the user approved for a brain already made does not make another once Cloud could not make that brain', async () => {
  const { r, service } = rig();
  const named = { workspaceId: 'ws1' };
  r.creationAnswers = [
    answered({ status: 'pending' }),
    answered({ status: 'pending' }),
    answered({ status: 'failed' }),
  ];
  await service({ ...create(true, 0), ...named }, signal);
  await service({ ...create(false), ...named }, signal);
  expect(reportOf(await service({ ...create(true, 0), ...named }, signal))).toMatchObject({
    result: 'created-not-synced',
  });
  expect(await service({ ...create(true, 0), ...named }, signal)).toMatchObject({
    code: 'cloud-brain-required',
    retryable: false,
  });

  expect(await service({ ...create(true), ...named }, signal)).toMatchObject({
    code: 'cloud-brain-required',
  });
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
  expect(r.uploads).toEqual([]);
});

test('an upload question still reaches the user when an approved upload elsewhere fails while the question is prepared', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringWorkspaceRead = () => {
    entered.resolve();
    return release.promise;
  };
  const aboutBeta = service({ ...create(false), workspaceId: 'ws2' }, signal);
  await entered.promise;
  r.duringWorkspaceRead = null;
  r.createAnswers = [refusedCall('alias-taken', false)];
  expect(await service({ ...create(true), workspaceId: 'ws1' }, signal)).toMatchObject({
    code: 'alias-taken',
  });
  release.resolve();

  expect(await aboutBeta).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the workspace Beta, which everyone in that workspace can open and edit',
  });
  r.workspaces = [BETA];
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.created.map((sent) => sent.workspaceId)).toEqual(['ws1', 'ws2']);
});

test('an upload question canceled while the folder is being counted does not decide where a later approval that names no workspace goes', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
  const caller = new AbortController();
  r.duringWorkspaceRead = async () => {
    setImmediate(() => caller.abort());
  };
  expect(await service({ ...create(false), workspaceId: 'ws1' }, caller.signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
  });
  r.duringWorkspaceRead = null;
  r.workspaces = [ACME];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(r.created).toEqual([]);
});

test.each<{
  readonly from: string;
  readonly workspace?: CloudWorkspace;
  readonly name?: string;
  readonly arrange: (r: Rig) => Promise<void> | void;
  readonly made: number;
}>([
  { from: 'a folder no brain was made from', arrange: () => {}, made: 0 },
  {
    from: 'a folder whose brain goes by another name',
    name: 'Elsewhere',
    arrange: (r) => {
      r.creationAnswers = [answered({ status: 'pending' })];
    },
    made: 1,
  },
  {
    from: 'a folder whose creation Cloud never confirmed',
    arrange: (r) => {
      r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
    },
    made: 1,
  },
  {
    from: 'a folder whose brain Cloud failed to make',
    arrange: async (r) => {
      r.creationAnswers = [answered({ status: 'pending' })];
      r.brainAnswers = [await cloudAnswering(FAILED_BRAIN_READ).brain(BRAIN_ID)];
    },
    made: 1,
  },
  {
    from: 'a folder whose maker lost the right to create brains',
    workspace: { ...ACME, canCreateBrains: false },
    arrange: (r) => {
      r.creationAnswers = [answered({ status: 'pending' })];
    },
    made: 1,
  },
])(
  'a workspace that takes no new brain is refused for $from, and no other full workspace is offered',
  async ({ workspace = ACME_AT_LIMIT, name = 'Notes', arrange, made }) => {
    const { r, service } = rig();
    await arrange(r);
    if (made > 0) await service({ ...create(true, 0), workspaceId: 'ws1' }, signal);
    r.workspaces = [workspace, BETA, { ...GAMMA, canCreateBrains: false, atBrainLimit: true }];

    expect(await service({ ...create(false), workspaceId: 'ws1', name }, signal)).toMatchObject({
      kind: 'refused',
      code: 'workspace-required',
      workspaces: [{ id: 'ws2', name: 'Beta' }],
    });
    expect(r.created).toHaveLength(made);
    expect(r.uploads).toEqual([]);
  },
);

const askedAboutBetaWhileUnnamedCallCreates = async (
  r: Rig,
  service: ReturnType<typeof rig>['service'],
  waitMs: number,
): Promise<FolderSyncReply> => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCreate = () => entered.resolve();
  r.createGate = release.promise;
  const first = service(create(true, waitMs), signal);
  await entered.promise;
  r.duringCreate = null;
  r.createGate = null;
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the workspace Beta, which everyone in that workspace can open and edit',
  });
  release.resolve();
  return first;
};

test('a consented call that names no workspace does not upload once the user is asked about another workspace while Cloud makes its brain', async () => {
  const { r, service } = rig();
  r.brain = { ...BRAIN, name: 'Field notes', alias: 'field-notes' };
  const reply = await askedAboutBetaWhileUnnamedCallCreates(r, service, 5_000);

  expect(reply).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (reply.kind !== 'refused') throw new Error('unreachable');
  expect(reply.message).toContain('call again with ws1 as workspaceId');
  expect(reply.message).toContain('the brain acme/field-notes, named Field notes, from');
  expect(r.uploads).toEqual([]);
});

test('a consented call that names no workspace hands back no consented retry once the user is asked about another workspace while its brain is still being made', async () => {
  const { r, service } = rig();
  r.brain = { ...BRAIN, name: 'Field notes', alias: 'field-notes' };
  r.creationAnswers = [answered({ status: 'pending' })];

  expect(await askedAboutBetaWhileUnnamedCallCreates(r, service, 0)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    message: expect.stringContaining('ask the user to delete acme/field-notes in'),
  });
  expect(r.uploads).toEqual([]);
});

test('a consented call that names no workspace does not upload once the user is asked about another workspace while it waits to sync the new brain', async () => {
  const { r, service } = rig();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCredential = () => entered.resolve();
  r.credentialGate = release.promise;
  const first = service(create(true), signal);
  await entered.promise;
  r.duringCredential = null;
  r.credentialGate = null;
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
  release.resolve();

  const reply = await first;
  expect(r.uploads).toEqual([]);
  if (reply.kind === 'report' && reply.report.result === 'created-not-synced')
    expect(reply.report.retry.op.uploadConsent).toBe(false);
  else expect(reply).toMatchObject({ kind: 'refused' });
});

test('a consented call that names a workspace does not replace the workspace the user was asked about while it was preparing the brain', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  r.creationAnswers = [answered({ status: 'pending' })];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringPreview = () => entered.resolve();
  r.previewGate = release.promise;
  const named = service({ ...create(true, 0), workspaceId: 'ws2' }, signal);
  await entered.promise;
  r.duringPreview = null;
  r.previewGate = null;
  expect(await service({ ...create(false), workspaceId: 'ws1' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the workspace Acme, which everyone in that workspace can open and edit',
  });
  release.resolve();
  expect(reportOf(await named)).toMatchObject({ result: 'created-not-synced' });

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws2']);
  expect(r.uploads).toEqual([]);
});

test('a first consented call that names no workspace goes on when the user is asked about the same workspace while its alias is being chosen', async () => {
  const { r, service } = rig();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringPreview = () => entered.resolve();
  r.previewGate = release.promise;
  const first = service(create(true), signal);
  await entered.promise;
  r.duringPreview = null;
  r.previewGate = null;
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo:
      'a new Cloud brain in the workspace Acme, which everyone in that workspace can open and edit',
  });
  release.resolve();

  expect(await first).toMatchObject({ kind: 'report', report: { result: 'synced' } });
  expect(r.uploads).toEqual([folder]);
});

test('a late refusal for a named workspace does not overwrite the workspace the user was asked about again in the meantime', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: 'ws1' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringPreview = () => entered.resolve();
  r.previewGate = release.promise;
  r.previewAnswers = [answered('notes'), refusedCall('workspace-required', false)];
  const named = service({ ...create(true), workspaceId: 'ws2' }, signal);
  await entered.promise;
  r.duringPreview = null;
  r.previewGate = null;
  expect(await service({ ...create(false), workspaceId: 'ws1' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
  release.resolve();
  expect(await named).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  r.workspaces = [ACME];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
});

test('a late refusal for an earlier creation keeps the pending creation a newer call started for the same folder', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCreate = () => entered.resolve();
  r.createGate = release.promise;
  r.createAnswers = [answered({ brainId: BRAIN_ID }), refusedCall('cloud-unavailable', true)];
  r.creationAnswers = [answered({ status: 'pending' })];
  const first = service({ ...create(true, 0), workspaceId: 'ws1' }, signal);
  await entered.promise;
  r.duringCreate = null;
  r.createGate = null;
  const newer = reportOf(await service({ ...create(true, 0), workspaceId: 'ws2' }, signal));
  if (newer.result !== 'created-not-synced') throw new Error('unreachable');
  release.resolve();
  expect(await first).toMatchObject({ kind: 'refused', code: 'cloud-unavailable' });

  const { op } = newer.retry;
  if (op.kind !== 'create_from_folder') throw new Error('Expected a creation retry');
  expect(await service({ ...op, waitMs: 5_000 }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2', 'ws2']);
  expect(r.created[2]?.idempotencyKey).toBe(r.created[1]?.idempotencyKey);
});
