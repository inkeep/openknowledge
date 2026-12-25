import { EventEmitter } from 'node:events';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import { type BrainIdentity, brainKey } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, onTestFinished, test } from 'vitest';
import type { AgentHostIncoming } from '../../shared/agent-host.ts';
import { createAgentPanelHeldPlaces } from '../agent-panel-held-places.ts';
import { createShownCloudWindows } from '../cloud/shown-cloud-windows.ts';
import {
  ACCOUNT,
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
  workspace,
} from '../landing/references.test-helper.ts';
import { installWithStandIns } from '../window-states/shell-window-main.test-helper.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';
import { type AgentWindowBrain, agentBrainFor } from './agent-brain.ts';
import { createAgentHost } from './agent-host.ts';
import {
  cloudAgentWindowBrain,
  currentCloudAgentBrain,
  type HeldAgentBrain,
  heldAgentWindowBrain,
  shownAgentBrain,
} from './window-agent-brain.ts';

const kept = cloudBrain(1);
const keptUrl = cloudBrainBaseUrl(CLOUD_SERVER, kept.brainId);
const shownBeforeItsFolderWasLinked: AgentWindowBrain = {
  identity: { kind: 'cloud', workspaceId: 'ws_one', projectId: kept.brainId },
  name: 'Team notes',
  folder: null,
  cloudOrigin: CLOUD_SERVER,
};

const signedInAccountOn = () => ACCOUNT.accountId;
const heldBy = (resolved: AgentWindowBrain): HeldAgentBrain => ({
  resolved,
  account: ACCOUNT.accountId,
});

function linkedFolderState(projectUrl: string, folder: string): CloudFolderState {
  return {
    projectUrl,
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
    updatedAt: 0,
  };
}

function linkedFolders(folders: Readonly<Record<string, string>>) {
  return { brainFolder: (brain: BrainIdentity) => folders[brainKey(brain)] ?? null };
}

describe('a Cloud brain whose chat a window keeps after it shows something else', () => {
  test('has the folder linked after the window first showed it', () => {
    const main = linkedFolders({ [brainKey(kept)]: '/Users/me/Notes' });

    expect(
      heldAgentWindowBrain(main, heldBy(shownBeforeItsFolderWasLinked), signedInAccountOn),
    ).toEqual({
      ...shownBeforeItsFolderWasLinked,
      folder: '/Users/me/Notes',
    });
  });

  test('has no folder once its folder is unlinked', () => {
    const linked = { ...shownBeforeItsFolderWasLinked, folder: '/Users/me/Notes' };

    expect(
      heldAgentWindowBrain(linkedFolders({}), heldBy(linked), signedInAccountOn).folder,
    ).toBeNull();
  });

  test('is answered with its current folder after a folder change while a window only keeps its chat', () => {
    let folder = '/Users/me/Notes';
    const { main } = installWithStandIns({
      cloudFolders: () => ({
        getState: (url) => (url === keptUrl ? linkedFolderState(url, folder) : null),
      }),
    });
    onTestFinished(() => main.dispose());
    const places = createAgentPanelHeldPlaces<HeldAgentBrain>();
    const host = brainKey(kept);
    const currentFolder = (url = keptUrl) =>
      currentCloudAgentBrain(main, places, url, () => true, signedInAccountOn)?.folder;
    places.shown(1, host, heldBy(shownBeforeItsFolderWasLinked));
    expect(currentFolder()).toBeUndefined();

    places.hold(1, [host], []);
    expect(currentFolder()).toBe('/Users/me/Notes');
    folder = '/Users/me/Moved';
    expect(currentFolder()).toBe('/Users/me/Moved');
    expect(currentFolder(cloudBrainBaseUrl(CLOUD_SERVER, cloudBrain(2).brainId))).toBeUndefined();

    places.hold(1, [], []);
    expect(currentFolder()).toBeUndefined();
  });
});

test('a local brain a window keeps a chat for keeps the folder it was shown with', () => {
  const local: AgentWindowBrain = {
    identity: { kind: 'folder', projectId: 'local-id' },
    name: 'Notes',
    folder: '/Users/me/Local',
    cloudOrigin: undefined,
  };

  const held = { resolved: local, account: null };
  expect(heldAgentWindowBrain(linkedFolders({}), held, () => null)).toEqual(local);
});

