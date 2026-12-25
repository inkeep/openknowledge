import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { shellWindowOf } from '@/cloud-web/desktop-window/start-desktop-window';
import { windowBridge } from '@/cloud-web/desktop-window/window-bridge';
import { _resetAppliedWindowView, appliedWindowView } from './applied-window-report';
import { _resetCloudFolderState, getCloudFolderState } from './cloud-folder-state';
import {
  cloudBrainAnswer,
  cloudWorkspaceListAnswer,
} from './data/clients/cloud-answers.test-helper';
import type { LocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from './data/query-client';
import { answerAsAnEmptyCloudBrain } from './desktop-cloud-host.test-helper';

const WORKSPACE = { workspaceId: 'ws_acme', alias: 'acme' };

function brain(id: string, alias: string) {
  const brainId = parseCloudBrainId(id) ?? expect.unreachable('the brain id parses');
  const listed = {
    ...cloudBrainAnswer({ brainId, workspaceId: WORKSPACE.workspaceId, alias }),
    workspaceAlias: WORKSPACE.alias,
  };
  return { brainId, alias, listed };
}

const PLANS = brain('0195ca00-0000-7000-8000-000000000001', 'plans');
const ATLAS = brain('0195ca00-0000-7000-8000-000000000002', 'atlas');

function folderOf({ brainId, alias }: typeof PLANS): CloudFolderState {
  return {
    projectUrl: cloudBrainBaseUrl(DESKTOP_CLOUD_SERVER, brainId),
    folder: `/Users/ada/${alias}`,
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
    updatedAt: 0,
  };
}

function cloudUrlOf(view: WindowView): string | null {
  return view.kind === 'brain' && view.brain.host === 'cloud'
    ? cloudBrainBaseUrl(view.brain.account.server, view.brain.brainId)
    : null;
}

function answerTwoCloudBrains(endpoint: LocalEndpointStandIn): void {
  answerDesktopAccount(endpoint, () => true);
  endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
  endpoint.answerLocal('device.skills.list', () => ({
    items: [],
    etag: null,
    hostAliases: {},
    nextCursor: null,
  }));
  const workspaces = cloudWorkspaceListAnswer([WORKSPACE]);
  endpoint.answerCloud('workspaces.list', () => workspaces);
  endpoint.answerCloud('workspaces.get', () => Response.json(workspaces.items[0]));
  const brains = () => Response.json({ items: [PLANS.listed, ATLAS.listed], nextCursor: null });
  endpoint.answerCloud('brains.list', brains);
  endpoint.answerCloud('workspaces.brains.list', brains);
  const asked = (request: Request) =>
    request.url.includes(ATLAS.brainId) || request.url.includes('/atlas') ? ATLAS : PLANS;
  endpoint.answerCloud('brains.get', (request) => Response.json(asked(request).listed));
  endpoint.answerCloud('workspaces.brains.get', (request) => Response.json(asked(request).listed));
  endpoint.answerCloud('me.settings.get', () => endpoint.stateAnswer('cloud_unreachable'));
  endpoint.answerCloud('me.brains.markOpened', (request) => ({
    brainId: asked(request).brainId,
    lastOpenedAt: '2026-01-01T00:00:00.000Z',
  }));
  endpoint.answerCloud('brains.server.get', () => ({
    serverInstanceId: 'test-server',
    runtimeVersion: '0.0.0-unknown',
    protocolVersion: 1,
    serves: {
      history: false,
      comments: false,
      search: false,
      uploads: false,
      trash: false,
      deleteUndo: false,
      linkGraph: false,
      agentThreads: false,
      skillMoves: false,
    },
    uploadLimits: null,
    trashRetentionDays: null,
    collaborationKeepAlive: null,
    editorOpenByteLimit: null,
  }));
  vi.stubGlobal('WebSocket', endpoint.inputs.relaySocket);
  endpoint.answerRelay((relay) => relay.join());
  answerAsAnEmptyCloudBrain(endpoint);
}

afterEach(() => {
  cleanup();
  _resetCloudFolderState();
  _resetAppliedWindowView();
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('asks for the folder only once the window report naming its brain is applied, on first open and again on return', async () => {
  let plansFolder = folderOf(PLANS);
  const atlasFolder = folderOf(ATLAS);
  const firstReport = Promise.withResolvers<'apply' | 'cancel'>();
  const returningReport = Promise.withResolvers<'apply' | 'cancel'>();
  const onFolderState = vi.fn(() => () => {});
  let heldPlansReport = firstReport.promise;
  let plansReportRequested = false;
  let shown: string | null = null;
  const asks: string[] = [];
  onTestFinished(() => {
    firstReport.resolve('cancel');
    returningReport.resolve('cancel');
  });
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId: PLANS.brainId },
    },
    answers: { recentBrains: () => [] },
    cloudFolder: {
      async getFolderState({ projectUrl: brainUrl }) {
        asks.push(brainUrl);
        if (shown !== brainUrl)
          throw new Error("Folder sync actions can only access this window's brain.");
        return [plansFolder, atlasFolder].find((state) => state.projectUrl === brainUrl) ?? null;
      },
      onFolderState,
    },
    beforeStart: () => {
      const report = vi
        .spyOn(shellWindowOf(windowBridge()), 'report')
        .mockImplementation(async ({ view }) => {
          const brainUrl = cloudUrlOf(view);
          if (brainUrl === plansFolder.projectUrl) {
            plansReportRequested = true;
            if ((await heldPlansReport) === 'cancel')
              throw new Error('The test ended while the window report was still held.');
          }
          shown = brainUrl;
        });
      onTestFinished(() => report.mockRestore());
    },
    prepare: answerTwoCloudBrains,
  });

  await desktop.shownAt('/acme/plans/');
  await expect.poll(() => plansReportRequested).toBe(true);
  await expect.poll(() => onFolderState.mock.calls.length).toBeGreaterThan(0);
  expect(shown).toBeNull();
  expect(asks).toEqual([]);
  firstReport.resolve('apply');
  await expect.poll(appliedWindowView).toMatchObject({
    kind: 'brain',
    brain: { brainId: PLANS.brainId },
  });
  await expect.poll(() => getCloudFolderState(plansFolder.projectUrl)).toEqual(plansFolder);

  await desktop.router.navigate({
    to: '/$workspace/$brain/',
    params: { workspace: 'acme', brain: 'atlas' },
  });
  await desktop.shownAt('/acme/atlas/');
  await expect.poll(() => getCloudFolderState(atlasFolder.projectUrl)).toEqual(atlasFolder);
  expect(shown).toBe(atlasFolder.projectUrl);
  expect(asks).toEqual([plansFolder.projectUrl, atlasFolder.projectUrl]);

  plansFolder = { ...plansFolder, folder: '/Users/ada/Moved Plans', updatedAt: 1 };
  const subscriptionsBeforeReturn = onFolderState.mock.calls.length;
  heldPlansReport = returningReport.promise;
  await desktop.router.navigate({
    to: '/$workspace/$brain/',
    params: { workspace: 'acme', brain: 'plans' },
  });
  await desktop.shownAt('/acme/plans/');
  await expect
    .poll(() => onFolderState.mock.calls.length)
    .toBeGreaterThan(subscriptionsBeforeReturn);
  expect(shown).toBe(atlasFolder.projectUrl);
  expect(asks).toEqual([plansFolder.projectUrl, atlasFolder.projectUrl]);
  returningReport.resolve('apply');
  await expect.poll(() => getCloudFolderState(plansFolder.projectUrl)).toEqual(plansFolder);
  expect(asks).toEqual([plansFolder.projectUrl, atlasFolder.projectUrl, plansFolder.projectUrl]);
});
