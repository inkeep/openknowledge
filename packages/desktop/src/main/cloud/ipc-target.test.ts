import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { brainKey } from '@inkeep/openknowledge-core/names';
import { expect, test, vi } from 'vitest';
import type { CloudDispatchRequest } from '../../shared/ipc-channels.ts';
import type { AppWindowId } from '../app-windows/registry.ts';
import { accountIdFor } from '../endpoint-client/account-read.ts';
import {
  ACCOUNT,
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
} from '../landing/references.test-helper.ts';
import { cloudIpcTestDeps } from './ipc.test-helper.ts';
import type { CloudIpcDeps } from './ipc.ts';
import { createShownCloudWindows } from './shown-cloud-windows.ts';

const handlers = new Map<string, (event: unknown, request: CloudDispatchRequest) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: handlers.set.bind(handlers),
    removeHandler: handlers.delete.bind(handlers),
  },
}));

const { registerCloudIpc } = await import('./ipc.ts');
const brainUrl = cloudBrainBaseUrl(CLOUD_SERVER, cloudBrainRef(1).brainId);

function registerWindows({ keptChatHost }: { readonly keptChatHost?: string } = {}) {
  const targets: string[] = [];
  const shown = createShownCloudWindows({
    windowByContents(id) {
      return { id: id as AppWindowId, kind: 'main' };
    },
    view: (id) => ({ kind: 'brain', brain: cloudBrainRef(id), name: 'Notes' }),
    noteBrain: () => undefined,
    showing: () => [],
  });
  const record = (url: string) => {
    targets.push(url);
    return null;
  };
  const changeFolder = async (url: string) => {
    record(url);
    return { ok: true, folder: '/chosen' } as const;
  };
  const bindings: Partial<CloudIpcDeps['folderBindings']> = {
    preflightFolder: async (folder) => ({ ok: true, folder, populated: false }),
    bind: changeFolder,
    change: changeFolder,
    turnOff: changeFolder,
    remove: changeFolder,
    getState: record,
    ...Object.fromEntries(
      (
        [
          'suggestFolder',
          'openFolder',
          'retryDoc',
          'recheckUpload',
          'repairDoc',
          'resolveDoc',
          'conflictContent',
          'history',
          'repairFolder',
          'retryFolder',
          'markSeen',
          'dismissActivity',
          'safetyStatus',
          'reconnectRoot',
          'confirmRootReplacement',
          'reenableFolder',
          'retiredFolders',
          'gitCoverage',
          'confirmGitCoverage',
          'reviewStatus',
          'reviewPage',
          'reviewRefresh',
          'reviewKeepPaused',
          'reviewResume',
          'reviewApprove',
          'reviewReject',
          'reviewItemContent',
          'stageConflictChoice',
          'unstageConflictChoice',
        ] as const satisfies readonly (keyof CloudIpcDeps['folderBindings'])[]
      ).map((key) => [key, record]),
    ),
  };
  const deps = cloudIpcTestDeps(CLOUD_SERVER, {
    shownCloudBrain: shown.brain,
    heldChatOf: (_event, host) => (host === keptChatHost ? { account: ACCOUNT.accountId } : null),
    signedInAccountOn: (url) =>
      accountIdFor(
        { status: 'signed-in', accountId: ACCOUNT.accountId, cloudOrigin: CLOUD_SERVER },
        url,
      ),
    folderBindings: bindings,
    convert: {
      release: async (url) => {
        record(url);
        return { ok: true, folder: null };
      },
    } as CloudIpcDeps['convert'],
    agentsCatalog: async () => null,
    agentsOpenPlace: async () => null,
    agentsChatList: () => null,
  });
  const teardown = registerCloudIpc({ cloudWindowSpec: shown.spec }, deps);
  const dispatch = async (request: CloudDispatchRequest) => {
    const handler = handlers.get('ok:cloud:dispatch');
    if (!handler) throw new Error('Missing dispatch');
    const mainFrame = { frameTreeNodeId: 1 };
    return await handler({ sender: { id: 1, mainFrame }, senderFrame: mainFrame }, request);
  };
  return { dispatch, targets, teardown };
}

