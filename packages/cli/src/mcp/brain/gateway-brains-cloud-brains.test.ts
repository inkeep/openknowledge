import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudAuthError } from '@inkeep/openknowledge-core/cloud-auth';
import { writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import { resolveFederated } from '@inkeep/openknowledge-server/brain-forwarding';
import {
  type FederatedBrain,
  type FederatedBrains,
  federatedBrainsOutputSchema,
  loadFederatedMcpFetch,
} from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { writeSyncedFolderRegistry } from '../../brain/synced-folder-registry.test-helper.ts';
import { cliCloudPointerPath, cliCloudStateDirectory } from '../../commands/pointer.ts';
import { PRE_RENAME_NPM_PACKAGE } from '../../npm-package.ts';
import { cloudTestToken } from './cloud-token.test-helper.ts';
import type { AskStartingPlace } from './federated-brains.ts';
import { createGatewayBrains } from './gateway-brains.ts';
import { createLocalBrains } from './local-brains.ts';
import { createCloudBrains } from './sqlite-bridge/cloud.ts';
import type { StartingPlace } from './starting-place.ts';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function cloudFrontDoor(catalog: readonly FederatedBrain[]) {
  const serve = await loadFederatedMcpFetch('0.0.0');
  const lists = { count: 0 };
  const skillsHints: unknown[] = [];
  const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = (await request.clone().json()) as {
      method?: string;
      params?: { name?: string; _meta?: Record<string, unknown> };
    };
    if (body.method === 'tools/call' && body.params?.name === 'brains') lists.count += 1;
    else if (body.method === 'tools/call')
      skillsHints.push(body.params?._meta?.['ai.openknowledge/skillsHint']);
    return serve(request, body, {
      list: async () => [...catalog],
      call: async () => ({ content: [] }),
    });
  }) as typeof fetch;
  return { send, lists, skillsHints };
}

