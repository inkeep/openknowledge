import {
  type BrainIdentity,
  brainKey,
  type CloudAccountRef,
  CloudBrainIdentitySchema,
  type CloudPlaceRef,
  homeKey,
} from '@inkeep/openknowledge-core/names';
import { describe, expect, test } from 'vitest';
import {
  ACCOUNT,
  brainId,
  CLOUD_SERVER,
  cloudBrain,
  localBrain,
  workspace,
} from '../landing/references.test-helper.ts';
import { type AgentPlaceDeps, cloudPlaceReads, resolveAgentPlace } from './agent-place.ts';

const THIS_COMPUTER = { host: 'device' } as const;
const TEAM = workspace('ws_team');
const OTHER_TEAM = workspace('ws_other');
const SOMEONE_ELSES_TEAM = {
  ...TEAM,
  account: { ...ACCOUNT, accountId: 'acct_two' },
} satisfies CloudPlaceRef;
const P = localBrain(1);
const Q = cloudBrain(2);

const TOKEN = {
  accessToken: 'token-one',
  expiresAt: 4_102_444_800_000,
  clientId: 'desktop',
  issuer: CLOUD_SERVER,
};

function cloudRead(id: string, workspaceId: string) {
  return {
    kind: 'cloud',
    id,
    workspaceId,
    name: 'Q in Cloud',
    alias: 'q',
    description: '',
    audience: 'team',
    status: 'ready',
    origin: null,
    url: null,
    collabUrl: null,
    lastOpenedAt: null,
    owners: [],
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
  };
}

function rig({
  signedInAs = ACCOUNT.accountId,
  brainWorkspace = TEAM.workspaceId,
  availability = { kind: 'available' } as Awaited<
    ReturnType<AgentPlaceDeps['localBrain']>
  >['availability'],
  folder = '/brains/found-by-main' as string | null,
  mainKnows = ACCOUNT as CloudAccountRef | null,
}: {
  signedInAs?: string | null;
  brainWorkspace?: string;
  availability?: Awaited<ReturnType<AgentPlaceDeps['localBrain']>>['availability'];
  folder?: string | null;
  mainKnows?: CloudAccountRef | null;
} = {}) {
  const requests: { path: string; account: string | null }[] = [];
  const unreadable: string[] = [];
  const deps: AgentPlaceDeps = {
    signedInAccount: () => mainKnows,
    localBrain: async (id) => ({ id, name: 'P on this computer', availability }),
    brainFolder: async () => folder,
    cloud: cloudPlaceReads({
      account: () => ({
        apiToken: async () =>
          signedInAs === null
            ? { kind: 'signed-out' }
            : { kind: 'token', token: { ...TOKEN, accountId: signedInAs } },
      }),
      fetch: async (url, init) => {
        const { pathname } = new URL(url);
        requests.push({
          path: pathname,
          account: new Headers(init.headers).get('openknowledge-expected-principal-id'),
        });
        return pathname.startsWith('/v1/workspaces/')
          ? Response.json({
              kind: 'unknown-kind',
              id: pathname.slice('/v1/workspaces/'.length),
              alias: 'team',
              name: 'Team',
            })
          : Response.json(cloudRead(brainId(2), brainWorkspace));
      },
      unreadable: (reason) => unreadable.push(reason),
    }),
  };
  return {
    requests,
    unreadable,
    open: (host: string, from: Parameters<typeof resolveAgentPlace>[1]) =>
      resolveAgentPlace(host, from, deps),
  };
}

