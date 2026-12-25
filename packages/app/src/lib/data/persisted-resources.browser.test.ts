import { OFFLINE_SHELL_CACHE_NAME } from '@inkeep/openknowledge-core/cloud-constants';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '../brain-capabilities';
import { enterBrain, switchBrainScope } from '../brain-scope';
import { readLastOpenBrains, rememberLastOpenBrain } from '../last-open-brain';
import { bindPageAccount, resetPageAccountForTests } from '../page-account';
import { endAccountSession } from './end-account-session';
import { persistedEntry, readPersisted, sweepPersistedResources } from './persisted-resources';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const DAY_MS = 86_400_000;
const People = z.array(z.string());

function brainCopy(accountId: string, brainId: string): string {
  return `ok@${ENCODED_SERVER}/a/${accountId}/b/${brainId}:cache-v1:mention-people:4`;
}

function stored(savedAt: number, value: unknown): string {
  return JSON.stringify({ savedAt, expiresAt: savedAt + 7 * DAY_MS, value });
}

function showCloudBrain(accountId: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(BRAIN)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(BRAIN);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', accountId));
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

beforeEach(() => localStorage.clear());

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  resetPageAccountForTests();
  localStorage.clear();
  sessionStorage.clear();
});

describe('a stored answer', () => {
  test('is parsed once while it stays the same, and dropped when it claims to come from the future', () => {
    showCloudBrain('usr_1');
    const entry = issued(persistedEntry('mention-people', 4));
    localStorage.setItem(brainCopy('usr_1', BRAIN), stored(Date.now() - 1_000, ['Ada']));
    const parse = vi.spyOn(People, 'safeParse');

    expect(readPersisted(entry, People)).toEqual(['Ada']);
    expect(readPersisted(entry, People)).toEqual(['Ada']);
    expect(parse).toHaveBeenCalledOnce();

    localStorage.setItem(brainCopy('usr_1', BRAIN), stored(Date.now() + DAY_MS, ['Ada']));
    expect(readPersisted(entry, People)).toBeNull();
    expect(localStorage.getItem(brainCopy('usr_1', BRAIN))).toBeNull();
  });

  test('has no place to go before the brain says who is reading it', () => {
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: SERVER, accountId: 'usr_1' },
        workspaceId: 'wsp_9z8y',
        brainId: issued(parseCloudBrainId(BRAIN)),
      },
      name: 'Handbook',
    });
    setBrowserBrainId(BRAIN);

    expect(persistedEntry('mention-people', 4)).toBeUndefined();
  });
});

describe('the sweep at page start', () => {
  test("removes what expired and another account's copy of the shown brain, and keeps every other brain's and every other name", () => {
    const now = Date.now();
    showCloudBrain('usr_1');
    const shown = brainCopy('usr_1', BRAIN);
    const anotherAccountsCopy = brainCopy('usr_12', BRAIN);
    const anotherBrain = brainCopy('usr_12', OTHER_BRAIN);
    const expired = brainCopy('usr_1', OTHER_BRAIN);
    const notAnAnswer = `ok@${ENCODED_SERVER}/a/usr_12/b/${BRAIN}:omnibar-recents-v1`;
    localStorage.setItem(shown, stored(now, ['Ada']));
    localStorage.setItem(anotherAccountsCopy, stored(now, ['theirs']));
    localStorage.setItem(anotherBrain, stored(now, ['theirs']));
    localStorage.setItem(expired, stored(now - 8 * DAY_MS, ['old']));
    localStorage.setItem(notAnAnswer, '[]');

    sweepPersistedResources();

    expect(Object.keys(localStorage).sort()).toEqual([shown, anotherBrain, notAnAnswer].sort());
  });

  test('keeps every answer still in date while nobody is signed in', () => {
    const names = [brainCopy('usr_1', BRAIN), brainCopy('usr_12', BRAIN)];
    for (const name of names) localStorage.setItem(name, stored(Date.now(), ['kept']));

    sweepPersistedResources();

    expect(Object.keys(localStorage).sort()).toEqual([...names].sort());
  });
});

describe('ending an account session', () => {
  test("removes that account's stored answers, the ones an earlier version named included, and keeps another account's", async () => {
    showCloudBrain('usr_1');
    const mine = [
      brainCopy('usr_1', BRAIN),
      brainCopy('usr_1', OTHER_BRAIN),
      `ok@${ENCODED_SERVER}/a/usr_1/b/${BRAIN}:cache-v1:mention-people:3`,
      `ok@${ENCODED_SERVER}/a/usr_1:cache-v1:cloud-catalog:1`,
    ];
    const theirs = brainCopy('usr_12', OTHER_BRAIN);
    for (const name of [...mine, theirs]) localStorage.setItem(name, stored(Date.now(), ['Ada']));

    await endAccountSession();

    expect(Object.keys(localStorage)).toEqual([theirs]);
  });

  test("settles only once the saved app pages are deleted, and forgets this tab's last-open brains", async () => {
    showCloudBrain('usr_1');
    const savedPages = new Set([OFFLINE_SHELL_CACHE_NAME, 'ok-offline-assets-v1']);
    const deletion = Promise.withResolvers<void>();
    vi.stubGlobal('caches', {
      delete: async (name: string) => {
        await deletion.promise;
        return savedPages.delete(name);
      },
    });
    rememberLastOpenBrain({ accountId: 'usr_1', workspaceId: 'wsp_9z8y' }, BRAIN);
    let settled = false;

    const ended = endAccountSession().then(() => {
      settled = true;
    });
    expect(readLastOpenBrains({ accountId: 'usr_1', workspaceId: 'wsp_9z8y' })).toEqual({
      tab: null,
      browser: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    deletion.resolve();
    await ended;
    expect([...savedPages]).toEqual(['ok-offline-assets-v1']);
  });

  test('succeeds in a browser that refuses every storage call', async () => {
    showCloudBrain('usr_1');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const method of ['getItem', 'setItem', 'removeItem', 'key'] as const)
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });

    await expect(endAccountSession()).resolves.toBeUndefined();
  });
});
