import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CreateLocalBrainRequest } from '@inkeep/openknowledge-core/server';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import * as localBrainModule from '@inkeep/openknowledge-local-brain';
import { resolveFederated } from '@inkeep/openknowledge-server/brain-forwarding';
import type { FederatedBrain } from '@inkeep/openknowledge-server/brain-mcp';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  createLocalFolderBrain,
  refuseBrainRecords,
} from '../../background-host/testing/local-folder-brain.test-helper.ts';
import { createGatewayBrains } from './gateway-brains.ts';
import { createLocalBrains } from './local-brains.ts';

let root: string;
let entries: LocalBrainEntry[];

function imported(alias: string): LocalBrainEntry {
  const directory = join(root, alias);
  mkdirSync(directory, { recursive: true });
  return {
    kind: 'imported',
    scope: 'this-device',
    alias,
    projectId: `id-${alias}`,
    directory,
    databasePath: join(directory, 'project.sqlite'),
    contentRoot: directory,
    projectRoot: directory,
    lockDir: join(directory, 'local'),
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-gateway-projects-')));
  entries = [imported('notes'), imported('wiki')];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function gateway(maxViews?: number) {
  const discover = () => entries;
  const local = createLocalBrains({ discover, keepalive: false, log: () => undefined });
  return createGatewayBrains({
    local,
    discover,
    stateRoot: root,
    ...(maxViews !== undefined ? { maxViews } : {}),
  });
}

test('each working directory gets its own default brain from one shared set', async () => {
  const brains = gateway();
  const inNotes = brains.brainsFor({ cwd: join(root, 'notes') });
  const inWiki = brains.brainsFor({ cwd: join(root, 'wiki') });
  const nowhere = brains.brainsFor({});
  expect((await inNotes.current?.())?.name).toBe('notes');
  expect((await inWiki.current?.())?.name).toBe('wiki');
  expect(await nowhere.current?.()).toBeUndefined();
  expect((await nowhere.list({ fresh: false })).map((brain) => brain.name)).toEqual([
    'notes',
    'wiki',
  ]);
});

test('a pinned brain wins over the working directory', async () => {
  const brains = gateway();
  const view = brains.brainsFor({ cwd: join(root, 'notes'), pinned: 'wiki' });
  expect((await view.current?.())?.name).toBe('wiki');
});

test('a brain pinned by id wins over the working directory', async () => {
  const brains = gateway();
  const view = brains.brainsFor({ cwd: join(root, 'notes'), pinnedId: 'id-wiki' });
  expect((await view.current?.())?.name).toBe('wiki');
});

test('one scope reuses its view and another connection gets its own notices', () => {
  const brains = gateway();
  const first = brains.brainsFor({ cwd: join(root, 'notes'), connectionId: 'a' });
  expect(brains.brainsFor({ cwd: join(root, 'notes'), connectionId: 'a' })).toBe(first);
  expect(brains.brainsFor({ cwd: join(root, 'notes'), connectionId: 'b' })).not.toBe(first);
});

test('views beyond the cap are dropped oldest first and rebuilt on demand', () => {
  const brains = gateway(2);
  const a = brains.brainsFor({ connectionId: 'a' });
  const b = brains.brainsFor({ connectionId: 'b' });
  brains.brainsFor({ connectionId: 'a' });
  brains.brainsFor({ connectionId: 'c' });
  expect(brains.brainsFor({ connectionId: 'a' })).toBe(a);
  expect(brains.brainsFor({ connectionId: 'b' })).not.toBe(b);
});

test('closing a view leaves the shared brains serving other views', async () => {
  const brains = gateway();
  const view = brains.brainsFor({ cwd: join(root, 'notes') }) as { close?(): Promise<void> };
  await view.close?.();
  const other = brains.brainsFor({ cwd: join(root, 'wiki') });
  expect((await other.current?.())?.name).toBe('wiki');
});

test('background gateway views return local brains before Cloud catalog refresh', async () => {
  const localReady = Promise.withResolvers<void>();
  const local = createLocalBrains({
    discover: () => {
      localReady.resolve();
      return entries;
    },
    keepalive: false,
    log: () => undefined,
  });
  const brains = createGatewayBrains({
    local,
    discover: () => {
      localReady.resolve();
      return entries;
    },
    stateRoot: root,
    deferRemoteCatalog: true,
    cloud: {
      owns: () => false,
      list: () => new Promise(() => undefined),
      notice: () => undefined,
      signedOutHint: 'Sign in to Cloud.',
      complete: () => false,
      settled: () => undefined,
      outcomeId: () => 0,
      committed: () => [],
      bound: () => undefined,
      call: async () => {
        throw new Error('This test does not forward Cloud tool calls');
      },
    },
  });
  try {
    const listing = brains.brainsFor({}).list({ fresh: true });
    await localReady.promise;
    await Promise.resolve();
    expect(await listing).toEqual([
      expect.objectContaining({ name: 'notes' }),
      expect.objectContaining({ name: 'wiki' }),
    ]);
  } finally {
    await brains.close();
  }
});

function cloudCatalog(
  complete: boolean,
  list: (options: { readonly fresh?: boolean }) => FederatedBrain[] = () => [],
) {
  return {
    owns: () => false,
    list: async (options: { readonly fresh?: boolean }) => list(options),
    notice: () => undefined,
    signedOutHint: 'Sign in to Cloud.',
    complete: () => complete,
    settled: () => undefined,
    outcomeId: () => 0,
    committed: (): readonly FederatedBrain[] => [],
    bound: () => undefined,
    call: async () => {
      throw new Error('This test does not forward Cloud tool calls');
    },
  };
}

test.each([
  { reason: 'folder-missing', message: 'The folder is missing.' },
  {
    reason: 'converted',
    conversionState: 'converting',
    projectUrl: 'https://cloud.example.test/projects/cloud-notes',
    message: 'The move to Cloud has not finished.',
  },
] as const)(
  'a brain with $reason is only selectable for deletion and still conflicts with a Cloud alias',
  async (unavailable) => {
    entries = [
      {
        kind: 'unavailable',
        ...unavailable,
        projectId: 'id-notes',
        alias: 'notes',
        directory: join(root, 'store'),
      },
    ];
    const discover = () => entries;
    const brains = createGatewayBrains({
      local: createLocalBrains({ discover, aliasOwner: () => 'id-notes' }),
      discover,
      stateRoot: root,
      cloud: cloudCatalog(true, () => [{ id: 'cloud-notes', scope: 'team', name: 'notes' }]),
    });
    try {
      const view = brains.brainsFor({});
      expect(await resolveFederated(view, 'this-device/notes')).toMatchObject({
        ok: false,
        error: { code: 'unknown-brain' },
      });
      expect(await resolveFederated(view, 'notes', { purpose: 'delete' })).toMatchObject({
        ok: false,
        error: { code: 'ambiguous-brain' },
      });
      for (const selector of ['this-device/notes', 'id-notes']) {
        expect(await resolveFederated(view, selector, { purpose: 'delete' })).toMatchObject({
          ok: true,
          project: { id: 'id-notes', scope: 'this-device' },
        });
      }
    } finally {
      await brains.close();
    }
  },
);

const cloudPlans: FederatedBrain = { id: 'cloud-plans', scope: 'team', name: 'plans' };

function unopened(
  entry: { readonly alias?: string } & (
    | {
        readonly reason:
          | 'not-answered'
          | 'database-busy'
          | 'folder-changed'
          | 'folder-missing'
          | 'record-unreadable';
      }
    | { readonly reason: 'converted'; readonly conversionState: 'converting' | 'converted' }
  ),
): LocalBrainEntry {
  const fields = {
    kind: 'unavailable',
    projectId: 'id-hidden',
    directory: join(root, 'hidden'),
    message: 'This brain cannot be used right now.',
  } as const;
  return entry.reason === 'converted'
    ? { ...fields, ...entry, projectUrl: 'https://cloud.example.test/projects/cloud-plans' }
    : { ...fields, ...entry };
}

test.each([
  { state: 'the list could not be read', refused: true, list: 'unreadable' },
  { state: 'the part that reads the list could not be loaded', refused: true, list: 'unloadable' },
  {
    state: 'a local brain of that name has not answered in time',
    refused: true,
    list: [{ reason: 'not-answered', alias: 'plans' }],
  },
  {
    state: 'the folder of a local brain of that name is gone',
    refused: true,
    list: [{ reason: 'folder-missing', alias: 'plans' }],
  },
  {
    state: 'a local brain of that name has not finished moving to Cloud',
    refused: true,
    list: [{ reason: 'converted', conversionState: 'converting', alias: 'plans' }],
  },
  {
    state: 'the local brain that holds that name has an unreadable record',
    refused: true,
    list: [{ reason: 'record-unreadable' }],
  },
  {
    state: 'only local brains of other names are unavailable',
    refused: false,
    list: [
      { reason: 'not-answered', alias: 'drafts' },
      { reason: 'folder-missing', alias: 'journal' },
    ],
  },
  {
    state: 'the local brain of that name moved to Cloud',
    refused: false,
    list: [{ reason: 'converted', conversionState: 'converted', alias: 'plans' }],
  },
] as const)(
  'a short name found only in Cloud, and a --brain pin to it, when $state: refused is $refused; an ID and the longer name always select it',
  async ({ list, refused }) => {
    if (list === 'unloadable')
      vi.spyOn(localBrainModule, 'localBrainsRoot').mockImplementation(() => {
        throw new Error('this build cannot open them');
      });
    onTestFinished(() => void vi.restoreAllMocks());
    const discover = () => {
      if (list === 'unreadable') throw new Error('the folder did not answer');
      return list === 'unloadable' ? [] : [...entries, ...list.map(unopened)];
    };
    const brains = createGatewayBrains({
      local: createLocalBrains({
        discover,
        keepalive: false,
        log: () => undefined,
        aliasOwner: (alias) => (alias === 'plans' ? 'id-hidden' : undefined),
      }),
      discover,
      stateRoot: root,
      cloud: cloudCatalog(true, () => [cloudPlans]),
    });
    onTestFinished(() => brains.close());
    const found = { ok: true, project: { id: 'cloud-plans' } };
    const expected = refused
      ? {
          ok: false,
          error: { code: 'ambiguous-brain', message: expect.stringContaining('Pass `team/plans`') },
        }
      : found;
    const pinnedLong = brains.brainsFor({ pinned: 'team/plans' });
    const pinnedShort = brains.brainsFor({ pinned: 'plans' });
    for (const view of [brains.brainsFor({}), pinnedLong, pinnedShort]) {
      expect(await resolveFederated(view, 'plans')).toMatchObject(expected);
      expect(await resolveFederated(view, 'plans', { purpose: 'delete' })).toMatchObject(
        refused ? { ok: false, error: { code: 'ambiguous-brain' } } : found,
      );
      expect(await resolveFederated(view, 'cloud-plans')).toMatchObject(found);
      expect(await resolveFederated(view, 'team/plans')).toMatchObject(found);
    }
    expect((await pinnedLong.current?.())?.id).toBe('cloud-plans');
    expect((await pinnedShort.current?.())?.id).toBe(refused ? undefined : 'cloud-plans');
    const pin = expect.stringContaining('pin `team/plans`');
    expect(pinnedShort.notices?.()).toEqual(
      refused ? expect.arrayContaining([pin]) : expect.not.arrayContaining([pin]),
    );
  },
);

test.each(['a short name', 'a --brain pin'])(
  "%s is still refused when another call's listing succeeds while this call, whose own failed, looks in Cloud",
  async (named) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const failed = Promise.withResolvers<void>();
    const discover = vi.fn(() => entries);
    discover.mockImplementationOnce(() => {
      failed.resolve();
      throw new Error('the folder did not answer');
    });
    const local = createLocalBrains({ discover, keepalive: false, log: () => undefined });
    const brains = createGatewayBrains({
      local,
      discover,
      stateRoot: root,
      cloud: {
        ...cloudCatalog(true),
        list: async () => {
          await failed.promise;
          await new Promise((resolve) => setImmediate(resolve));
          vi.setSystemTime(Date.now() + 60_000);
          expect(await local.list()).toHaveLength(entries.length);
          return [cloudPlans];
        },
      },
    });
    onTestFinished(() => brains.close());
    if (named === 'a short name')
      expect(await resolveFederated(brains.brainsFor({}), 'plans')).toMatchObject({
        ok: false,
        error: { code: 'ambiguous-brain' },
      });
    else expect(await brains.brainsFor({ pinned: 'plans' }).current?.()).toBeUndefined();
    expect(discover).toHaveBeenCalledTimes(2);
  },
);

test('an unavailable local brain inside a synced folder only hides the default in its own tree', async () => {
  const folder = join(root, 'drafts');
  const discover = () => [
    { ...unopened({ reason: 'not-answered' }), contentRoot: folder },
    {
      ...unopened({ reason: 'converted', conversionState: 'converted' }),
      contentRoot: join(root, 'drafts-old'),
    },
  ];
  const synced = {
    folder: root,
    projectId: 'cloud-plans',
    projectUrl: 'https://cloud.example.test/projects/cloud-plans',
  };
  const brains = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false, log: () => undefined }),
    discover,
    stateRoot: root,
    selectedServer: 'https://cloud.example.test',
    startingPlace: { ask: async (cwd) => ({ cwd, synced }), generation: () => 'unchanged' },
    cloud: { ...cloudCatalog(true, () => [cloudPlans]), bound: () => cloudPlans },
  });
  onTestFinished(() => brains.close());
  const inside = brains.brainsFor({ cwd: join(folder, 'nested') });
  expect(await resolveFederated(inside, undefined)).toMatchObject({
    ok: false,
    error: { code: 'brain-required' },
  });
  expect(inside.notices?.()).toContainEqual(expect.stringContaining('no brain is the default'));
  expect((await brains.brainsFor({ cwd: join(root, 'drafts-old') }).current?.())?.id).toBe(
    'cloud-plans',
  );
});