describe('the chats of a Cloud brain two accounts keep folders for', () => {
  const ALICE = ACCOUNT.accountId;
  const BOB = 'acct_two';
  const FOLDERS = new Map([
    [ALICE, '/Users/me/Alice Notes'],
    [BOB, '/Users/me/Bob Notes'],
  ]);
  const NO_FOLDER = 'a scratch folder';
  const host = brainKey(kept);

  async function computer() {
    const account: { signedIn: string | null } = { signedIn: ALICE };
    const signedInAccountOn = () => account.signedIn;
    const folderOf = (accountId: string | null) =>
      accountId === null ? undefined : FOLDERS.get(accountId);
    const { main, registry, ipc } = installWithStandIns({
      cloudFolders: () => ({
        getState: () => {
          const folder = folderOf(account.signedIn);
          return folder === undefined ? null : linkedFolderState(keptUrl, folder);
        },
      }),
      signedInAccountOn,
    });
    onTestFinished(() => main.dispose());
    const windows = new Map<number, ShellWindowId>();
    const shown = createShownCloudWindows({
      windowByContents: (contents) => {
        const id = windows.get(contents);
        return id === undefined ? undefined : { id, kind: 'main' };
      },
      view: (window) => main.states.window(window)?.view,
      noteBrain: () => undefined,
      showing: (brain) => main.states.showing(brain),
    });
    const places = createAgentPanelHeldPlaces<HeldAgentBrain>();
    const report = async (window: number, view: WindowView) => {
      const id = windows.get(window) ?? registry.open(window);
      windows.set(window, id);
      await ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(id), {
        kind: 'report',
        view,
        toasts: null,
      });
      return id;
    };

    const workDirs: string[] = [];
    const child = Object.assign(new EventEmitter(), {
      postMessage: (message: AgentHostIncoming) => {
        if (message.type !== 'register') return;
        workDirs.push(message.project.scratchWorkbench ? NO_FOLDER : message.project.workDir);
        child.emit('message', { type: 'registered', requestId: message.requestId });
      },
      kill: () => true,
    });
    const agentHost = createAgentHost({
      fork: () => child,
      log: { info: () => {}, warn: () => {} },
    });
    agentHost.warm();
    child.emit('message', { type: 'ready', url: 'http://127.0.0.1:4000', token: 't' });
    const registered = (resolved: AgentWindowBrain) =>
      agentBrainFor({
        home: '/home',
        cliPath: '/app/openknowledge',
        cliCommand: 'openknowledge',
        cliCommandName: 'openknowledge',
        name: resolved.name,
        project: resolved.identity,
        syncedFolder: resolved.folder,
      });

    return {
      async showBrain(window: number, accountId: string) {
        const ref = cloudBrainRef(1, 'team');
        const id = await report(window, {
          kind: 'brain',
          brain: { ...ref, account: { ...ref.account, accountId } },
          name: 'Notes',
        });
        const brain = shownAgentBrain(main, id);
        const resolved = brain && cloudAgentWindowBrain(brain);
        if (resolved === null) throw new Error('the window shows no Cloud brain');
        const account = shown.brain(window)?.reportedAccountId ?? null;
        places.shown(window, host, { resolved, account });
      },
      async leaveBrainKeepingItsChat(window: number) {
        places.hold(window, [host], []);
        await report(window, { kind: 'home', place: workspace('team') });
        expect(shown.brain(window)).toBeNull();
      },
      signIn: (accountId: string | null) => {
        account.signedIn = accountId;
      },
      async folderAfterRefresh() {
        const before = workDirs.length;
        await agentHost.refreshBrainIfRunning(() => {
          const current = currentCloudAgentBrain(
            main,
            places,
            keptUrl,
            () => true,
            signedInAccountOn,
          );
          return current && registered(current);
        });
        expect(workDirs).toHaveLength(before + 1);
        return workDirs.at(-1);
      },
      askedAgainBy(window: number) {
        const held = places.held(window, host);
        if (held === null) throw new Error('the window keeps no chat of the brain');
        return heldAgentWindowBrain(main, held, signedInAccountOn).folder;
      },
    };
  }

  test.each([
    { next: null, who: 'nobody' },
    { next: BOB, who: 'another account' },
  ])(
    'a chat kept after its window left the brain loses its folder once $who is signed in, and gets it back with its account',
    async ({ next }) => {
      const c = await computer();
      await c.showBrain(1, ALICE);
      await c.leaveBrainKeepingItsChat(1);
      expect(await c.folderAfterRefresh()).toBe(FOLDERS.get(ALICE));

      c.signIn(next);
      expect(await c.folderAfterRefresh()).toBe(NO_FOLDER);
      expect(c.askedAgainBy(1)).toBeNull();

      c.signIn(ALICE);
      expect(await c.folderAfterRefresh()).toBe(FOLDERS.get(ALICE));
      expect(c.askedAgainBy(1)).toBe(FOLDERS.get(ALICE));
    },
  );

  test('a window still showing the first account gives no folder, and the chat the signed-in account keeps elsewhere gives its own', async () => {
    const c = await computer();
    await c.showBrain(1, ALICE);
    c.signIn(BOB);
    expect(await c.folderAfterRefresh()).toBe(NO_FOLDER);

    await c.showBrain(2, BOB);
    expect(await c.folderAfterRefresh()).toBe(FOLDERS.get(BOB));
    await c.leaveBrainKeepingItsChat(1);
    await c.leaveBrainKeepingItsChat(2);
    expect(await c.folderAfterRefresh()).toBe(FOLDERS.get(BOB));
    expect([c.askedAgainBy(1), c.askedAgainBy(2)]).toEqual([null, FOLDERS.get(BOB)]);
  });
});
