import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import type { SignedInAccount } from '@inkeep/openknowledge-core/cloud-auth';
import { mintChatGatewayToken } from '@inkeep/openknowledge-core/cloud-token-client';
import {
  backgroundHostPaths,
  SPAWN_STARTUP_DEADLINE_MS,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { catalogAccount, tokenSubject } from '../../brain/token-subject.ts';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import {
  cachedDiscoveryCatalog,
  writeBrainIndex,
} from '../../integrations/discovery-skill-index.ts';
import { cloudTestToken } from '../../mcp/brain/cloud-token.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';

const accountListeners = vi.hoisted((): ((origin: string, signedIn: boolean) => void)[] => []);
const signedInAccountListeners = vi.hoisted(
  (): ((origin: string, account: SignedInAccount | null) => void)[] => [],
);
const startup = vi.hoisted(() => ({ announce: undefined as (() => void) | undefined }));
const cloud = vi.hoisted(() => ({
  account: undefined as string | undefined,
  asked: [] as (string | undefined)[],
  tokens: new Map<string | undefined, Promise<void>>(),
  answers: new Map<string | undefined, Promise<void>>(),
}));

vi.mock('../auth/host-auth.ts', () => ({
  startHostCloudAuth: async () => ({
    frontDoor: {
      onAccountChange: (listener: (origin: string, signedIn: boolean) => void) => {
        accountListeners.push(listener);
        return () => undefined;
      },
      onSignedInAccountChange: (
        listener: (origin: string, account: SignedInAccount | null) => void,
      ) => {
        signedInAccountListeners.push(listener);
        if (signedInAccountListeners.length === 1) queueMicrotask(() => startup.announce?.());
        return () => undefined;
      },
      apiToken: async () => {
        const { account } = cloud;
        await cloud.tokens.get(account);
        return account === undefined
          ? { kind: 'unavailable' }
          : { kind: 'token', token: { accessToken: cloudTestToken(account), accountId: account } };
      },
    },
    cloudReachable: async () => ({ reachable: true }),
    keyringService: 'test',
    handlers: {},
    connectionClosed: () => undefined,
    tokenSocket: undefined,
    passedOver: [],
    close: async () => undefined,
  }),
}));

vi.mock('@inkeep/openknowledge-server/brain-mcp', async (importOriginal) => {
  const original = await importOriginal<typeof import('@inkeep/openknowledge-server/brain-mcp')>();
  const federatedTools = await original.loadFederatedTools();
  return {
    ...original,
    loadFederatedTools: async () => ({
      ...federatedTools,
      forwardToolCall: async (
        _fetch: unknown,
        _url: unknown,
        headers: { readonly authorization: string },
        call: { readonly tool: string },
      ) => {
        const account = tokenSubject(headers.authorization);
        const name = `${account}-notes`;
        if (call.tool === 'exec') {
          const ran = {
            stdout: `${name}\n`,
            exitCode: 0,
            cwd: '/',
            enrichedPaths: [],
            wrote: [],
            unchanged: [],
            advisories: [],
          };
          return { content: [{ type: 'text', text: ran.stdout }], structuredContent: ran };
        }
        cloud.asked.push(account);
        await cloud.answers.get(account);
        return {
          structuredContent: { brains: [{ id: name, name, qualifiedName: `acme/${name}` }] },
        };
      },
    }),
  };
});

const { runBackgroundHost } = await import('./run-host.ts');

const product = DESKTOP_PRODUCTS.beta;
const origin = 'https://cloud.example';
const pointer = {
  resource: `${origin}/v1/mcp`,
  issuer: 'https://issuer.example/auth',
  keyringService: 'test',
};

let hostHome: HostHome;
let host: Awaited<ReturnType<typeof runBackgroundHost>> | undefined;

beforeEach(() => {
  hostHome = createHostHome();
  accountListeners.length = 0;
  signedInAccountListeners.length = 0;
  startup.announce = undefined;
  cloud.account = undefined;
  cloud.asked.length = 0;
  cloud.tokens.clear();
  cloud.answers.clear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (host && typeof host !== 'string') await host.stop('stop');
  host = undefined;
  hostHome.remove();
});

async function startHost() {
  host = await runBackgroundHost({
    kind: 'app',
    trigger: 'app',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'beta',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
  return host;
}

const announceSignIn = (accountId: string, from = origin) => {
  for (const listener of signedInAccountListeners)
    listener(from, { status: 'signed-in', accountId, email: null, saved: true });
};

const savedBrains = () => {
  const saved = cachedDiscoveryCatalog(hostHome.home, product);
  return saved.kind === 'complete'
    ? saved.projects.map((brain) => brain.qualifiedName)
    : saved.kind;
};

const brainsBecome = (expected: readonly string[]) =>
  vi.waitFor(() => expect(savedBrains()).toEqual(expected), { timeout: 5_000 });

const signIn = async (accountId: string) => {
  writeFederatedMcpPointer(hostHome.home, pointer);
  cloud.account = accountId;
  for (const listener of accountListeners) listener(origin, true);
  await vi.waitFor(() => expect(cloud.asked.at(-1)).toBe(accountId), { timeout: 5_000 });
  announceSignIn(accountId);
};

const signOut = () => {
  writeFederatedMcpPointer(hostHome.home, null);
  cloud.account = undefined;
  for (const listener of accountListeners) listener(origin, false);
};

test('a sign-out in the host clears the account brain names from the installed skill', async () => {
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { refreshDiscoverySkillIndex } = await import(
    '../../integrations/discovery-skill-index.ts'
  );
  const shipped = readFileSync(
    join(import.meta.dirname, '../../../../server/assets/skills/discovery/SKILL.md'),
    'utf8',
  )
    .replaceAll('OpenKnowledge Cloud app', 'OpenKnowledge Beta app')
    .replaceAll('openknowledge-cloud', 'openknowledge-beta');
  const dir = join(hostHome.home, '.claude', 'skills', 'openknowledge');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  writeFileSync(file, shipped);
  refreshDiscoverySkillIndex({
    home: hostHome.home,
    env: {},
    shippedSkillMd: shipped,
    channel: 'beta',
    catalog: {
      kind: 'complete',
      account: 'alice',
      projects: [{ name: 'alice-private', qualifiedName: 'acme/alice-private' }],
    },
  });
  expect(readFileSync(file, 'utf8')).toContain('alice-private');

  await startHost();
  for (const listener of accountListeners) listener('https://cloud.example', false);

  await vi.waitFor(() => expect(readFileSync(file, 'utf8')).not.toContain('alice-private'));
}, 40_000);

test('when another account signs in at the same origin, its brains replace the saved list', async () => {
  await startHost();
  await signIn('alice');
  await brainsBecome(['acme/alice-notes']);

  cloud.account = 'bob';
  announceSignIn('bob');

  expect(savedBrains()).toBe('signed-out');
  await brainsBecome(['acme/bob-notes']);
}, 40_000);

test.for([
  { announced: 'the same account at the same origin', accountId: 'alice', from: origin },
  { announced: 'an account at another origin', accountId: 'bob', from: 'https://other.example' },
])(
  'a sign-in announced for $announced keeps the saved list',
  { timeout: 40_000 },
  async ({ accountId, from }) => {
    await startHost();
    await signIn('alice');
    await brainsBecome(['acme/alice-notes']);

    announceSignIn(accountId, from);

    expect(savedBrains()).toEqual(['acme/alice-notes']);
  },
);

test.for([
  { when: 'for the first time', before: [] },
  { when: 'after another account signed out', before: ['bob'] },
])(
  'an account that signs in $when has its brains listed once, however often it is announced',
  { timeout: 40_000 },
  async ({ before }) => {
    await startHost();
    for (const earlier of before) {
      await signIn(earlier);
      await brainsBecome([`acme/${earlier}-notes`]);
      signOut();
    }
    const aliceAnswer = Promise.withResolvers<void>();
    cloud.answers.set('alice', aliceAnswer.promise);

    await signIn('alice');
    announceSignIn('alice');
    aliceAnswer.resolve();

    await brainsBecome(['acme/alice-notes']);
    expect(cloud.asked).toEqual([...before, 'alice']);
  },
);

test('a list still loading for the account before does not become the saved list', async () => {
  const aliceAnswer = Promise.withResolvers<void>();
  const bobToken = Promise.withResolvers<void>();
  cloud.answers.set('alice', aliceAnswer.promise);
  cloud.tokens.set('bob', bobToken.promise);
  await startHost();
  await signIn('alice');

  cloud.account = 'bob';
  announceSignIn('bob');
  aliceAnswer.resolve();
  await setImmediate();

  expect(savedBrains()).toBe('signed-out');
  bobToken.resolve();
  await brainsBecome(['acme/bob-notes']);
}, 40_000);

test('an account that signs in while no list is saved gets its brains listed', async () => {
  await startHost();
  await signIn('alice');
  await brainsBecome(['acme/alice-notes']);
  cloud.account = undefined;
  announceSignIn('bob');
  expect(savedBrains()).toBe('signed-out');

  cloud.account = 'alice';
  announceSignIn('alice');

  await brainsBecome(['acme/alice-notes']);
}, 40_000);

test('an account announced while the host starts replaces the list saved for another account', async () => {
  writeFederatedMcpPointer(hostHome.home, pointer);
  writeBrainIndex(
    hostHome.home,
    {
      kind: 'complete',
      account: catalogAccount(pointer, 'alice'),
      projects: [{ name: 'alice-notes', qualifiedName: 'acme/alice-notes' }],
    },
    product,
  );
  cloud.account = 'bob';
  const announced = vi.fn(() => announceSignIn('bob'));
  startup.announce = announced;

  await startHost();

  expect(announced).toHaveBeenCalledOnce();
  await brainsBecome(['acme/bob-notes']);
}, 40_000);

const gatewayRequest = async (
  started: Awaited<ReturnType<typeof startHost>>,
  body: Record<string, unknown>,
  accountId?: string,
) => {
  const bearer = readFileSync(started.paths.tokenPath, 'utf8').trim();
  const token =
    accountId === undefined
      ? bearer
      : mintChatGatewayToken(bearer, { threadId: 'thread-1', accountId });
  const response = await fetch(`${started.url}/mcp`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
  });
  expect(response.status).toBe(200);
  return response.text();
};

const toolList = (started: Awaited<ReturnType<typeof startHost>>, accountId: string) =>
  gatewayRequest(started, { method: 'tools/list' }, accountId);

const toolCall = (
  started: Awaited<ReturnType<typeof startHost>>,
  accountId: string | undefined,
  name: string,
  args: Record<string, unknown>,
) =>
  gatewayRequest(started, { method: 'tools/call', params: { name, arguments: args } }, accountId);

const switchedToBob = async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
  await createLocalFolderBrain('field-notes', {
    stateRoot: backgroundHostPaths(product, hostHome.home).stateRoot,
    home: hostHome.home,
  });
  const started = await startHost();
  await signIn('alice');
  cloud.account = 'bob';
  announceSignIn('bob');
  await brainsBecome(['acme/bob-notes']);
  await vi.waitFor(async () => expect(await toolList(started, 'bob')).toContain('bob-notes'), {
    timeout: 5_000,
  });
  return started;
};

test("a chat's tool list names its local brains and no Cloud brain of the account the app switched to", async () => {
  const started = await switchedToBob();
  const alice = await toolList(started, 'alice');
  expect(alice).toContain('field-notes');
  expect(alice).not.toContain('bob-notes');
}, 40_000);

test("a chat's tool list keeps its local brains while the app's Cloud token is slow to read", async () => {
  const started = await switchedToBob();
  cloud.tokens.set('bob', new Promise<void>(() => undefined));
  const alice = await toolList(started, 'alice');
  expect(alice).toContain('field-notes');
  expect(alice).not.toContain('bob-notes');
}, 40_000);

test('a refused Cloud listing is not reported again on later calls that ran', async () => {
  const started = await switchedToBob();
  const refused = 'is not signed in to it now';
  expect(await toolCall(started, 'alice', 'brains', {})).toContain(refused);
  const local = await toolCall(started, 'alice', 'exec', { brain: 'field-notes', command: 'ls' });
  expect(local).toContain('this-device/field-notes');
  expect(local).not.toContain(refused);
  cloud.account = 'alice';
  announceSignIn('alice');
  await brainsBecome(['acme/alice-notes']);
  const recovered = await toolCall(started, 'alice', 'exec', {
    brain: 'acme/alice-notes',
    command: 'ls',
  });
  expect(recovered).toContain('alice-notes');
  expect(recovered).not.toContain(refused);
}, 40_000);

test('a signed-out host leaves sign-in advice out of an answer from a local brain', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
  await createLocalFolderBrain('field-notes', {
    stateRoot: backgroundHostPaths(product, hostHome.home).stateRoot,
    home: hostHome.home,
  });
  const started = await startHost();
  const advice = 'Cloud brains are not listed:';
  await vi.waitFor(
    async () => {
      const listed = await toolCall(started, undefined, 'brains', {});
      expect(listed).toContain('this-device/field-notes');
      expect(listed).toContain(advice);
    },
    { timeout: SPAWN_STARTUP_DEADLINE_MS },
  );
  const local = await toolCall(started, undefined, 'exec', { brain: 'field-notes', command: 'ls' });
  expect(local).toContain('this-device/field-notes');
  expect(local).not.toContain(advice);
  expect(await toolCall(started, undefined, 'exec', { brain: 'absent', command: 'ls' })).toContain(
    advice,
  );
}, 40_000);

test('an unscoped request to a host a chat started is not treated as that chat', async () => {
  const { chmodSync, readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const signInFile = join(hostHome.home, 'chat-sign-in.json');
  writeFileSync(
    signInFile,
    JSON.stringify({ accountId: 'alice', accountEmail: 'alice@example.com' }),
  );
  chmodSync(signInFile, 0o600);
  vi.stubEnv('OK_CLOUD_SIGN_IN_FILE', signInFile);
  const started = await startHost();
  const bearer = readFileSync(started.paths.tokenPath, 'utf8').trim();
  const listNotices = async () => {
    const response = await fetch(`${started.url}/mcp`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'brains', arguments: {} },
      }),
    });
    return response.text();
  };
  let settled = '';
  await vi.waitFor(
    async () => {
      settled = await listNotices();
      expect(settled).toContain('Cloud brains are not listed:');
    },
    { timeout: 5_000 },
  );
  expect(settled).not.toContain('belongs to the Cloud account');
}, 40_000);