test('inside a synced folder, a local brain keeps its own tree though it was busy when listed or its records are refused, and a folder that replaced one does not', async () => {
  const stateRoot = join(root, 'state');
  const folder = join(root, 'drafts');
  const nested = join(folder, 'nested');
  await createLocalFolderBrain('drafts', { stateRoot, folder, channel: 'stable' });
  mkdirSync(nested);
  const synced = {
    folder: root,
    projectId: 'cloud-plans',
    projectUrl: 'https://cloud.example.test/projects/cloud-plans',
  };
  const defaultIn = async (listed: LocalBrainEntry, cwd: string) => {
    const discover = () => [listed];
    const brains = createGatewayBrains({
      local: createLocalBrains({ discover, stateRoot, keepalive: false, log: () => undefined }),
      discover,
      stateRoot,
      selectedServer: 'https://cloud.example.test',
      startingPlace: { ask: async () => ({ cwd, synced }), generation: () => 'unchanged' },
      cloud: { ...cloudCatalog(true, () => [cloudPlans]), bound: () => cloudPlans },
    });
    onTestFinished(() => brains.close());
    return (await brains.brainsFor({ cwd }).current?.())?.id;
  };
  const busy = unopened({ reason: 'database-busy' });
  expect(await defaultIn(busy, nested)).toBeUndefined();
  expect(await defaultIn(busy, stateRoot)).toBe('cloud-plans');

  renameSync(folder, join(root, 'drafts-moved'));
  mkdirSync(nested, { recursive: true });
  const changed = { ...unopened({ reason: 'folder-changed' }), contentRoot: folder };
  expect(await defaultIn(changed, nested)).toBe('cloud-plans');

  const older = join(root, 'older');
  await createLocalFolderBrain('older', { stateRoot, folder: older, channel: 'stable' });
  refuseBrainRecords(older, stateRoot);
  expect(await defaultIn(busy, older)).toBeUndefined();
});

