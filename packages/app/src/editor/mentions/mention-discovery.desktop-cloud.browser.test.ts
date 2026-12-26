import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { MutationObserver } from '@tanstack/react-query';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { setCommentsAvailable } from '@/comments/provider';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  type BrainActionDefinition,
  brainActionOptions,
  brainMemberRemoval,
  brainMembersAddition,
} from '@/lib/data/brain-actions';
import {
  brainMemberPage,
  directBrainMembers,
  type ListedPerson,
} from '@/lib/data/brain-member-page.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { memberRemoval, workspaceActionOptions } from '@/lib/data/workspace-actions';
import { connectPublicApi } from '@/lib/public-api-client';
import { UserMention } from '../extensions/user-mention';
import {
  __resetMentionDirectoryForTests,
  loadMentionNamingList,
  loadMentionPeople,
  lookupWorkspaceMember,
} from './mention-discovery';

const ada = {
  userId: 'usr_3hq8vn2wt6pd',
  displayName: 'Ada',
  email: 'ada@example.com',
  mentionToken: '<@usr_3hq8vn2wt6pd>',
};

const shelby = {
  userId: 'usr_7km2xp9qa4ls',
  displayName: 'Shelby',
  email: 'shelby@example.com',
  mentionToken: '<@usr_7km2xp9qa4ls>',
};

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://ok.example.com'));
const BRAIN_ID = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));

type BrainSession = {
  standing?: 'member' | 'guest';
  role?: 'editor' | 'viewer';
  accountId?: string;
};

function showBrain({ standing = 'member', role = 'editor', accountId = 'ada' }: BrainSession = {}) {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'workspace',
      brainId: BRAIN_ID,
    },
    name: 'Notes',
  });
  setCommentsAvailable(true);
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: accountId,
    displayName: 'ada',
    displayEmail: '',
    display_name: 'ada',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({
      kind: 'role',
      standing,
      role,
      workspaceReadOnly: false,
    }),
  });
}

async function brainAction<TInput, TResult>(
  definition: BrainActionDefinition<TInput, TResult>,
): Promise<MutationObserver<TResult | undefined, Error, TInput>> {
  const accountApi = issued(await connectPublicApi({ validation: 'full' }));
  return new MutationObserver(
    queryClient,
    brainActionOptions({ accountApi, brainApi: () => accountApi }, definition, {
      layer: 'project',
      accountId: 'ada',
      workspaceId: 'workspace',
      brainId: BRAIN_ID,
      brainPath: '/notes',
    }),
  );
}

function openCloudBrain(session: BrainSession = {}) {
  onTestFinished(() => {
    queryClient.clear();
    __resetMentionDirectoryForTests();
    setBrowserBrainId(null);
    setCommentsAvailable(false);
    switchBrainScope({ brainPath: null });
    Reflect.deleteProperty(window, 'okDesktop');
    localStorage.clear();
  });
  localStorage.clear();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { config: { cloudServer: SERVER } },
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  showBrain(session);
  return endpoint;
}

function formerMember({ userId, displayName, email }: typeof shelby) {
  return {
    user: { id: userId, name: displayName, image: null, email },
    role: 'member' as const,
    status: 'removed' as const,
    removedAt: '2026-11-01T00:00:00.000Z',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    capabilities: {
      changeRole: { allowed: false, reasons: ['insufficient_role' as const], assignableRoles: [] },
      remove: { allowed: false, reasons: ['insufficient_role' as const] },
    },
  };
}

function mountMentions(...userIds: readonly string[]) {
  const editor = new Editor({
    editable: false,
    extensions: [StarterKit, UserMention],
    content: {
      type: 'doc',
      content: userIds.map((userId) => ({
        type: 'paragraph',
        content: [{ type: 'userMention', attrs: { userId } }],
      })),
    },
  });
  onTestFinished(() => editor.destroy());
  return () =>
    Array.from(
      editor.view.dom.querySelectorAll('[data-user-mention]'),
      (mention) => mention.textContent,
    );
}

