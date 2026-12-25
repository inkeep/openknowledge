import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setCommentsAvailable } from '@/comments/provider';
import {
  __resetMentionDirectoryForTests,
  loadMentionPeople,
} from '@/editor/mentions/mention-discovery';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { endAccountSession } from '@/lib/data/end-account-session';
import { queryClient } from '@/lib/data/query-client';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';

const BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const issued = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
};
const SERVER = issued(parseCloudServer(location.origin));
const shelby = {
  userId: 'usr_7km2xp9qa4ls',
  displayName: 'Shelby',
  email: 'shelby@example.com',
  mentionToken: '<@usr_7km2xp9qa4ls>',
};
const PEOPLE = `ok@${encodeURIComponent(location.origin)}/a/usr_1/b/${BRAIN}:cache-v1:mention-people:4`;

const openedAt = location.href;

beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, '', `/projects/${BRAIN}/`);
  installClients(createWebClients({ cloudServer: SERVER, onSignedIn: () => {} }));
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
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'usr_1'));
  resetPageAccountForTests();
  bindPageAccount('usr_1');
  setCommentsAvailable(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __resetMentionDirectoryForTests();
  queryClient.clear();
  setCommentsAvailable(false);
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  resetPageAccountForTests();
  localStorage.clear();
  history.replaceState(null, '', openedAt);
});

test('people saved by an earlier visit are asked for again on the next load', async () => {
  localStorage.setItem(
    PEOPLE,
    JSON.stringify({
      savedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 86_400_000,
      value: { candidates: [], people: [] },
    }),
  );
  const fetchMembers = vi.fn(async () => Response.json(brainMemberPage([shelby])));
  vi.stubGlobal('fetch', fetchMembers);

  expect(await loadMentionPeople()).toEqual([shelby]);
  expect(fetchMembers).toHaveBeenCalledTimes(1);
});

test('a browser that refuses every storage call still lists people', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const method of ['getItem', 'setItem', 'removeItem', 'key'] as const)
    vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
  vi.stubGlobal('fetch', async () => Response.json(brainMemberPage([shelby])));

  expect(await loadMentionPeople()).toEqual([shelby]);
});

test('a retry still waiting when the account signs out is never sent', async () => {
  const fetchMembers = vi.fn(async () =>
    Response.json(
      { code: 'SERVICE_UNAVAILABLE', message: 'busy' },
      { status: 503, headers: { 'Retry-After': '1' } },
    ),
  );
  vi.stubGlobal('fetch', fetchMembers);
  const pending = loadMentionPeople().catch((error: unknown) => error);
  await vi.waitFor(() => expect(fetchMembers).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await endAccountSession();
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(fetchMembers).toHaveBeenCalledTimes(1);
});
