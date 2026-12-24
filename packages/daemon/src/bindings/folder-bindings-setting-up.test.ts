import { describe, expect, test, vi } from 'vitest';
import {
  authState,
  type Harness,
  makeHarness,
  PRINCIPAL_A,
  SESSION,
  settle,
  URL_A,
} from './folder-bindings-harness.test-helper.ts';
import { createFolderBindingManager, type FolderBindingManagerDeps } from './index.ts';

const NOTES = '/Users/me/Documents/Notes';

function settingUp(overrides: Partial<FolderBindingManagerDeps> = {}) {
  const brain = { settingUpFor: PRINCIPAL_A as string | null };
  const asked: string[] = [];
  const h = makeHarness({
    brainSettingUpFor: () => brain.settingUpFor,
    folderState: () => 'exists-nonempty',
    hasCloudDocuments: async () => {
      asked.push('has documents');
      return true;
    },
    ...overrides,
  });
  h.credential.value = null;
  return { h, brain, asked };
}

function opens(h: Harness, brain: { settingUpFor: string | null }, account = PRINCIPAL_A) {
  brain.settingUpFor = null;
  h.credential.value = SESSION;
  h.principal.value = account;
  for (const listener of h.authListeners) listener(authState('authenticated'));
}

describe('linking a folder to a brain Cloud is still setting up', () => {
  test('links it for the account making the brain, without asking the brain anything or starting sync', async () => {
    const { h, asked } = settingUp();
    expect(await h.manager.bind(URL_A, 'Notes', NOTES)).toEqual({ ok: true, folder: NOTES });
    expect(h.bindings).toEqual([{ projectUrl: URL_A, folder: NOTES, principalId: PRINCIPAL_A }]);
    expect(h.manager.getState(URL_A)).toMatchObject({
      folder: NOTES,
      phase: 'starting',
      pauseReason: null,
      lastError: null,
    });
    expect(asked).toEqual([]);
    expect(h.hosts).toEqual([]);
  });

  test('answers a command meant for the running sync with "try again", not that the folder is unlinked', async () => {
    const { h } = settingUp();
    await h.manager.bind(URL_A, 'Notes', NOTES);
    expect(await h.manager.retryDoc(URL_A, 'a')).toEqual({
      ok: false,
      reason: 'busy',
      message: 'Cloud is still setting up this brain. Try again in a moment.',
    });
  });

  test('starts syncing by itself, with that account, once the brain opens', async () => {
    const { h, brain } = settingUp();
    await h.manager.bind(URL_A, 'Notes', NOTES);
    opens(h, brain);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(1));
    expect(h.hosts[0]?.lastInit).toMatchObject({ principalId: PRINCIPAL_A });
    const [host] = h.hosts;
    if (host) settle(host);
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date' });
  });

  test('never starts for another account that signs in while it waits', async () => {
    const { h, brain } = settingUp();
    await h.manager.bind(URL_A, 'Notes', NOTES);
    opens(h, brain, 'principal-b');
    await vi.waitFor(() => expect(h.manager.getState(URL_A)).toBeNull());
    expect(h.hosts).toEqual([]);
  });

  test('is picked up again after a restart', async () => {
    const { h, brain } = settingUp();
    await h.manager.bind(URL_A, 'Notes', NOTES);
    h.authListeners.splice(0);
    const restarted = createFolderBindingManager(h.deps);
    await restarted.resumeForBrain(URL_A);
    expect(restarted.getState(URL_A)).toMatchObject({ phase: 'starting', pauseReason: null });
    expect(h.hosts).toEqual([]);
    opens(h, brain);
    await vi.waitFor(() => expect(h.hosts).toHaveLength(1));
  });

  test('shows signing out as such, and no longer says to wait', async () => {
    const { h, brain } = settingUp();
    await h.manager.bind(URL_A, 'Notes', NOTES);
    brain.settingUpFor = null;
    for (const listener of h.authListeners) listener(authState('idle'));
    await vi.waitFor(() =>
      expect(h.manager.getState(URL_A)).toMatchObject({
        phase: 'paused',
        pauseReason: 'signed-out',
      }),
    );
    expect(await h.manager.retryDoc(URL_A, 'a')).toMatchObject({ reason: 'not-bound' });
  });

  test('asks to wait before the folder is changed or removed', async () => {
    const { h } = settingUp();
    await h.manager.bind(URL_A, 'Notes', NOTES);
    const message = 'Cloud is still setting up this brain. Try again in a moment.';
    expect(await h.manager.change(URL_A, 'Notes')).toEqual({ ok: false, reason: 'error', message });
    expect(await h.manager.remove(URL_A, 'request', NOTES)).toEqual({
      ok: false,
      reason: 'busy',
      message,
    });
    expect(h.bindings).toHaveLength(1);
  });

  test('still asks before uploading what the folder holds', async () => {
    const { h } = settingUp({ confirmSeedFolder: async () => false });
    expect(await h.manager.bind(URL_A, 'Notes', NOTES)).toMatchObject({
      ok: false,
      reason: 'cancelled',
    });
    expect(h.bindings).toEqual([]);
  });

  test('is refused when nobody is making the brain', async () => {
    const { h, brain } = settingUp();
    brain.settingUpFor = null;
    expect(await h.manager.bind(URL_A, 'Notes', NOTES)).toMatchObject({ ok: false });
    expect(h.bindings).toEqual([]);
  });
});