test('while the local brains cannot be listed, the folder a call starts in makes no Cloud brain the default, and does again once they can', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => void vi.useRealTimers());
  let readable = false;
  const discover = () => {
    if (!readable) throw new Error('the folder did not answer');
    return entries;
  };
  const synced = {
    folder: root,
    projectId: 'cloud-plans',
    projectUrl: 'https://cloud.example.test/projects/cloud-plans',
  };
  const brains = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false, log: () => undefined }),
    discover,
    stateRoot: root,
    selectedServer: 'https://cloud.example.test',
    startingPlace: { ask: async (cwd) => ({ cwd, synced }), generation: () => 'unchanged' },
    cloud: { ...cloudCatalog(true, () => [cloudPlans]), bound: () => cloudPlans },
  });
  onTestFinished(() => brains.close());
  const view = brains.brainsFor({ cwd: join(root, 'notes') });
  expect(await resolveFederated(view, undefined)).toMatchObject({
    ok: false,
    error: { code: 'brain-required' },
  });
  const withheld = expect.stringContaining(
    'so no brain is the default; pass `brain` on each call.',
  );
  expect(view.notices?.()).toContainEqual(withheld);
  expect(await resolveFederated(view, 'plans')).toMatchObject({
    ok: false,
    error: { code: 'ambiguous-brain' },
  });

  readable = true;
  vi.setSystemTime(Date.now() + 60_000);
  expect((await view.current?.())?.name).toBe('notes');
  expect((await brains.brainsFor({ cwd: root }).current?.())?.id).toBe('cloud-plans');
  expect(view.notices?.()).not.toContainEqual(withheld);
  expect(await resolveFederated(view, 'plans')).toMatchObject({
    ok: true,
    project: { id: 'cloud-plans' },
  });
});

