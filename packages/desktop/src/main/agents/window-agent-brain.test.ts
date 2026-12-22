import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { type BrainIdentity, brainKey } from '@inkeep/openknowledge-core/names';
import { describe, expect, onTestFinished, test } from 'vitest';
import { createAgentPanelHeldPlaces } from '../agent-panel-held-places.ts';
import { CLOUD_SERVER, cloudBrain } from '../landing/references.test-helper.ts';
import { installWithStandIns } from '../window-states/shell-window-main.test-helper.ts';
import type { AgentWindowBrain } from './agent-brain.ts';
import { currentCloudAgentBrain, heldAgentWindowBrain } from './window-agent-brain.ts';

const kept = cloudBrain(1);
const keptUrl = cloudBrainBaseUrl(CLOUD_SERVER, kept.brainId);
const shownBeforeItsFolderWasLinked: AgentWindowBrain = {
  identity: { kind: 'cloud', workspaceId: 'ws_one', projectId: kept.brainId },
  name: 'Team notes',
  folder: null,
  cloudOrigin: CLOUD_SERVER,
};

function linkedFolders(folders: Readonly<Record<string, string>>) {
  return { brainFolder: (brain: BrainIdentity) => folders[brainKey(brain)] ?? null };
}

describe('a Cloud brain whose chat a window keeps after it shows something else', () => {
  test('has the folder linked after the window first showed it', () => {
    const main = linkedFolders({ [brainKey(kept)]: '/Users/me/Notes' });

    expect(heldAgentWindowBrain(main, shownBeforeItsFolderWasLinked)).toEqual({
      ...shownBeforeItsFolderWasLinked,
      folder: '/Users/me/Notes',
    });
  });

  test('has no folder once its folder is unlinked', () => {
    const linked = { ...shownBeforeItsFolderWasLinked, folder: '/Users/me/Notes' };

    expect(heldAgentWindowBrain(linkedFolders({}), linked).folder).toBeNull();
  });

  test('is answered with its current folder after a folder change while a window only keeps its chat', () => {
    let folder = '/Users/me/Notes';
    const { main } = installWithStandIns({
      cloudFolders: () => ({
        getState: (url: string) => (url === keptUrl ? { folder } : null),
        onState: () => () => {},
      }),
    });
    onTestFinished(() => main.dispose());
    const places = createAgentPanelHeldPlaces<{ readonly resolved: AgentWindowBrain }>();
    const host = brainKey(kept);
    const currentFolder = (url = keptUrl) =>
      currentCloudAgentBrain(main, places, url, () => true)?.folder;
    places.shown(1, host, { resolved: shownBeforeItsFolderWasLinked });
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

  expect(heldAgentWindowBrain(linkedFolders({}), local)).toEqual(local);
});