async function backgroundHostView(
  catalog: readonly FederatedBrain[],
  startingPlace?: AskStartingPlace,
  signInReadable: () => boolean = () => true,
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-gateway-cloud-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeFederatedMcpPointer(root, {
    resource: 'https://cloud.example.com/mcp',
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const directory = join(root, 'projects', 'notes');
  mkdirSync(directory, { recursive: true });
  const notes: LocalBrainEntry = {
    kind: 'imported',
    scope: 'this-device',
    alias: 'notes',
    projectId: 'id-notes',
    directory,
    databasePath: join(directory, 'project.sqlite'),
    contentRoot: directory,
    projectRoot: directory,
    lockDir: join(directory, 'local'),
  };
  const listLocalBrains = vi.fn(() => [notes]);
  const door = await cloudFrontDoor(catalog);
  const cloud = createCloudBrains({
    home: root,
    fetch: door.send,
    readToken: async () => (signInReadable() ? cloudTestToken('user') : undefined),
    openSignIn: async () => false,
  });
  const callerScopes: (AbortSignal | undefined)[] = [];
  const brains = createGatewayBrains({
    local: createLocalBrains({
      discover: listLocalBrains,
      keepalive: false,
      log: () => undefined,
    }),
    discover: listLocalBrains,
    stateRoot: root,
    cloud: {
      ...cloud,
      call: (brain, call, callOptions) => {
        callerScopes.push(callOptions?.callerScope);
        return cloud.call(brain, call, callOptions);
      },
    },
    deferRemoteCatalog: true,
    ...(startingPlace === undefined ? {} : { startingPlace }),
  });
  cleanups.push(() => brains.close());
  return {
    root,
    projects: brains,
    view: brains.brainsFor({ cwd: root, connectionId: 'agent' }),
    listLocalBrains,
    door,
    callerScopes,
  };
}

test('a Cloud brain named by scope/name resolves from the online catalog without listing local brains, and a miss still lists them', async () => {
  const { view, listLocalBrains, door } = await backgroundHostView([
    { id: 'cloud-wine', scope: 'acme', name: 'wine' },
  ]);

  expect(await resolveFederated(view, 'acme/wine')).toEqual({
    ok: true,
    project: {
      id: 'cloud:acme/wine',
      projectId: 'cloud-wine',
      scope: 'acme',
      name: 'wine',
      displayName: 'wine',
    },
  });
  expect(door.lists.count).toBe(1);
  expect(listLocalBrains).not.toHaveBeenCalled();

  expect(await resolveFederated(view, 'acme/gone')).toMatchObject({
    ok: false,
    error: {
      code: 'unknown-brain',
      message: expect.stringContaining('Use one of: acme/wine, this-device/notes.'),
    },
  });
  expect(listLocalBrains).toHaveBeenCalled();
});

test('two online Cloud brains listed under one scope/name stay ambiguous', async () => {
  const { view } = await backgroundHostView([
    { id: 'cloud-wine-1', scope: 'acme', name: 'wine' },
    { id: 'cloud-wine-2', scope: 'acme', name: 'wine' },
  ]);

  expect(await resolveFederated(view, 'acme/wine')).toMatchObject({
    ok: false,
    error: { code: 'ambiguous-brain' },
  });
});

test('a Cloud brain resolved before the starting folder is checked waits for that check, so the first answer carries its notice', async () => {
  const place = Promise.withResolvers<StartingPlace | undefined>();
  const {
    root,
    projects: brains,
    view,
    door,
  } = await backgroundHostView([{ id: 'cloud-wine', scope: 'acme', name: 'wine' }], {
    ask: () => place.promise,
    generation: () => 'bindings',
  });
  expect(
    await resolveFederated(brains.brainsFor({ connectionId: 'catalog' }), 'acme/wine'),
  ).toMatchObject({ ok: true });

  const answered = resolveFederated(view, 'acme/wine').then((resolution) => ({
    resolution,
    notices: view.takeNotices?.() ?? [],
  }));
  await new Promise((resolve) => setImmediate(resolve));
  const drafts = join(root, 'drafts');
  place.resolve({ cwd: root, unimported: drafts });

  const { resolution, notices } = await answered;
  expect(resolution).toMatchObject({ ok: true, project: { id: 'cloud:acme/wine' } });
  expect(door.lists.count).toBe(1);
  expect(notices).toContainEqual(
    expect.stringContaining(`${drafts} is not one of your brains yet.`),
  );
});

async function agentConnectedTo(view: FederatedBrains) {
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://gateway.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), view);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  return client;
}

test('a Cloud call from a folder not synced with that brain attaches the skills hint without listing local brains, and one from its synced folder still checks them', async () => {
  const {
    root,
    projects: brains,
    listLocalBrains,
    door,
  } = await backgroundHostView([{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
  const synced = join(root, 'Wine');
  mkdirSync(synced);
  writeSyncedFolderRegistry(root, [
    { folder: synced, projectUrl: 'https://cloud.example.com/projects/cloud-wine' },
  ]);
  const exec = { name: 'exec', arguments: { command: 'ls', brain: 'acme/wine' } };

  const elsewhere = await agentConnectedTo(brains.brainsFor({ cwd: root, connectionId: 'a' }));
  await elsewhere.callTool(exec);
  expect(door.skillsHints).toEqual([{ kind: 'attach' }]);
  expect(listLocalBrains).not.toHaveBeenCalled();

  const inside = await agentConnectedTo(brains.brainsFor({ cwd: synced, connectionId: 'b' }));
  await inside.callTool(exec);
  expect(door.skillsHints).toEqual([{ kind: 'attach' }, { kind: 'omit', reason: 'folder-bound' }]);
  expect(listLocalBrains).toHaveBeenCalled();
});

test('a Cloud call from a local brain inside that Cloud brain synced folder attaches the skills hint', async () => {
  const {
    root,
    projects: brains,
    door,
  } = await backgroundHostView([{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
  writeSyncedFolderRegistry(root, [
    { folder: join(root, 'projects'), projectUrl: 'https://cloud.example.com/projects/cloud-wine' },
  ]);

  const nested = await agentConnectedTo(
    brains.brainsFor({ cwd: join(root, 'projects', 'notes'), connectionId: 'nested' }),
  );
  await nested.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'acme/wine' } });
  expect(door.skillsHints).toEqual([{ kind: 'attach' }]);
});

const brainlessExec = { name: 'exec', arguments: { command: 'ls' } };

describe('an agent whose default Cloud brain one unreadable sign-in leaves unresolved', () => {
  test.each([
    {
      defaultFrom: 'the synced folder it started in',
      scope: (root: string) => {
        const synced = join(root, 'Wine');
        mkdirSync(synced);
        writeSyncedFolderRegistry(root, [
          { folder: synced, projectUrl: 'https://cloud.example.com/projects/cloud-wine' },
        ]);
        return { cwd: synced, connectionId: 'agent' };
      },
    },
    {
      defaultFrom: 'its --brain pin',
      scope: () => ({ pinned: 'acme/wine', connectionId: 'agent' }),
    },
  ])(
    'keeps its caller scope when the default from $defaultFrom comes back as the same brain',
    async ({ scope }) => {
      let readable = true;
      const {
        root,
        projects: brains,
        callerScopes,
      } = await backgroundHostView(
        [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }],
        undefined,
        () => readable,
      );
      const view = brains.brainsFor(scope(root));
      const agent = await agentConnectedTo(view);

      await agent.callTool(brainlessExec);
      expect(callerScopes).toHaveLength(1);
      const [first] = callerScopes;
      expect(first).toBeInstanceOf(AbortSignal);

      readable = false;
      await view.list({ fresh: true });
      expect(await view.current?.()).toBeUndefined();

      readable = true;
      await agent.callTool(brainlessExec);
      expect(callerScopes).toHaveLength(2);
      expect(first?.aborted).toBe(false);
      expect(callerScopes[1]).toBe(first);
    },
  );

  test('retires its caller scope when the default comes back as a different brain', async () => {
    let readable = true;
    const catalog: FederatedBrain[] = [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }];
    const { projects: brains, callerScopes } = await backgroundHostView(
      catalog,
      undefined,
      () => readable,
    );
    const view = brains.brainsFor({ pinned: 'acme/wine', connectionId: 'agent' });
    const agent = await agentConnectedTo(view);

    await agent.callTool(brainlessExec);
    expect(callerScopes).toHaveLength(1);
    const [first] = callerScopes;
    expect(first).toBeInstanceOf(AbortSignal);

    readable = false;
    await view.list({ fresh: true });
    expect(await view.current?.()).toBeUndefined();

    catalog.splice(0, 1, { id: 'cloud-wine-recreated', scope: 'acme', name: 'wine' });
    readable = true;
    await agent.callTool(brainlessExec);
    expect(callerScopes).toHaveLength(2);
    expect(first?.aborted).toBe(true);
    expect(callerScopes[1]).toBeInstanceOf(AbortSignal);
    expect(callerScopes[1]).not.toBe(first);
    expect(callerScopes[1]?.aborted).toBe(false);
  });
});

const migrationGuide = 'https://openknowledge.com/docs/migrate/v0-to-v1';
const listBrains = { name: 'brains', arguments: { op: { kind: 'list' } } };

async function upgradingGateway(
  signedIn: boolean | 'cli',
  catalog: readonly FederatedBrain[] | 'offline' | 'unavailable' | 'needs-renewal' = [],
  discover: () => LocalBrainEntry[] = () => [],
  aliasOwner?: (name: string) => string | undefined,
) {
  const home = mkdtempSync(join(tmpdir(), 'ok-upgrade-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.ok'));
  writeFileSync(join(home, '.ok/config.yml'), '');
  const pointer = {
    resource: 'https://cloud.example.com/mcp',
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  };
  if (signedIn === 'cli') {
    mkdirSync(cliCloudStateDirectory(home), { recursive: true });
    writeFileSync(cliCloudPointerPath(home), JSON.stringify(pointer));
  } else if (signedIn) writeFederatedMcpPointer(home, pointer);
  const door = await cloudFrontDoor(typeof catalog === 'string' ? [] : catalog);
  const cloud = createCloudBrains({
    home,
    fetch: door.send,
    readToken: async () => {
      if (catalog === 'offline') throw new CloudAuthError('cloud-unreachable', 'offline');
      if (catalog === 'unavailable')
        throw new CloudAuthError('cloud-incompatible', 'update required');
      if (catalog === 'needs-renewal') return undefined;
      return cloudTestToken('user');
    },
    ...(signedIn === 'cli' ? { cliSignIn: async () => undefined } : {}),
    openSignIn: async () => false,
  });
  const release = Promise.withResolvers<void>();
  const pending: Promise<FederatedBrain[]>[] = [];
  const gateway = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false, aliasOwner }),
    discover,
    stateRoot: join(home, '.openknowledge'),
    deferRemoteCatalog: true,
    cloud: {
      ...cloud,
      list(options) {
        const work = release.promise.then(() => cloud.list(options));
        pending.push(work);
        return work;
      },
    },
  });
  const settle = async () => {
    release.resolve();
    await Promise.all(pending);
  };
  cleanups.push(() => gateway.close(), settle);
  const view = gateway.brainsFor({ connectionId: 'agent' });
  return { agent: await agentConnectedTo(view), view, gateway, cloud, settle };
}