test('a guest reads the names of direct mention candidates and "Team member" for anyone else, without any directory email or workspace roster', async () => {
  const endpoint = openCloudBrain({ standing: 'guest' });
  endpoint.answerCloud('brains.mentionCandidates.list', () => ({
    items: [
      {
        user: { id: shelby.userId, name: shelby.displayName, email: null, image: null },
        mentionToken: shelby.mentionToken,
      },
    ],
    nextCursor: null,
  }));
  const people = await loadMentionPeople();
  expect(people).toEqual([{ ...shelby, email: null }]);
  expect(await loadMentionNamingList()).toEqual({
    people: [{ userId: shelby.userId, displayName: shelby.displayName, removed: false }],
    complete: false,
  });
  await expect
    .poll(mountMentions(shelby.userId, ada.userId))
    .toEqual([shelby.displayName, 'Team member']);
  const requests = endpoint.requests.map((request) => request.url.pathname);
  expect(requests).toContain(`/v1/brains/${BRAIN_ID}/mention-candidates`);
  expect(requests).not.toContain(`/v1/brains/${BRAIN_ID}/members`);
});

test('a desktop window showing a Cloud brain persists people under the brain and its account', async () => {
  const endpoint = openCloudBrain();
  endpoint.answerCloud('brains.members.list', () => brainMemberPage([shelby]));

  const key = `ok@https%3A%2F%2Fok.example.com/a/ada/b/${BRAIN_ID}:cache-v1:mention-people:4`;
  expect(await loadMentionPeople()).toEqual([shelby]);
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toMatchObject({
    value: {
      candidates: [shelby],
      people: [{ userId: shelby.userId, displayName: shelby.displayName, removed: false }],
    },
  });
});

test('a person added to the brain in Settings is offered for mentions without waiting', async () => {
  const endpoint = openCloudBrain();
  const roster: ListedPerson[] = [ada];
  endpoint.answerCloud('brains.members.list', () => brainMemberPage(roster));
  endpoint.answerCloud('brains.members.add', () => {
    roster.push(shelby);
    return { items: brainMemberPage([shelby]).items };
  });
  expect(await loadMentionPeople()).toEqual([ada]);

  const addition = await brainAction(brainMembersAddition);
  await addition.mutate([{ userId: shelby.userId, role: 'editor' }]);

  expect(await loadMentionPeople()).toEqual([ada, shelby]);
});

test('a people read already loading when someone is added does not keep them out of mentions', async () => {
  const endpoint = openCloudBrain();
  const roster: ListedPerson[] = [ada];
  let readsAnswered = 0;
  const firstReadSent = Promise.withResolvers<void>();
  const firstReadReleased = Promise.withResolvers<void>();
  endpoint.answerCloud('brains.members.list', async () => {
    const answer = brainMemberPage(roster);
    readsAnswered += 1;
    if (readsAnswered === 1) {
      firstReadSent.resolve();
      await firstReadReleased.promise;
    }
    return answer;
  });
  endpoint.answerCloud('brains.members.add', () => {
    roster.push(shelby);
    return { items: brainMemberPage([shelby]).items };
  });
  const addition = await brainAction(brainMembersAddition);

  const loading = loadMentionPeople();
  await firstReadSent.promise;
  await addition.mutate([{ userId: shelby.userId, role: 'editor' }]);
  firstReadReleased.resolve();
  expect(await loading).toEqual([ada]);

  await expect.poll(() => loadMentionPeople(), { timeout: 5_000 }).toEqual([ada, shelby]);
});

test('a person removed from the brain in Settings is no longer offered for mentions', async () => {
  const endpoint = openCloudBrain();
  let roster: ListedPerson[] = [ada, shelby];
  endpoint.answerCloud('brains.members.list', () => brainMemberPage(roster));
  endpoint.answerCloud('brains.members.remove', () => {
    roster = [ada];
    return issued(brainMemberPage([shelby]).items[0]);
  });
  expect(await loadMentionPeople()).toEqual([ada, shelby]);

  const removal = await brainAction(brainMemberRemoval);
  await removal.mutate({ userId: shelby.userId, memberEtag: '"role-1"' });

  expect(await loadMentionPeople()).toEqual([ada]);
});