test('while the local brains cannot be listed, a short name that a new Cloud listing finds is refused as well', async () => {
  const discover = () => {
    throw new Error('the folder did not answer');
  };
  const brains = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false, log: () => undefined }),
    discover,
    stateRoot: root,
    cloud: cloudCatalog(true, ({ fresh }) => (fresh ? [cloudPlans] : [])),
  });
  onTestFinished(() => brains.close());
  const view = brains.brainsFor({});
  expect(await resolveFederated(view, 'plans')).toMatchObject({
    ok: false,
    error: { code: 'ambiguous-brain' },
  });
  expect(await resolveFederated(view, 'cloud-plans')).toMatchObject({ ok: true });
});

function withFormerAlias(complete: boolean, cloud = cloudCatalog(complete)) {
  const discover = () => entries;
  return createGatewayBrains({
    local: createLocalBrains({
      discover,
      keepalive: false,
      log: () => undefined,
      aliasOwner: (alias) => (alias === 'old-wiki' ? 'id-wiki' : undefined),
    }),
    discover,
    stateRoot: root,
    cloud,
  });
}

test('with Cloud signed in, a pinned former alias still leads to its local brain', async () => {
  const brains = withFormerAlias(true);
  try {
    const view = brains.brainsFor({ pinned: 'old-wiki' });
    expect((await view.current?.())?.name).toBe('wiki');
    const resolved = await view.resolve?.('old-wiki');
    expect(resolved?.ok && resolved.project.name).toBe('wiki');
  } finally {
    await brains.close();
  }
});