describe("the brains a window may open a chat of without showing them, from main's own records", () => {
  test('a local brain comes with the name and folder main found for it', async () => {
    await expect(rig().open(brainKey(P), THIS_COMPUTER)).resolves.toEqual({
      resolved: {
        identity: { kind: 'folder', projectId: P.brainId },
        name: 'P on this computer',
        folder: '/brains/found-by-main',
        cloudOrigin: undefined,
      },
      view: { kind: 'brain', brain: P, name: 'P on this computer' },
    });
  });

  test("a Cloud brain comes with the workspace and name Cloud gives, read as the window's account", async () => {
    const { open, requests } = rig();

    await expect(open(brainKey(Q), TEAM)).resolves.toEqual({
      resolved: {
        identity: { kind: 'cloud', workspaceId: 'ws_team', projectId: Q.brainId },
        name: 'Q in Cloud',
        folder: '/brains/found-by-main',
        cloudOrigin: CLOUD_SERVER,
      },
      view: {
        kind: 'brain',
        brain: {
          host: 'cloud',
          account: ACCOUNT,
          workspaceId: 'ws_team',
          brainId: Q.brainId,
        },
        name: 'Q in Cloud',
      },
    });
    expect(requests).toEqual([{ path: `/v1/brains/${brainId(2)}`, account: 'acct_one' }]);
  });

  test("the window's own Home opens, named by Cloud for a Cloud workspace", async () => {
    await expect(rig().open(homeKey(THIS_COMPUTER), THIS_COMPUTER)).resolves.toMatchObject({
      resolved: { identity: { kind: 'home', place: THIS_COMPUTER }, folder: null },
    });
    await expect(rig().open(homeKey(TEAM), TEAM)).resolves.toMatchObject({
      resolved: {
        identity: { kind: 'home', place: TEAM },
        name: 'Team',
        cloudOrigin: CLOUD_SERVER,
      },
      view: { kind: 'home', place: TEAM, name: 'Team' },
    });
  });

  test.for([
    ['a local brain, from a Cloud workspace', brainKey(P), TEAM, { kind: 'brain', brain: P }],
    [
      "this computer's Home, from a Cloud workspace",
      homeKey(THIS_COMPUTER),
      TEAM,
      { kind: 'home', place: THIS_COMPUTER },
    ],
    [
      'a Cloud brain, from this computer',
      brainKey(Q),
      THIS_COMPUTER,
      { kind: 'brain', brain: { ...TEAM, brainId: Q.brainId } },
    ],
    [
      "a Cloud workspace's Home, from this computer",
      homeKey(TEAM),
      THIS_COMPUTER,
      { kind: 'home', place: TEAM },
    ],
    [
      "another Cloud workspace's Home",
      homeKey(OTHER_TEAM),
      TEAM,
      { kind: 'home', place: OTHER_TEAM },
    ],
  ] as const)('opens %s', async ([, host, from, view]) => {
    await expect(rig().open(host, from)).resolves.toMatchObject({ view });
  });

  test('a brain of another workspace opens in the workspace Cloud keeps it in', async () => {
    await expect(
      rig({ brainWorkspace: OTHER_TEAM.workspaceId }).open(brainKey(Q), TEAM),
    ).resolves.toMatchObject({
      resolved: { identity: { kind: 'cloud', workspaceId: OTHER_TEAM.workspaceId } },
      view: { brain: { workspaceId: OTHER_TEAM.workspaceId, account: ACCOUNT } },
    });
  });

  const otherServer: BrainIdentity = CloudBrainIdentitySchema.parse({
    ...Q,
    server: 'https://elsewhere.example',
  });

  test.for([
    [
      'a Cloud brain, to a window on this computer that is signed out',
      brainKey(Q),
      THIS_COMPUTER,
      { mainKnows: null },
    ],
    ['a brain of another server', brainKey(otherServer), TEAM, {}],
    ["another account's Home", homeKey(SOMEONE_ELSES_TEAM), TEAM, {}],
    ['a Cloud brain once signed out', brainKey(Q), TEAM, { signedInAs: null }],
    ['a Cloud brain once signed in as someone else', brainKey(Q), TEAM, { signedInAs: 'acct_two' }],
    [
      'a local brain that cannot open',
      brainKey(P),
      THIS_COMPUTER,
      { availability: { kind: 'unavailable', reason: 'folder-missing' } },
    ],
    ['a local brain with no folder', brainKey(P), THIS_COMPUTER, { folder: null }],
    ['a name that is no brain', 'local', THIS_COMPUTER, {}],
  ] as const)('refuses %s', async ([, host, from, world]) => {
    await expect(rig(world).open(host, from)).resolves.toBeNull();
  });

  test.for([
    [null, 'signed-out'],
    ['acct_two', 'another-account'],
  ] as const)(
    'reports why Cloud could not be asked, signed in as %s',
    async ([signedInAs, reason]) => {
      const { open, unreadable, requests } = rig({ signedInAs });
      await open(brainKey(Q), TEAM);
      expect(unreadable).toEqual([reason]);
      expect(requests).toEqual([]);
    },
  );
});