const binding = { bindingId: 'binding-1', generation: 4 };
const review = { ...binding, reviewId: 'review-1', revision: 'f'.repeat(64) };
const conflict = { ...binding, conflictId: 'notes/plan' };
const exactSetup = [
  { kind: 'suggest-folder', brainUrl },
  { kind: 'bind-folder', brainUrl, folder: '/chosen' },
] as const satisfies readonly CloudDispatchRequest[];
const commands = [
  { kind: 'open-folder', brainUrl },
  { kind: 'get-folder-state', brainUrl },
  { kind: 'folder-retry-doc', brainUrl, path: 'plan.md' },
  { kind: 'folder-recheck-upload', brainUrl, path: 'plan.md' },
  { kind: 'folder-repair-doc', brainUrl, path: 'plan.md' },
  { kind: 'folder-resolve-doc', brainUrl, path: 'plan.md', resolution: { strategy: 'mine' } },
  { kind: 'folder-conflict-content', brainUrl, path: 'plan.md' },
  { kind: 'folder-history', brainUrl },
  { kind: 'folder-repair', brainUrl },
  { kind: 'folder-retry', brainUrl },
  { kind: 'folder-change', brainUrl },
  { kind: 'folder-mark-seen', brainUrl },
  { kind: 'convert-release', brainUrl },
] as const satisfies readonly CloudDispatchRequest[];
const validated = [
  { kind: 'unbind-folder', brainUrl },
  { kind: 'folder-remove', brainUrl, confirmedFolder: '/chosen' },
  { kind: 'folder-dismiss-activity', brainUrl, rowId: 'a7' },
  { kind: 'folder-safety-status', brainUrl },
  { kind: 'folder-reconnect', brainUrl, ...binding },
  { kind: 'folder-confirm-replacement', brainUrl, ...binding },
  { kind: 'folder-reenable', brainUrl, ...binding },
  { kind: 'folder-retired', brainUrl },
  { kind: 'folder-git-coverage', brainUrl },
  {
    kind: 'folder-confirm-branches',
    brainUrl,
    ...binding,
    coverageRevision: 'e'.repeat(64),
    selections: [],
  },
  { kind: 'folder-review-status', brainUrl, ...binding },
  { kind: 'folder-review-page', brainUrl, ...binding, cursor: null },
  { kind: 'folder-review-refresh', brainUrl, ...binding },
  { kind: 'folder-review-keep-paused', brainUrl, ...binding },
  { kind: 'folder-review-resume', brainUrl, ...review },
  { kind: 'folder-review-approve', brainUrl, ...review },
  { kind: 'folder-review-reject', brainUrl, ...review },
  { kind: 'folder-review-item', brainUrl, ...review, itemKey: 'op-1' },
  { kind: 'folder-stage-choice', brainUrl, ...conflict, conflictRevision: 'r3', strategy: 'mine' },
  { kind: 'folder-unstage-choice', brainUrl, ...conflict },
] as const satisfies readonly CloudDispatchRequest[];

for (const request of [...exactSetup, ...commands, ...validated]) {
  test(`${request.kind} refuses a blank brain address`, async ({ onTestFinished }) => {
    const rig = registerWindows();
    onTestFinished(rig.teardown);
    await rig.dispatch(request);
    expect(rig.targets).toEqual([brainUrl]);

    const answer = rig.dispatch({ ...request, brainUrl: '  ' });
    const { kind } = request;
    if (kind === 'folder-retired') {
      await expect(answer).resolves.toEqual({ kind, result: [] });
    } else if (kind === 'folder-dismiss-activity') {
      await expect(answer).rejects.toThrow('That folder sync request is not valid.');
    } else if (kind === 'folder-remove' || kind === 'unbind-folder') {
      await expect(answer).resolves.toMatchObject({ kind, result: { ok: false, reason: 'error' } });
    } else if (validated.some((entry) => entry.kind === kind)) {
      await expect(answer).resolves.toMatchObject({
        kind,
        result: { ok: false, reason: 'invalid-request' },
      });
    } else {
      await expect(answer).rejects.toThrow('only access');
    }
    expect(rig.targets).toEqual([brainUrl]);
  });
}

for (const request of [...commands, ...validated]) {
  test(`${request.kind} forwards the trimmed brain address`, async ({ onTestFinished }) => {
    const rig = registerWindows();
    onTestFinished(rig.teardown);
    await rig.dispatch({ ...request, brainUrl: `  ${brainUrl}  ` });
    expect(rig.targets).toEqual([brainUrl]);
  });
}

test('a brain the window only keeps a chat for answers its folder state and refuses every other folder request', async ({
  onTestFinished,
}) => {
  const kept = cloudBrain(2);
  const keptUrl = cloudBrainBaseUrl(CLOUD_SERVER, kept.brainId);
  const rig = registerWindows({ keptChatHost: brainKey(kept) });
  onTestFinished(rig.teardown);
  const answered: string[] = [];
  for (const request of [...exactSetup, ...commands, ...validated]) {
    await rig.dispatch({ ...request, brainUrl: keptUrl }).then(
      () => answered.push(request.kind),
      (error: unknown) =>
        expect(error).toMatchObject({
          message: "Folder sync actions can only access this window's brain.",
        }),
    );
  }
  expect(answered).toEqual(['get-folder-state']);
  expect(rig.targets).toEqual([keptUrl]);
});

test('the agent catalog needs no brain address', async ({ onTestFinished }) => {
  const rig = registerWindows();
  onTestFinished(rig.teardown);
  await expect(rig.dispatch({ kind: 'agents-catalog' })).resolves.toEqual({
    kind: 'agents-catalog',
    result: null,
  });
});