test('the first signed-out gateway list offers v0 guidance while Cloud is loading', async () => {
  const { agent, cloud, view } = await upgradingGateway(false);
  const reply = await agent.callTool(listBrains);
  expect(cloud.settled()).toBeUndefined();
  expect(reply.structuredContent).toMatchObject({
    brains: [],
    notices: expect.arrayContaining([
      expect.stringContaining('still loading'),
      expect.stringContaining(migrationGuide),
      expect.stringContaining(`npx -y ${PRE_RENAME_NPM_PACKAGE}@0 mcp --no-bundle-proxy`),
    ]),
  });
  expect(view.notices?.('acme/wiki')).toEqual(view.takeNotices?.());
});

test('the brains example fetches the Cloud page after the local page', async () => {
  const { agent, settle } = await upgradingGateway(
    true,
    [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }],
    () => [localNotes],
  );
  const { tools } = await agent.listTools();
  const description = tools.find((tool) => tool.name === 'brains')?.description;
  const example = description?.match(/`(\{[^`]+\})`/)?.[1];
  assert(example);
  const first = await agent.callTool({ name: 'brains', arguments: {} });
  expect(first.structuredContent).toMatchObject({
    brains: [{ qualifiedName: 'this-device/notes' }],
    nextCursor: 'cloud',
  });
  await settle();
  const next = await agent.callTool({
    name: 'brains',
    arguments: JSON.parse(example),
  });
  expect(next.structuredContent).toMatchObject({
    brains: [{ qualifiedName: 'acme/wine' }],
    nextCursor: null,
  });
});

test.each([0, 1])(
  'signed-in v0 guidance waits for an online catalog with %i brains',
  async (count) => {
    const catalog = count === 0 ? [] : [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }];
    const { agent, cloud, settle } = await upgradingGateway(true, catalog);
    const first = await agent.callTool(listBrains);
    const firstPage = federatedBrainsOutputSchema.parse(first.structuredContent);
    expect(cloud.settled()).toBeUndefined();
    expect(first.structuredContent).toMatchObject({
      complete: false,
      nextCursor: expect.any(String),
    });
    expect(firstPage.notices).toContainEqual(expect.stringContaining('still loading'));
    expect(firstPage.notices).not.toContainEqual(expect.stringContaining(migrationGuide));
    await settle();
    expect(cloud.settled()?.reach).toBe('online');
    const next = await agent.callTool({
      name: 'brains',
      arguments: { op: { kind: 'list', cursor: firstPage.nextCursor } },
    });
    expect(next.structuredContent).toMatchObject({ complete: true, nextCursor: null });
    const nextPage = federatedBrainsOutputSchema.parse(next.structuredContent);
    expect(nextPage.brains).toHaveLength(count);
    if (count === 0)
      expect(nextPage.notices).toContainEqual(expect.stringContaining(migrationGuide));
    else expect(nextPage.notices ?? []).not.toContainEqual(expect.stringContaining(migrationGuide));
  },
);

test.each(['offline', 'unavailable'] as const)(
  'an %s catalog cannot establish v0 migration eligibility',
  async (reach) => {
    const { agent, cloud, settle, view } = await upgradingGateway(true, reach);
    const first = await agent.callTool(listBrains);
    const firstPage = federatedBrainsOutputSchema.parse(first.structuredContent);
    await settle();
    expect(cloud.settled()?.reach).toBe(reach);
    expect(view.notices?.()).not.toContainEqual(expect.stringContaining(migrationGuide));
    assert(typeof firstPage.nextCursor === 'string');
    const rest = await agent.callTool({
      name: 'brains',
      arguments: { op: { kind: 'list', cursor: firstPage.nextCursor } },
    });
    expect(rest.structuredContent).toMatchObject({
      complete: false,
      nextCursor: null,
      notices: [expect.any(String)],
    });
  },
);

test.each([
  ['app', true, 'needs renewing'],
  ['CLI', 'cli', 'is not signed in'],
] as const)(
  'a saved %s sign-in that no longer works is not an empty Cloud library',
  async (_source, signedIn, notice) => {
    const { agent, cloud, settle } = await upgradingGateway(signedIn, 'needs-renewal');
    await agent.callTool(listBrains);
    await settle();
    expect(cloud.settled()?.reach).toBe('signed-out');
    const reply = await agent.callTool(listBrains);
    const replyPage = federatedBrainsOutputSchema.parse(reply.structuredContent);
    expect(reply.structuredContent).toMatchObject({ complete: false, nextCursor: null });
    expect(replyPage.notices).toContainEqual(expect.stringContaining(notice));
    expect(replyPage.notices).not.toContainEqual(expect.stringContaining(migrationGuide));
  },
);

const localNotes: LocalBrainEntry = {
  kind: 'imported',
  scope: 'this-device',
  alias: 'notes',
  projectId: 'id-notes',
  directory: '/state/brains/id-notes',
  databasePath: '/state/brains/id-notes/project.sqlite',
  contentRoot: '/work/notes',
};

test('local answers carry folder notices once and leave sign-in advice for missing brains and lists', async () => {
  const moved = 'The folder at /work/archive is no longer the imported brain.';
  const { agent, settle } = await upgradingGateway(false, [], () => [
    localNotes,
    { kind: 'unavailable', reason: 'folder-changed', directory: '/work/archive', message: moved },
  ]);
  await settle();
  const search = (brain: string) =>
    agent.callTool({ name: 'search', arguments: { brain, query: 'orchard' } });
  const local = await search('notes');
  expect(local.structuredContent).toMatchObject({ error: { code: 'brain-root-unknown' } });
  expect(local.content.slice(1)).toEqual([{ type: 'text', text: moved }]);
  const unknown = await search('absent');
  expect(unknown.structuredContent).toMatchObject({
    error: { code: 'unknown-brain', message: expect.stringContaining('Not signed in') },
  });
  expect(unknown.content.slice(1)).toEqual([
    { type: 'text', text: expect.stringContaining('is not signed in') },
  ]);
  expect((await search('this-device/notes')).content.slice(1)).toEqual([]);
  expect((await search('absent')).content.slice(1)).toEqual([]);
  expect((await agent.callTool(listBrains)).structuredContent).toMatchObject({
    notices: expect.arrayContaining([expect.stringContaining('is not signed in')]),
  });
});

test('a list that starts before a local brain has answered does not end complete without it', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  cleanups.push(() => void vi.useRealTimers());
  let notes: LocalBrainEntry = {
    kind: 'unavailable',
    reason: 'not-answered',
    directory: '/state/brains/id-notes',
    alias: 'notes',
    projectId: 'id-notes',
    message: 'The folder /work/notes has not answered yet.',
  };
  const { agent, settle } = await upgradingGateway(
    true,
    [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }],
    () => [notes],
  );
  await settle();
  const names: string[] = [];
  let page: Record<string, unknown> | undefined;
  do {
    const cursor = page?.nextCursor;
    const reply = await agent.callTool({
      name: 'brains',
      arguments: { op: { kind: 'list', ...(typeof cursor === 'string' ? { cursor } : {}) } },
    });
    page = reply.structuredContent as Record<string, unknown>;
    names.push(...(page.brains as { readonly name: string }[]).map(({ name }) => name));
    notes = localNotes;
    vi.setSystemTime(Date.now() + 60_000);
  } while (page.nextCursor !== null);
  expect({ names, complete: page.complete, notices: page.notices }).toEqual({
    names: ['wine'],
    complete: false,
    notices: [expect.stringContaining('/work/notes has not answered yet')],
  });
});

test('while a saved sign-in no longer works, a short name picks a local brain only when it is pinned', async () => {
  const { agent, gateway, settle } = await upgradingGateway(true, 'needs-renewal', () => [
    localNotes,
  ]);
  await settle();
  const run = (brain: string) =>
    agent.callTool({ name: 'exec', arguments: { command: 'pwd', brain } });
  expect(await run('notes')).toMatchObject({
    structuredContent: {
      error: {
        code: 'ambiguous-brain',
        message: expect.stringContaining('`this-device/notes`'),
      },
    },
  });
  expect(JSON.stringify((await run('this-device/notes')).content)).toContain('brain-root-unknown');
  expect(await gateway.brainsFor({ pinned: 'notes' }).resolve?.('notes')).toMatchObject({
    ok: true,
    project: { id: 'id-notes' },
  });
});

test('while a saved sign-in no longer works, a former short name is refused, even for the pinned brain', async () => {
  const renamedNotes: LocalBrainEntry = {
    ...localNotes,
    alias: 'handbook',
    name: 'Handbook',
  };
  const { gateway, settle } = await upgradingGateway(
    true,
    'needs-renewal',
    () => [renamedNotes],
    (name) => (name === 'notes' ? renamedNotes.projectId : undefined),
  );
  await settle();
  for (const scope of [{}, { pinned: 'notes' }, { pinned: 'handbook' }])
    expect(await gateway.brainsFor(scope).resolve?.('notes'), JSON.stringify(scope)).toMatchObject({
      ok: false,
      error: { code: 'ambiguous-brain' },
    });
  expect(
    await gateway.brainsFor({ pinned: 'handbook' }).resolve?.('this-device/handbook'),
  ).toMatchObject({ ok: true, project: { id: 'id-notes' } });
});

test('when the cloud list fails, a former short name goes to a cloud brain known to hold it, or is refused, even for the pinned brain', async () => {
  const renamedNotes: LocalBrainEntry = {
    ...localNotes,
    alias: 'handbook',
    name: 'Handbook',
  };
  const cloudNotes: FederatedBrain = { id: 'cloud-notes', scope: 'acme', name: 'notes' };
  let committed: FederatedBrain[] = [];
  const gateway = createGatewayBrains({
    local: createLocalBrains({
      discover: () => [renamedNotes],
      keepalive: false,
      aliasOwner: (name) => (name === 'notes' ? renamedNotes.projectId : undefined),
    }),
    discover: () => [renamedNotes],
    cloud: {
      owns: (brain) => brain.scope === 'acme',
      list: async () => [],
      committed: () => committed,
      complete: () => false,
      settled: () => ({ reach: 'unavailable', retryable: true }),
      signedOutHint: 'Sign in to Cloud.',
      outcomeId: () => 0,
      bound: () => undefined,
      notice: () => 'down',
      findById: async () => undefined,
      call: async () => ({ content: [] }),
    },
  });
  cleanups.push(() => gateway.close());
  const inHandbook = gateway.brainsFor({ pinned: 'this-device/handbook' });
  expect(await inHandbook.resolve?.(undefined)).toMatchObject({
    ok: true,
    project: { id: 'id-notes' },
  });
  expect(await inHandbook.resolve?.('notes')).toMatchObject({
    ok: false,
    error: { code: 'ambiguous-brain' },
  });
  committed = [cloudNotes];
  expect(await inHandbook.resolve?.('notes')).toMatchObject({
    ok: true,
    project: { id: 'cloud-notes', scope: 'acme', name: 'notes' },
  });
});

test('a first unresolved gateway exec includes the v0 migration routes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-empty-gateway-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'notes');
  mkdirSync(join(cwd, '.ok'), { recursive: true });
  const discover = () => [];
  const gateway = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false }),
    discover,
    stateRoot: join(home, '.openknowledge'),
  });
  cleanups.push(() => gateway.close());
  const agent = await agentConnectedTo(gateway.brainsFor({ cwd }));
  const result = await agent.callTool(brainlessExec);
  expect(result.structuredContent).toMatchObject({
    error: { code: 'brain-required', message: expect.stringContaining(migrationGuide) },
  });
  expect(result.structuredContent).toMatchObject({
    error: {
      message: expect.stringContaining(`npx -y ${PRE_RENAME_NPM_PACKAGE}@0 mcp --no-bundle-proxy`),
    },
  });
});
