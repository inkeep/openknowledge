import { Session } from 'node:inspector/promises';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { startWorkProfiler } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { DocumentAdmission } from '../document-admission.ts';
import { parseDocId } from '../storage/doc-id.ts';
import type { ExecCatalogRequest } from '../storage/providers.ts';
import { inertExecCommit, noPageReplay } from './commit-staged.test-helper.ts';
import { commitStagedChanges, type StagedCommitDeps } from './commit-staged.ts';
import type { StagedCatalog, StagedPathRename } from './crdt-fs.ts';

const commitSource = new URL('./commit-staged.ts', import.meta.url).href;
const sizes = { small: 32, large: 512 };
const nearLinear = (sizes.large / sizes.small) ** 1.5;
const measureWork = await startWorkProfiler(Session, (url) => url === commitSource);

function admissionOver(paths: readonly DocumentPath[]) {
  const read = { listings: 0, entries: 0 };
  const known = new Set(paths);
  const counted = new Proxy(paths, {
    get: (target, key) => {
      if (typeof key === 'string' && /^\d+$/.test(key)) read.entries += 1;
      return Reflect.get(target, key);
    },
  });
  const admission = new DocumentAdmission({
    registry: {
      idForPath: (path) => (known.has(path) ? parseDocId(`doc-${path}`) : undefined),
      pathForId: () => undefined,
      list: () => {
        read.listings += 1;
        return counted;
      },
      currentEpochForPath: () => undefined,
    },
    timers: { setTimeout: () => undefined, clearTimeout: () => {} },
  });
  return { admission, read };
}

async function commit(changed: Partial<StagedCatalog>, admission?: DocumentAdmission) {
  let committed: ExecCatalogRequest | undefined;
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: noPageReplay,
      createFolder: noPageReplay,
      rename: noPageReplay,
      delete: noPageReplay,
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
    },
    maxDocBytes: 1024,
    residents: { open: async () => undefined, unload: async () => undefined },
    runExecCommit: (run, request) => {
      committed = request;
      return inertExecCommit()(run, request);
    },
    ...(admission === undefined ? {} : { admission }),
  };
  const outcome = await commitStagedChanges(deps, {
    command: 'mv',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: {
      wrote: [],
      unchanged: [],
      documents: [],
      files: [],
      movedDocs: [],
      movedAssets: [],
      stagedBytes: 0,
      assetLinkRewrites: 0,
      catalog: {
        deletedDocs: [],
        renamedDocs: [],
        deletedFolders: [],
        createdFolders: [],
        renamedFolders: [],
        renamedAssets: [],
        deletedAssets: [],
        createdAssets: [],
        ...changed,
      },
    },
  });
  expect(outcome).toMatchObject({ kind: 'committed' });
  if (committed === undefined) throw new Error('the commit never reached the catalog');
  return committed;
}

test('admitting deleted and moved folders reads the registry as often for many folders as for one', async () => {
  const admit = async (folders: number) => {
    const names = Array.from({ length: folders }, (_, index) => `folder-${index}`);
    const { admission, read } = admissionOver(
      names.map((folder) => storedDocumentPath(`${folder}/page.md`)),
    );
    await commit(
      {
        deletedFolders: names.filter((_, index) => index % 2 === 0),
        renamedFolders: names
          .filter((_, index) => index % 2 === 1)
          .map((from) => ({ from, to: `moved-${from}` })),
      },
      admission,
    );
    admission.destroy();
    return read;
  };

  const one = await admit(1);
  const many = await admit(sizes.large);

  expect(one.entries).toBeGreaterThan(0);
  expect.soft(many.listings).toBe(one.listings);
  expect(many.entries).toBe(one.entries * sizes.large);
});

const named = (index: number) => `page-${String(index).padStart(4, '0')}.md`;