test('a Cloud brain that took a former local alias since the catalog was last listed wins', async () => {
  const taken: FederatedBrain = { id: 'cloud-old-wiki', scope: 'team', name: 'old-wiki' };
  const brains = withFormerAlias(
    true,
    cloudCatalog(true, ({ fresh }) => (fresh ? [taken] : [])),
  );
  try {
    const resolved = await brains.brainsFor({}).resolve?.('old-wiki');
    expect(resolved?.ok && resolved.project.id).toBe('cloud-old-wiki');
  } finally {
    await brains.close();
  }
});

test.each(['a fresh Cloud listing', 'the last known Cloud listing'])(
  'a former alias that %s shows for a Cloud brain is refused while an unavailable local brain has it as its name',
  async (shownBy) => {
    entries.push(unopened({ reason: 'not-answered', alias: 'old-wiki' }));
    const taken: FederatedBrain = { id: 'cloud-old-wiki', scope: 'team', name: 'old-wiki' };
    const fresh = shownBy === 'a fresh Cloud listing';
    const brains = withFormerAlias(fresh, {
      ...cloudCatalog(fresh, (options) => (options.fresh ? [taken] : [])),
      committed: () => (fresh ? [] : [taken]),
    });
    onTestFinished(() => brains.close());
    expect(await resolveFederated(brains.brainsFor({}), 'old-wiki')).toMatchObject({
      ok: false,
      error: { code: 'ambiguous-brain', message: expect.stringContaining('Pass `team/old-wiki`') },
    });
  },
);