test('a person removed in Workspace settings is no longer offered for mentions in the brain', async () => {
  const endpoint = openCloudBrain();
  let roster: ListedPerson[] = [ada, shelby];
  endpoint.answerCloud('brains.members.list', () => brainMemberPage(roster));
  endpoint.answerCloud('workspaces.members.remove', () => {
    roster = [ada];
    return {
      user: { id: shelby.userId, name: shelby.displayName, email: shelby.email, image: null },
      role: 'member',
      status: 'removed',
      removedAt: '2026-12-01T00:00:00.000Z',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      capabilities: {
        changeRole: { allowed: true, reasons: [], assignableRoles: ['owner', 'admin', 'member'] },
        remove: { allowed: true, reasons: [] },
      },
      takenOverBrains: [],
    };
  });
  expect(await loadMentionPeople()).toEqual([ada, shelby]);

  const accountApi = issued(await connectPublicApi({ validation: 'full' }));
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  expect(getShownBrain()).toBeNull();
  const removal = new MutationObserver(
    queryClient,
    workspaceActionOptions({ accountApi, brainApi: () => accountApi }, memberRemoval, {
      layer: 'workspace',
      accountId: 'ada',
      workspaceId: 'workspace',
    }),
  );
  await removal.mutate({ userId: shelby.userId, name: shelby.displayName, removedAt: null });

  showBrain();
  expect(await loadMentionPeople()).toEqual([ada]);
});

test('a read-only mention recovers when a second mention of the same person loads their name', async () => {
  const reader = 'usr_6pn9tt1cq3bf';
  const endpoint = openCloudBrain({ accountId: reader, role: 'viewer' });
  let failedRead = false;
  endpoint.answerCloud('brains.members.list', () => {
    failedRead = true;
    return endpoint.stateAnswer('cloud_unreachable');
  });
  const paragraph = {
    type: 'paragraph',
    content: [{ type: 'userMention', attrs: { userId: shelby.userId } }],
  };
  const host = document.createElement('div');
  document.body.append(host);
  onTestFinished(() => host.remove());
  const editor = new Editor({
    element: host,
    editable: false,
    extensions: [StarterKit, UserMention],
    content: { type: 'doc', content: [paragraph] },
  });
  onTestFinished(() => editor.destroy());
  const mentions = () => host.querySelectorAll<HTMLElement>('[data-user-mention]');
  const original = mentions()[0];
  assert(original);
  await expect.element(original).toHaveTextContent('Unknown user');
  expect(failedRead).toBe(true);

  endpoint.answerCloud('brains.members.list', () => ({
    items: directBrainMembers('viewer', [
      { userId: reader, name: 'Ada', email: 'ada@example.com', role: 'viewer' },
      { userId: shelby.userId, name: shelby.displayName, email: shelby.email, role: 'editor' },
    ]),
    nextCursor: null,
  }));
  expect(editor.commands.insertContentAt(editor.state.doc.content.size, paragraph)).toBe(true);
  const second = mentions()[1];
  assert(second);
  await expect.element(second).toHaveTextContent(shelby.displayName);
  expect(mentions()[0]).toBe(original);
  await expect
    .poll(() => Array.from(mentions(), (node) => node.textContent))
    .toEqual([shelby.displayName, shelby.displayName]);
});