const plans: readonly {
  readonly label: string;
  readonly renames: (count: number) => StagedPathRename[];
  readonly cycles: (count: number) => number;
}[] = [
  {
    label: 'a chain where each page takes the name the next one leaves',
    renames: (count) =>
      Array.from({ length: count }, (_, index) => ({ from: named(index), to: named(index + 1) })),
    cycles: () => 0,
  },
  {
    label: 'one cycle through every page',
    renames: (count) =>
      Array.from({ length: count }, (_, index) => ({
        from: named(index),
        to: named((index + 1) % count),
      })),
    cycles: () => 1,
  },
  {
    label: 'pages swapped in pairs',
    renames: (count) =>
      Array.from({ length: count }, (_, index) => ({
        from: named(index),
        to: named(index % 2 === 0 ? index + 1 : index - 1),
      })),
    cycles: (count) => count / 2,
  },
];

const catalogs = {
  pages: {
    staged: (renames: readonly StagedPathRename[]): Partial<StagedCatalog> => ({
      renamedDocs: renames.map(({ from, to }) => ({
        from: storedDocumentPath(from),
        to: storedDocumentPath(to),
      })),
    }),
    planned: (request: ExecCatalogRequest): readonly StagedPathRename[] => request.renamedDocs,
  },
  files: {
    staged: (renames: readonly StagedPathRename[]): Partial<StagedCatalog> => ({
      renamedAssets: renames,
    }),
    planned: (request: ExecCatalogRequest): readonly StagedPathRename[] =>
      request.renamedAssets ?? [],
  },
};

function applied(renames: readonly StagedPathRename[], steps: readonly StagedPathRename[]) {
  const origins = new Map(renames.map(({ from }) => [from, from]));
  for (const { from, to } of steps) {
    const origin = origins.get(from);
    if (origin === undefined) throw new Error(`${from} was not there to move`);
    if (from !== to && origins.has(to)) throw new Error(`${from} would replace ${to}`);
    origins.delete(from);
    origins.set(to, origin);
  }
  return new Map([...origins].map(([path, origin]) => [origin, path]));
}

describe.each(['pages', 'files'] as const)('renaming %s', (kind) => {
  const { staged, planned } = catalogs[kind];

  test.each(plans)('$label takes work in proportion to the renames', async (plan) => {
    const measured = async (count: number) => {
      const renames = plan.renames(count);
      const { work, result } = await measureWork(() => commit(staged(renames)));
      const steps = planned(result);
      expect(steps).toHaveLength(count + plan.cycles(count));
      expect(applied(renames, steps)).toEqual(new Map(renames.map(({ from, to }) => [from, to])));
      return work;
    };

    const small = await measured(sizes.small);
    const large = await measured(sizes.large);
    expect(large).toBeGreaterThan(small);
    expect(large / small).toBeLessThanOrEqual(nearLinear);
  });

  test('runs each rename as soon as its target is free, in staged order, and breaks a cycle last', async () => {
    const renames = [
      { from: 'a.md', to: 'b.md' },
      { from: 'b.md', to: 'c.md' },
      { from: 'p.md', to: 'q.md' },
      { from: 'x.md', to: 'y.md' },
      { from: 'q.md', to: 'r.md' },
      { from: 'r.md', to: 'p.md' },
      { from: 'same.md', to: 'same.md' },
      { from: 'g.md', to: 'f.md' },
      { from: 'h.md', to: 'g.md' },
    ];

    const steps = planned(await commit(staged(renames)));

    const parked = steps.find(({ from }) => from === 'p.md')?.to ?? '';
    expect(parked).toMatch(/^[\da-f-]{36}[.-]p\.md$/);
    expect(steps.map(({ from, to }) => `${from} > ${to}`)).toEqual([
      'b.md > c.md',
      'a.md > b.md',
      'x.md > y.md',
      'same.md > same.md',
      'g.md > f.md',
      'h.md > g.md',
      `p.md > ${parked}`,
      'r.md > p.md',
      'q.md > r.md',
      `${parked} > q.md`,
    ]);
  });
});

test('a file waits for a name its folder holds in another letter case to be freed', async () => {
  const { staged, planned } = catalogs.files;

  expect(
    planned(
      await commit(
        staged([
          { from: 'img/a.png', to: 'img/B.png' },
          { from: 'img/b.png', to: 'img/c.png' },
        ]),
      ),
    ),
  ).toEqual([
    { from: 'img/b.png', to: 'img/c.png' },
    { from: 'img/a.png', to: 'img/B.png' },
  ]);
});