test('while the Cloud catalog is incomplete, a former alias is not taken as the local brain', async () => {
  const brains = withFormerAlias(false);
  try {
    const view = brains.brainsFor({ pinned: 'old-wiki' });
    expect(await view.current?.()).toBeUndefined();
    expect(view.notices?.().join('\n')).toContain('this-device/wiki');
    const resolved = await view.resolve?.('old-wiki');
    expect(resolved).toMatchObject({ ok: false, error: { code: 'ambiguous-brain' } });
  } finally {
    await brains.close();
  }
});

test("a view hands local brain creates to the host with the caller's working directory", async () => {
  const call = new AbortController();
  const asked: CreateLocalBrainRequest[] = [];
  const discover = () => entries;
  const brains = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false, log: () => undefined }),
    discover,
    stateRoot: root,
    createLocalBrain: async (request, signal) => {
      expect(signal).toBe(call.signal);
      asked.push(request);
      return { kind: 'refused', reason: 'folder-missing', message: 'missing' };
    },
  });
  const inNotes = brains.brainsFor({ cwd: join(root, 'notes') });
  await inNotes.createLocalBrain?.({ source: 'existing', folder: 'sub' }, call.signal);
  await inNotes.createLocalBrain?.({ source: 'new', folder: 'x', cwd: '/elsewhere' }, call.signal);
  await brains.brainsFor({}).createLocalBrain?.({ source: 'new', folder: '/abs' }, call.signal);
  expect(asked).toEqual([
    { source: 'existing', folder: 'sub', cwd: join(root, 'notes') },
    { source: 'new', folder: 'x', cwd: '/elsewhere' },
    { source: 'new', folder: '/abs' },
  ]);
  expect(gateway().brainsFor({}).createLocalBrain).toBeUndefined();
});

test('after a create answers, the working folder is asked about again instead of named as not a brain', async () => {
  const discover = () => entries;
  const cwd = join(root, 'drafts');
  let made = false;
  const brains = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false, log: () => undefined }),
    discover,
    stateRoot: root,
    startingPlace: {
      ask: async (asked) => (made ? { cwd: asked } : { cwd: asked, unimported: asked }),
      generation: () => 'unchanged',
    },
    createLocalBrain: async () => {
      made = true;
      return { kind: 'opening', folder: cwd, message: 'opening' };
    },
  });
  try {
    const view = brains.brainsFor({ cwd });
    await view.current?.();
    expect(view.notices?.().join('\n')).toContain('is not one of your brains yet');
    await view.createLocalBrain?.(
      { source: 'existing', folder: cwd },
      new AbortController().signal,
    );
    await view.current?.();
    expect(view.notices?.().join('\n')).not.toContain('is not one of your brains yet');
  } finally {
    await brains.close();
  }
});