test('a read-only mention recovers a former member’s name and status from a later workspace answer', async () => {
  const reader = 'usr_6pn9tt1cq3bf';
  const endpoint = openCloudBrain({ accountId: reader, role: 'viewer' });
  endpoint.answerCloud('brains.members.list', () => ({
    items: directBrainMembers('viewer', [
      { userId: reader, name: 'Ada', email: 'ada@example.com', role: 'viewer' },
    ]),
    nextCursor: null,
  }));
  let failedLookup = false;
  endpoint.answerCloud('workspaces.members.get', () => {
    failedLookup = true;
    return endpoint.stateAnswer('cloud_unreachable');
  });
  const paragraph = {
    type: 'paragraph',
    content: [{ type: 'userMention', attrs: { userId: shelby.userId } }],
  };
  const editor = new Editor({
    editable: false,
    extensions: [StarterKit, UserMention],
    content: { type: 'doc', content: [paragraph] },
  });
  onTestFinished(() => editor.destroy());
  const mentions = () => editor.view.dom.querySelectorAll<HTMLElement>('[data-user-mention]');
  const original = mentions()[0];
  assert(original);
  await expect.element(original).toHaveTextContent('Unknown user');
  await expect.poll(() => failedLookup).toBe(true);
  expect(await lookupWorkspaceMember(shelby.userId)).toBeUndefined();

  endpoint.answerCloud('workspaces.members.get', () => formerMember(shelby));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
  onTestFinished(() => clock.mockRestore());
  expect(editor.commands.insertContentAt(editor.state.doc.content.size, paragraph)).toBe(true);
  const second = mentions()[1];
  assert(second);
  const label = 'Shelby Deactivated';
  await expect.element(second).toHaveTextContent(label);
  expect(mentions()[0]).toBe(original);
  await expect
    .poll(() => Array.from(mentions(), (node) => node.textContent))
    .toEqual([label, label]);
});

test('mentions a recovered people list leaves out are named after one workspace lookup per person', async () => {
  const endpoint = openCloudBrain();
  endpoint.answerCloud('brains.members.list', () => endpoint.stateAnswer('cloud_unreachable'));
  const people = [shelby, shelby, ada, shelby, ada];
  const labels = mountMentions(...people.map(({ userId }) => userId));
  await expect.poll(labels, { timeout: 5_000 }).toEqual(people.map(() => 'Unknown user'));

  endpoint.answerCloud('brains.members.list', () => brainMemberPage([]));
  endpoint.answerCloud('workspaces.members.get', (request) =>
    formerMember(request.url.endsWith(ada.userId) ? ada : shelby),
  );
  const requestsBefore = endpoint.requests.length;
  await loadMentionNamingList();

  await expect.poll(labels).toEqual(people.map(({ displayName }) => `${displayName} Deactivated`));
  expect(
    endpoint.requests
      .slice(requestsBefore)
      .map(({ url }) => url.pathname)
      .sort(),
  ).toEqual([
    `/v1/brains/${BRAIN_ID}/members`,
    `/v1/workspaces/workspace/members/${ada.userId}`,
    `/v1/workspaces/workspace/members/${shelby.userId}`,
  ]);
});

test.for([
  { outcome: 'not found', person: null },
  { outcome: 'a former member', person: { ...shelby, removed: true } },
])(
  'a person the list names keeps their name when an earlier workspace lookup ends in $outcome',
  async ({ person }) => {
    const endpoint = openCloudBrain();
    endpoint.answerCloud('brains.members.list', () => brainMemberPage([]));
    const lookupSent = Promise.withResolvers<void>();
    const lookupReleased = Promise.withResolvers<void>();
    endpoint.answerCloud('workspaces.members.get', async () => {
      lookupSent.resolve();
      await lookupReleased.promise;
      if (person) return formerMember(person);
      const { body, headers, status } = publicApiErrorEnvelope('NOT_FOUND', 'Not found');
      return new Response(body, { headers, status });
    });
    const labels = mountMentions(shelby.userId);
    await lookupSent.promise;
    const lookup = lookupWorkspaceMember(shelby.userId);

    endpoint.answerCloud('brains.members.list', () => brainMemberPage([shelby]));
    await loadMentionPeople({ revalidate: true });
    await expect.poll(labels).toEqual([shelby.displayName]);
    lookupReleased.resolve();
    expect((await lookup)?.removed).toBe(person?.removed);
    expect(labels()).toEqual([shelby.displayName]);
  },
);
