import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Document } from '@hocuspocus/server';
import { resolveLinkPath } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { parseAgentBodyFields, toBroadcasterKey } from '../agent-id.ts';
import { DocumentAdmission } from '../document-admission.ts';
import {
  type ContentPathAdmission,
  contentPathAdmission,
  snapshotServerContentScope,
} from '../server-content-policy.ts';
import { rewriteStoreRenameReferences } from '../services/store-rename-references.ts';
import { foldAssetName } from '../storage/asset-naming-policy.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import type {
  ExecCatalogRequest,
  LinkRenameWindows,
  StoredStateReplay,
} from '../storage/providers.ts';
import { QUARANTINED_PAGE_DETAIL, unloadResidents } from '../storage/providers.ts';
import { diskLinkFinder } from '../symlink-finder.ts';
import type { DiskLinkFinder } from '../symlinked-path-refusal.ts';
import { runBrainCommand } from './brain-shell.ts';
import { inertExecCommit, noPageReplay, refusingExecCommit } from './commit-staged.test-helper.ts';
import {
  commitStagedChanges,
  type StagedCommitDeps,
  type StagedCommitRequest,
  stagedUpdate,
} from './commit-staged.ts';
import { ConnectionViews } from './connection-views.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import type { StagedDocument, StagedStoredFile } from './crdt-fs.ts';

type Volume = 'host' | 'case-insensitive' | 'case-sensitive';

function diskSpelling(root: string, volume: Volume): (path: string) => string {
  if (volume === 'host') return (path) => path;
  if (volume === 'case-sensitive')
    return (path) =>
      path
        .replace(/[A-Z]/g, (letter) => `^${letter.toLowerCase()}`)
        .replace(/[^ -~]/g, (unit) => `%${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return (path) => {
    let dir = root;
    return path
      .split('/')
      .map((segment) => {
        const names = statSync(dir, { throwIfNoEntry: false })?.isDirectory()
          ? readdirSync(dir)
          : [];
        const name = names.includes(segment)
          ? segment
          : (names.find((entry) => entry.toLowerCase() === segment.toLowerCase()) ?? segment);
        dir = join(dir, name);
        return name;
      })
      .join('/');
  };
}

function linkNameFold(path: string): string {
  const slash = path.lastIndexOf('/');
  return `${path.slice(0, slash + 1)}${foldAssetName(path.slice(slash + 1))}`;
}

function storedLinkResolver(
  links: Record<string, string>,
  stored: ReadonlySet<string>,
): (path: string) => string | undefined {
  const byFold = new Map(
    Object.entries(links).map(([path, target]) => [linkNameFold(path), target]),
  );
  const store = {
    linkTarget: (path: string) => byFold.get(linkNameFold(path)),
    exists: (path: string) => stored.has(path),
  };
  return (path) => {
    const resolution = resolveLinkPath(store, path);
    return resolution.kind === 'resolved' && resolution.viaLink ? resolution.path : undefined;
  };
}

function storedEntries(folders: readonly string[], pages: Record<string, string>): Set<string> {
  return new Set([
    ...folders,
    ...Object.keys(pages).flatMap((page) =>
      page.split('/').map((_, depth, segments) => segments.slice(0, depth + 1).join('/')),
    ),
  ]);
}

function volumeSeams(
  root: string,
  volume: Volume,
  links: Record<string, string>,
  stored: ReadonlySet<string>,
) {
  const findOnDisk = diskLinkFinder(root);
  const admit = contentPathAdmission(snapshotServerContentScope(root), root);
  const spell = diskSpelling(root, volume);
  const findDiskLink: DiskLinkFinder = (path) => {
    const link = findOnDisk(spell(path));
    if (link === undefined) return undefined;
    const depth = link.path.split('/').length;
    return { ...link, path: path.split('/').slice(0, depth).join('/') };
  };
  const resolveLinkedPath = storedLinkResolver(links, stored);
  const admitContentPath: ContentPathAdmission = (path, extent) => admit(spell(path), extent);
  return {
    findSymlink: (path: string) => findDiskLink(resolveLinkedPath(path) ?? path)?.path,
    findDiskLink,
    admitContentPath,
  };
}

describe('symlink changes near a nested brain', () => {
  async function commit(
    command: string,
    links: Record<string, string>,
    {
      alias = 'public',
      aliasAt = 'alias',
      hardLinks = {},
      pages = {},
      volume = 'host',
    }: {
      alias?: string;
      aliasAt?: string | readonly string[];
      hardLinks?: Record<string, string>;
      pages?: Record<string, string>;
      volume?: Volume;
    } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), 'ok-link-scope-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const state = join(root, 'public', 'knowledge', '.openknowledge');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'config.yml'), '');
    const spell = diskSpelling(root, volume);
    for (const at of typeof aliasAt === 'string' ? [aliasAt] : aliasAt) {
      const linkPath = join(root, spell(at));
      mkdirSync(dirname(linkPath), { recursive: true });
      symlinkSync(join(root, alias), linkPath, 'junction');
    }
    for (const [name, existing] of Object.entries(hardLinks)) {
      const namePath = join(root, spell(name));
      mkdirSync(dirname(namePath), { recursive: true });
      execFileSync('ln', ['-P', join(root, spell(existing)), namePath]);
    }
    for (const [path, content] of Object.entries(pages))
      writeFileSync(join(root, spell(path)), content);
    const folders = ['', 'public', 'a', 'a/b'];
    const store = memoryStore(pages, folders, { links });
    const run = await runBrainCommand({ store, command });
    expect(run.exitCode).toBe(0);
    if (run.refusal) throw new Error(run.refusal.code);
    const deps: StagedCommitDeps = {
      ...volumeSeams(root, volume, links, storedEntries(folders, pages)),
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
      residents: { open: async () => undefined, unload: async () => {} },
      runExecCommit: inertExecCommit(),
    };
    return commitStagedChanges(deps, { ...stagedRequest([]), command, changes: run.changes });
  }

  test.each([
    ['ln -s ../a public/knowledge', {}],
    ['mv old public/knowledge', { old: 'missing' }],
    ['mv public/knowledge old', { 'public/knowledge': 'missing' }],
    ['rm public/knowledge', { 'public/knowledge': 'missing' }],
  ])('refuses %s before committing', async (command, links) => {
    const outcome = await commit(command, links);
    expect(outcome).toMatchObject({
      kind: 'refused',
      refusal: {
        code: 'outside-brain',
        op: 'write',
        path: 'public/knowledge',
        detail: 'public/knowledge',
      },
    });
    expect(outcome.kind === 'refused' && outcome.refusal.linkTarget).toBe(undefined);
  });

  test.each([
    [
      'ln -s ../public/knowledge/child.md a/link.md',
      {},
      'a/link.md',
      '../public/knowledge/child.md',
    ],
    ['ln -s via/child.md link.md', { via: 'public/knowledge' }, 'link.md', 'via/child.md'],
    [
      'mv a/b/link.md public/link.md',
      { 'a/b/link.md': 'knowledge/child.md' },
      'public/link.md',
      'knowledge/child.md',
    ],
    [
      'mv a/b public/c',
      { 'a/b/link.md': '../knowledge/child.md' },
      'public/c/link.md',
      '../knowledge/child.md',
    ],
    ['ln -s public via', { 'x.md': 'via/knowledge/child.md' }, 'x.md', 'via/knowledge/child.md'],
    [
      'ln -s missing hop && ln -s hop/../public/knowledge/child.md s.md',
      {},
      's.md',
      'hop/../public/knowledge/child.md',
    ],
    [
      'ln -s missing hop && ln -s hop/../via/child.md s.md',
      { via: 'public/knowledge' },
      's.md',
      'hop/../via/child.md',
    ],
    [
      'ln -s public via',
      { hop: 'missing', 's.md': 'hop/../via/knowledge/child.md' },
      's.md',
      'hop/../via/knowledge/child.md',
    ],
  ])('refuses %s for its target before committing', async (command, links, path, linkTarget) => {
    expect(await commit(command, links)).toMatchObject({
      kind: 'refused',
      refusal: { code: 'outside-brain', op: 'write', path, linkTarget, detail: 'public/knowledge' },
    });
  });

  test('admits a dangling link to a sibling of the nested brain', async () => {
    expect((await commit('ln -s ../public/other.md a/link.md', {})).kind).toBe('committed');
  });

  test.each(['ln -s a alias', 'mv old alias'])(
    'refuses %s when the destination is an untracked link on disk',
    async (command) => {
      expect(await commit(command, { old: 'a' })).toMatchObject({
        kind: 'refused',
        refusal: { code: 'symlink-unsupported', path: 'alias' },
      });
    },
  );

  test('admits a link replacement that removes the original link', async () => {
    expect((await commit('ln -sfn a alias', { alias: 'public' })).kind).toBe('committed');
  });

  test('admits a new link named after a dangling link the same command moved away', async () => {
    const outcome = await commit(
      'mv alias parked && ln -s a alias',
      { alias: 'missing' },
      {
        alias: 'missing',
      },
    );
    expect(outcome).toMatchObject({ kind: 'committed' });
  });

  test.each([
    ['replacing', 'inside the nested brain', 'ln -sfn a alias', 'public/knowledge'],
    ['replacing', 'outside the brain', 'ln -sfn a alias', '..'],
    ['replacing', 'the link itself', 'ln -sfn a alias', 'alias'],
    ['moving', 'inside the nested brain', 'mv alias a/moved', 'public/knowledge'],
  ])('admits %s a link whose old target is %s', async (_verb, _place, command, target) => {
    const outcome = await commit(command, { alias: target }, { alias: target });
    expect(outcome).toMatchObject({ kind: 'committed' });
  });

  test.each([
    ['rm alias', 'inside the nested brain', 'alias/child.md', 'public/knowledge'],
    ['mv alias a/parked', 'inside the nested brain', 'alias/child.md', 'public/knowledge'],
    ['rm alias', 'outside the brain', 'alias/child.md', '..'],
    ['rm alias', 'inside the nested brain', 'alias', 'public/knowledge'],
  ])(
    'admits %s when its old target is %s and another link still resolves to %s through it',
    async (command, _place, through, target) => {
      const outcome = await commit(
        command,
        { alias: target, shortcut: through },
        { alias: target },
      );
      expect(outcome).toMatchObject({ kind: 'committed' });
    },
  );

  test.each([
    ['mv alias parked', 'parked', 'public/knowledge'],
    ['rm alias && ln -s public/knowledge/child.md other', 'other', 'public/knowledge/child.md'],
  ])(
    'refuses %s for the link that lands in the nested brain, not one left dangling through the removed link',
    async (command, path, linkTarget) => {
      const outcome = await commit(
        command,
        { alias: 'public/knowledge', shortcut: 'alias/child.md' },
        { alias: 'public/knowledge' },
      );
      expect(outcome).toMatchObject({
        kind: 'refused',
        refusal: {
          code: 'outside-brain',
          op: 'write',
          path,
          linkTarget,
          detail: 'public/knowledge',
        },
      });
    },
  );

  test.each(['ln -s notes.md/x.md y.md', 'mv notes.md archived.md && ln -s notes.md/x.md y.md'])(
    'admits %s when the target lies under a page on disk',
    async (command) => {
      const outcome = await commit(command, {}, { pages: { 'notes.md': 'notes' } });
      expect(outcome).toMatchObject({ kind: 'committed' });
    },
  );

  test.each(['rm -r f', 'mv f g'])(
    'admits %s when a stored link resolves through a link that leaves with the folder',
    async (command) => {
      const outcome = await commit(
        command,
        { 'f/alias': '../public', s: 'f/alias/knowledge/child.md' },
        { aliasAt: 'f/alias' },
      );
      expect(outcome).toMatchObject({ kind: 'committed' });
    },
  );

  const storedVendor = { 'f/vendor': '../public' };
  const throughVendor = 'ln -s f/vendor/knowledge/child.md s';

  test.each<[Volume, string]>([
    ['host', 'mv f g && mkdir -p f/vendor'],
    ['host', 'mv f g && mkdir f && ln -s ../a f/vendor'],
    ['case-insensitive', 'rm -r f && mkdir -p F/vendor'],
  ])(
    'on a %s volume, admits %s, which reuses the path of a link that leaves with its folder',
    async (volume, command) => {
      const outcome = await commit(command, storedVendor, {
        aliasAt: 'f/vendor',
        pages: { 'f/x.md': 'x' },
        volume,
      });
      expect(outcome).toMatchObject({ kind: 'committed' });
    },
  );

  test.each<[Volume, string, string, Record<string, string>]>([
    ['host', 'a case-only rename of a link', 'mv f/vendor f/Vendor', storedVendor],
    ['case-insensitive', 'a case-only rename of a link', 'mv f/vendor f/Vendor', storedVendor],
    ['case-sensitive', 'a case-only rename of a link', 'mv f/vendor f/Vendor', storedVendor],
    [
      'host',
      'a new link through a respelling of a link the batch removes',
      'rm -r f && ln -s f/Vendor/knowledge/child.md s',
      storedVendor,
    ],
    [
      'case-insensitive',
      'a new link through a respelling of a link the batch removes',
      'rm -r f && ln -s f/Vendor/knowledge/child.md s',
      storedVendor,
    ],
    [
      'case-sensitive',
      'a new link through a link a case-only folder rename moves away',
      `mv f F && ${throughVendor}`,
      storedVendor,
    ],
    [
      'case-sensitive',
      'a new link through a link a case-only rename moves away',
      `mv f/vendor f/Vendor && ${throughVendor}`,
      storedVendor,
    ],
  ])('on a %s volume, admits %s', async (volume, _change, command, links) => {
    const outcome = await commit(command, links, {
      aliasAt: 'f/vendor',
      pages: { 'f/x.md': 'x' },
      volume,
    });
    expect(outcome).toMatchObject({ kind: 'committed' });
  });

  test.each<[Volume, string, string, Record<string, string>]>([
    ['host', 'an untracked link a removed folder keeps on disk', 'rm -r f', {}],
    ['host', 'an untracked link a moved folder keeps on disk', 'mv f g', {}],
    ['case-insensitive', 'an untracked link a removed folder keeps on disk', 'rm -r f', {}],
    ['case-sensitive', 'an untracked link a removed folder keeps on disk', 'rm -r f', {}],
    ['case-insensitive', 'a link a case-only folder rename keeps in place', 'mv f F', storedVendor],
    [
      'case-insensitive',
      'a link a case-only rename keeps in place',
      'mv f/vendor f/Vendor',
      storedVendor,
    ],
  ])(
    'on a %s volume, refuses a new link into the nested brain through %s',
    async (volume, _through, command, links) => {
      const outcome = await commit(`${command} && ${throughVendor}`, links, {
        aliasAt: 'f/vendor',
        pages: { 'f/x.md': 'x' },
        volume,
      });
      expect(outcome).toMatchObject({
        kind: 'refused',
        refusal: {
          code: 'outside-brain',
          op: 'write',
          path: 's',
          linkTarget: 'f/vendor/knowledge/child.md',
        },
      });
    },
  );

  test('on a case-sensitive volume, refuses a case-only rename onto a different untracked link', async () => {
    const outcome = await commit('mv f/vendor f/Vendor', storedVendor, {
      aliasAt: ['f/vendor', 'f/Vendor'],
      pages: { 'f/x.md': 'x' },
      volume: 'case-sensitive',
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      refusal: { code: 'symlink-unsupported', path: 'f/Vendor' },
    });
  });

  const decomposed = 'f/cafe\u0301';
  const composed = 'f/caf\u00e9';

  test.each<[Volume, string, string, string, Record<string, string>, Parameters<typeof commit>[2]]>(
    [
      [
        'case-insensitive',
        'a respelling of a link the batch recreates in place',
        'rm f/vendor && ln -s ../public f/vendor && ln -s f/Vendor/knowledge/child.md s',
        'f/Vendor/knowledge/child.md',
        storedVendor,
        { aliasAt: 'f/vendor' },
      ],
      [
        'case-sensitive',
        'the old spelling of a link a Unicode-only rename keeps in place',
        `mv ${decomposed} ${composed} && ln -s ${decomposed}/knowledge/child.md s`,
        `${decomposed}/knowledge/child.md`,
        { [decomposed]: '../public' },
        { aliasAt: decomposed },
      ],
    ],
  )(
    'on a %s volume, refuses a new link into the nested brain through %s',
    async (volume, _through, command, linkTarget, links, options) => {
      const outcome = await commit(command, links, {
        ...options,
        pages: { 'f/x.md': 'x' },
        volume,
      });
      expect(outcome).toMatchObject({
        kind: 'refused',
        refusal: { code: 'outside-brain', op: 'write', path: 's', linkTarget },
      });
    },
  );

  describe.skipIf(process.platform === 'win32')('when another name on disk keeps the link', () => {
    const hardLinkedVendor = {
      aliasAt: 'f/vendor',
      hardLinks: { 'h/vendor': 'f/vendor' },
      pages: { 'f/x.md': 'x' },
    };

    test('refuses a new link into the nested brain through that name once the batch removes the link', async () => {
      const outcome = await commit(
        'rm f/vendor && ln -s h/vendor/knowledge/child.md s',
        storedVendor,
        hardLinkedVendor,
      );
      expect(outcome).toMatchObject({
        kind: 'refused',
        refusal: {
          code: 'outside-brain',
          op: 'write',
          path: 's',
          linkTarget: 'h/vendor/knowledge/child.md',
        },
      });
    });

    test.each([
      'rm f/vendor && mkdir h && ln -s ../a h/vendor',
      'ln -sfn ../a f/vendor && mkdir h && ln -s ../a h/vendor',
    ])('refuses %s, a new link onto that name', async (command) => {
      const outcome = await commit(command, storedVendor, hardLinkedVendor);
      expect(outcome).toMatchObject({
        kind: 'refused',
        refusal: { code: 'symlink-unsupported', path: 'h/vendor' },
      });
    });

    test.each(['ln -sfn ../a f/vendor', 'mv f/vendor f/parked && mkdir f/vendor'])(
      'admits %s at the name the link leaves',
      async (command) => {
        const outcome = await commit(command, storedVendor, hardLinkedVendor);
        expect(outcome).toMatchObject({ kind: 'committed' });
      },
    );
  });

  test('admits a link whose target climbs back out of a dangling link', async () => {
    const outcome = await commit('ln -s missing hop && ln -s hop/../a shortcut', {});
    expect(outcome).toMatchObject({ kind: 'committed' });
  });
});

test('a link rewrite that lands while a linking page is open reports the page and refreshes it', async () => {
  const index = new Y.Doc();
  index.getText('source').insert(0, 'see [[old-name]]\n');
  const unloaded: string[] = [];
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: unused,
      createFolder: unused,
      rename: unused,
      delete: unused,
      rewriteRenameReferences: (
        mappings,
        renamedAssets,
        renamedFolders,
        attribution,
        _keepOwnLinks,
        authority,
      ) =>
        rewriteStoreRenameReferences(
          {
            documents: new Map([['index.md', index as unknown as Document]]),
            readStoredHeads: async () => [],
            documentNames: () => [storedDocumentPath('index.md')],
            filePaths: () => [],
            textDocumentNames: () => [],
            replayStoredState: async (_name, into) => {
              Y.applyUpdate(into, Y.encodeStateAsUpdate(index));
              return { ok: true, version: { epoch: 'test', seq: 1 } };
            },
            unloadResidents: (unsettled) => unloadResidents(deps.residents, unsettled),
            commitStagedWrites: async () => ({
              kind: 'committed',
              committed: [],
              unsettled: [storedDocumentPath('index.md')],
            }),
          },
          mappings,
          renamedAssets,
          renamedFolders,
          attribution,
          authority,
        ),
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
    },
    maxDocBytes: 512 * 1024,
    residents: {
      open: async () => undefined,
      unload: async (name) => {
        unloaded.push(name);
      },
    },
    runExecCommit: inertExecCommit(),
  };

  const outcome = await commitStagedChanges(deps, {
    command: 'mv old-name.md new-name.md',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: {
      wrote: [],
      unchanged: [],
      documents: [],
      files: [],
      movedDocs: [
        {
          from: storedDocumentPath('old-name.md'),
          to: storedDocumentPath('new-name.md'),
        },
      ],
      movedAssets: [],
      stagedBytes: 0,
      assetLinkRewrites: 0,
      linkRewriteOnlyDocuments: 0,
      catalog: {
        deletedDocs: [],
        renamedDocs: [],
        deletedFolders: [],
        createdFolders: [],
        renamedFolders: [],
        renamedAssets: [],
        deletedAssets: [],
        createdAssets: [],
      },
    },
  });

  expect(outcome).toMatchObject({
    kind: 'committed',
    links: {
      rewritten: [{ documentPath: storedDocumentPath('index.md'), rewrites: 1 }],
      skipped: [],
    },
  });
  expect(unloaded).toEqual(['index.md']);
});

test('a link rewrite that a shell move lands on an open linking page is marked uncaptured for that shell session', async () => {
  const index = new Y.Doc();
  index.getText('source').insert(0, 'see [[old-name]]\n');
  const marked: [string, string, Y.Doc | undefined][] = [];
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: unused,
      createFolder: unused,
      rename: unused,
      delete: unused,
      rewriteRenameReferences: (
        mappings,
        renamedAssets,
        renamedFolders,
        attribution,
        keepOwnLinks,
        authority,
        onUncaptured,
      ) =>
        rewriteStoreRenameReferences(
          {
            documents: new Map([['index.md', index as unknown as Document]]),
            readStoredHeads: async () => [],
            documentNames: () => [storedDocumentPath('index.md')],
            filePaths: () => [],
            textDocumentNames: () => [],
            replayStoredState: async (_name, into) => {
              Y.applyUpdate(into, Y.encodeStateAsUpdate(index));
              return { ok: true, version: { epoch: 'test', seq: 1 } };
            },
            unloadResidents: async () => {},
            commitStagedWrites: async (commit) => {
              for (const { documentName } of commit.writes)
                commit.onUncaptured?.(documentName, index);
              return { kind: 'committed', committed: [], unsettled: [] };
            },
          },
          mappings,
          renamedAssets,
          renamedFolders,
          attribution,
          authority,
          keepOwnLinks,
          onUncaptured,
        ),
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
    },
    maxDocBytes: 512 * 1024,
    residents: { open: async () => undefined, unload: async () => {} },
    shellSessions: {
      bindStagedWriter: () => undefined,
      reserveStagedPublications: async () => () => {},
      markUncapturedWrite: (documentPath, agentId, resident) => {
        marked.push([documentPath, agentId, resident]);
      },
    },
    runExecCommit: inertExecCommit(),
  };

  const outcome = await commitStagedChanges(deps, {
    command: 'mv old-name.md new-name.md',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    connection: { id: 'session', views: new ConnectionViews() },
    changes: movedPageChanges(),
  });

  expect(outcome).toMatchObject({
    kind: 'committed',
    links: { rewritten: [{ documentPath: storedDocumentPath('index.md'), rewrites: 1 }] },
  });
  expect(marked).toEqual([['index.md', toBroadcasterKey('session'), index]]);
});

function movedPageChanges(): StagedCommitRequest['changes'] {
  return {
    wrote: [],
    unchanged: [],
    documents: [],
    files: [],
    movedDocs: [
      {
        from: storedDocumentPath('old-name.md'),
        to: storedDocumentPath('new-name.md'),
      },
    ],
    movedAssets: [],
    stagedBytes: 0,
    assetLinkRewrites: 0,
    linkRewriteOnlyDocuments: 0,
    catalog: {
      deletedDocs: [],
      renamedDocs: [],
      deletedFolders: [],
      createdFolders: [],
      renamedFolders: [],
      renamedAssets: [],
      deletedAssets: [],
      createdAssets: [],
    },
  };
}

test('a command that only creates a folder records no avatar for its connection', async () => {
  const avatarRecords: unknown[][] = [];
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: async () => {
        throw new Error('unexpected file operation');
      },
      createFolder: async () => ({ ok: true }),
      rename: async () => {
        throw new Error('unexpected file operation');
      },
      delete: async () => {
        throw new Error('unexpected file operation');
      },
      rewriteRenameReferences: async () => ({ rewritten: [], skipped: [] }),
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
    },
    maxDocBytes: 512 * 1024,
    residents: { open: async () => undefined, unload: async () => {} },
    connectionPresence: {
      linkPresence: (...args) => {
        avatarRecords.push(['link', ...args]);
      },
      recordConnectionPresence: (...args) => {
        avatarRecords.push(['keepalive', ...args]);
      },
    },
    runExecCommit: inertExecCommit(),
  };
  const folderOnly = movedPageChanges();

  const outcome = await commitStagedChanges(deps, {
    command: 'mkdir plans',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: {
      ...folderOnly,
      movedDocs: [],
      catalog: { ...folderOnly.catalog, createdFolders: ['plans'] },
    },
    flash: { agentId: 'agent-writer-folder' },
    keepaliveId: 'mcp-folder',
  });

  expect(outcome).toMatchObject({ kind: 'committed' });
  expect(avatarRecords).toEqual([]);
});

test('a committed write whose own resident did not settle unloads only the lifetime it wrote', async () => {
  const unloads: unknown[][] = [];
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const page = { docId: parseDocId('id-page'), epoch: 'e1' };
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: unused,
      createFolder: unused,
      rename: unused,
      delete: unused,
      rewriteRenameReferences: async () => ({ rewritten: [], skipped: [] }),
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({
        kind: 'committed',
        committed: [],
        unsettled: [{ name: storedDocumentPath('page.md'), ...page }],
        notReplayed: [],
      }),
    },
    maxDocBytes: 512 * 1024,
    residents: {
      open: async () => undefined,
      unload: async (...args) => {
        unloads.push(args);
      },
    },
    runExecCommit: inertExecCommit(),
  };

  const outcome = await commitStagedChanges(deps, {
    command: 'mv old-name.md new-name.md',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: movedPageChanges(),
  });

  expect(outcome).toMatchObject({ kind: 'committed' });
  expect(unloads).toEqual([['page.md', undefined, page]]);
});

test('a link rewrite whose linking page did not settle unloads only the lifetime it rewrote', async () => {
  const index = new Y.Doc();
  index.getText('source').insert(0, 'see [[old-name]]\n');
  const unloads: unknown[][] = [];
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const linking = { docId: parseDocId('id-index'), epoch: 'e1' };
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: unused,
      createFolder: unused,
      rename: unused,
      delete: unused,
      rewriteRenameReferences: (
        mappings,
        renamedAssets,
        renamedFolders,
        attribution,
        _keepOwnLinks,
        authority,
      ) =>
        rewriteStoreRenameReferences(
          {
            documents: new Map([['index.md', index as unknown as Document]]),
            readStoredHeads: async () => [],
            documentNames: () => [storedDocumentPath('index.md')],
            filePaths: () => [],
            textDocumentNames: () => [],
            replayStoredState: async (_name, into) => {
              Y.applyUpdate(into, Y.encodeStateAsUpdate(index));
              return { ok: true, version: { epoch: 'test', seq: 1 } };
            },
            unloadResidents: (unsettled) => unloadResidents(deps.residents, unsettled),
            commitStagedWrites: async () => ({
              kind: 'committed',
              committed: [],
              unsettled: [{ name: storedDocumentPath('index.md'), ...linking }],
              notReplayed: [],
            }),
          },
          mappings,
          renamedAssets,
          renamedFolders,
          attribution,
          authority,
        ),
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
    },
    maxDocBytes: 512 * 1024,
    residents: {
      open: async () => undefined,
      unload: async (...args) => {
        unloads.push(args);
      },
    },
    runExecCommit: inertExecCommit(),
  };

  const outcome = await commitStagedChanges(deps, {
    command: 'mv old-name.md new-name.md',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: movedPageChanges(),
  });

  expect(outcome).toMatchObject({
    kind: 'committed',
    links: {
      rewritten: [{ documentPath: storedDocumentPath('index.md'), rewrites: 1 }],
      skipped: [],
    },
  });
  expect(unloads).toEqual([['index.md', undefined, linking]]);
});

function recordingWindows(): LinkRenameWindows & { readonly events: string[] } {
  const events: string[] = [];
  return {
    events,
    async open() {
      events.push('open');
      return 'window-1';
    },
    async extend() {},
    async close(renameId) {
      events.push(`close:${renameId}`);
    },
  };
}

test('a move over the link cap commits with links not rewritten and opens no rename window', async () => {
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const windows = recordingWindows();
  const rewrites: unknown[] = [];
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: unused,
      createFolder: unused,
      rename: unused,
      delete: unused,
      tallyRenameReferences: async () => ({ reason: 'too_many_linking_documents', cap: 5_000 }),
      rewriteRenameReferences: async (...args) => {
        rewrites.push(args);
        return { rewritten: [], skipped: [] };
      },
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
      linkRenameWindows: windows,
    },
    maxDocBytes: 512 * 1024,
    residents: { open: async () => undefined, unload: async () => undefined },
    runExecCommit: inertExecCommit(),
  };

  const outcome = await commitStagedChanges(deps, {
    command: 'mv old-name.md new-name.md',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: movedPageChanges(),
  });

  expect(outcome).toEqual({
    kind: 'committed',
    committed: [],
    docIds: new Map(),
    createdPaths: new Map(),
    links: {
      rewritten: [],
      skipped: [],
      notRewritten: { reason: 'too_many_linking_documents', cap: 5_000 },
    },
  });
  expect(rewrites).toEqual([]);
  expect(windows.events).toEqual([]);
});

test('a move whose linking pages cannot all be found yet is refused as links-not-ready before anything commits', async () => {
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const committed: string[] = [];
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: unused,
      createFolder: unused,
      rename: unused,
      delete: unused,
      tallyRenameReferences: async () => {
        throw new LinkCandidatesOverCapError('link-index-incomplete', 5_000);
      },
      rewriteRenameReferences: unused,
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async (commit) => {
        committed.push(commit.command);
        return { kind: 'committed', committed: [], unsettled: [] };
      },
    },
    maxDocBytes: 512 * 1024,
    residents: { open: async () => undefined, unload: async () => undefined },
    runExecCommit: (commit, request) => {
      committed.push('catalog');
      return inertExecCommit()(commit, request);
    },
  };

  const outcome = await commitStagedChanges(deps, {
    command: 'mv old-name.md new-name.md',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: movedPageChanges(),
  });

  expect(outcome).toMatchObject({
    kind: 'refused',
    refusal: { code: 'links-not-ready', path: 'old-name.md', retryable: true },
  });
  expect(committed).toEqual([]);
});

test('a move within the link cap opens one rename window and closes it after the rewrite', async () => {
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const windows = recordingWindows();
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: unused,
      createFolder: unused,
      rename: unused,
      delete: unused,
      tallyRenameReferences: async () => undefined,
      rewriteRenameReferences: async () => {
        windows.events.push('rewrite');
        return {
          rewritten: [{ documentPath: storedDocumentPath('index.md'), rewrites: 1 }],
          skipped: [],
        };
      },
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
      linkRenameWindows: windows,
    },
    maxDocBytes: 512 * 1024,
    residents: { open: async () => undefined, unload: async () => undefined },
    runExecCommit: inertExecCommit(),
  };

  const outcome = await commitStagedChanges(deps, {
    command: 'mv old-name.md new-name.md',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: movedPageChanges(),
  });

  expect(outcome).toMatchObject({
    kind: 'committed',
    links: {
      rewritten: [{ documentPath: storedDocumentPath('index.md'), rewrites: 1 }],
      skipped: [],
    },
  });
  expect(windows.events).toEqual(['open', 'rewrite', 'close:window-1']);
});

test('the save measures source bytes instead of trusting the staged byte count', async () => {
  expect(
    await stagedUpdate(
      noPageReplay,
      {
        path: storedDocumentPath('page.md'),
        documentPath: undefined,
        baseVersion: undefined,
        text: 'é'.repeat(9),
        bytes: 0,
        digest: '',
      },
      16,
    ),
  ).toMatchObject({
    refusal: {
      code: 'document-too-large',
      op: 'commit',
      detail: expect.stringContaining('18 UTF-8 bytes'),
    },
  });
});

test('the save bounds aggregate encoded updates before any append', async () => {
  const text = 'x'.repeat(3 * 1024 * 1024 - 1);
  let appended = false;
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const outcome = await commitStagedChanges(
    {
      fileOps: { createDocument: unused, createFolder: unused, rename: unused, delete: unused },
      persistence: {
        replayStoredState: noPageReplay,
        commitStagedWrites: async () => {
          appended = true;
          return { kind: 'committed', committed: [], unsettled: [] };
        },
      },
      maxDocBytes: 4 * 1024 * 1024,
      residents: { open: async () => undefined, unload: async () => {} },
      runExecCommit: inertExecCommit(),
    },
    {
      command: 'create-eight-pages',
      attribution: { actor: 'agent-test', session: 'session', summary: undefined },
      changes: {
        files: [],
        documents: Array.from({ length: 8 }, (_, index) => ({
          path: storedDocumentPath(`page-${index}.md`),
          documentPath: undefined,
          baseVersion: undefined,
          text,
          bytes: text.length,
          digest: '',
        })),
        wrote: [],
        unchanged: [],
        movedDocs: [],
        movedAssets: [],
        stagedBytes: text.length * 8,
        assetLinkRewrites: 0,
        linkRewriteOnlyDocuments: 0,
        catalog: {
          deletedDocs: [],
          renamedDocs: [],
          deletedFolders: [],
          createdFolders: [],
          renamedFolders: [],
          renamedAssets: [],
          deletedAssets: [],
          createdAssets: [],
        },
      },
    },
  );
  expect(outcome).toMatchObject({
    kind: 'refused',
    refusal: { code: 'staged-too-large', op: 'commit' },
  });
  expect(appended).toBe(false);
});

function stagedRequest(documents: readonly StagedDocument[]): StagedCommitRequest {
  return {
    command: 'update-pages',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: {
      documents,
      files: [],
      wrote: [],
      unchanged: [],
      movedDocs: [],
      movedAssets: [],
      stagedBytes: 0,
      assetLinkRewrites: 0,
      linkRewriteOnlyDocuments: 0,
      catalog: {
        deletedDocs: [],
        renamedDocs: [],
        deletedFolders: [],
        createdFolders: [],
        renamedFolders: [],
        renamedAssets: [],
        deletedAssets: [],
        createdAssets: [],
      },
    },
  };
}

const existingPage: StagedDocument = {
  path: storedDocumentPath('page.md'),
  documentPath: storedDocumentPath('page.md'),
  baseVersion: { epoch: 'e', seq: 1 },
  text: 'before\nagent\n',
  bytes: 13,
  digest: '',
};

test('a page save commits through commit deps that carry no file operations and no link finder', async () => {
  let appended = false;
  const deps: Omit<StagedCommitDeps, 'fileOps'> = {
    persistence: {
      replayStoredState: async (_name, into) => {
        into.getText('source').insert(0, 'before\n');
        return { ok: true, version: existingPage.baseVersion };
      },
      commitStagedWrites: async () => {
        appended = true;
        return { kind: 'committed', committed: [], unsettled: [] };
      },
    },
    maxDocBytes: 1024,
    residents: { open: async () => undefined, unload: async () => {} },
    runExecCommit: inertExecCommit(),
  };
  const outcome = await commitStagedChanges(
    deps as StagedCommitDeps,
    stagedRequest([existingPage]),
  );
  expect(outcome.kind).toBe('committed');
  expect(appended).toBe(true);
});

for (const [replayed, code, retryable] of [
  [{ ok: false, reason: 'not-found' }, 'brain-changed', true],
  [{ ok: false, reason: 'unavailable', cause: 'archive-unreachable' }, 'base-unavailable', true],
  [{ ok: false, reason: 'version-unreadable', cause: 'gap' }, 'base-unreadable', false],
  [{ ok: false, reason: 'version-unreadable', cause: 'quarantined' }, 'document-too-large', false],
] as const) {
  test(`save-time ${replayed.reason} refuses ${code} without appending`, async () => {
    let appended = false;
    const unused = async (): Promise<never> => {
      throw new Error('unexpected file operation');
    };
    const outcome = await commitStagedChanges(
      {
        fileOps: { createDocument: unused, createFolder: unused, rename: unused, delete: unused },
        persistence: {
          replayStoredState: async (name, _into, at): Promise<StoredStateReplay> => {
            expect([name, at]).toEqual([existingPage.documentPath, existingPage.baseVersion]);
            return replayed;
          },
          commitStagedWrites: async () => {
            appended = true;
            return { kind: 'committed', committed: [], unsettled: [] };
          },
        },
        maxDocBytes: 1024,
        residents: { open: async () => undefined, unload: async () => {} },
        runExecCommit: inertExecCommit(),
      },
      stagedRequest([existingPage]),
    );
    expect(outcome).toEqual({
      kind: 'refused',
      refusal: {
        code,
        op: 'commit',
        path: 'page.md',
        retryable,
        ...(code === 'document-too-large' ? { detail: QUARANTINED_PAGE_DETAIL } : {}),
      },
    });
    expect(appended).toBe(false);
  });
}

test('save replays the exact selected base before entering catalog exclusivity', async () => {
  const base = new Y.Doc();
  const live = new Y.Doc();
  onTestFinished(() => {
    base.destroy();
    live.destroy();
  });
  base.getText('source').insert(0, 'before\n');
  const update = Y.encodeStateAsUpdate(base);
  Y.applyUpdate(live, update);
  let exclusive = false;
  let appended = false;
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const run = inertExecCommit();
  const outcome = await commitStagedChanges(
    {
      fileOps: { createDocument: unused, createFolder: unused, rename: unused, delete: unused },
      persistence: {
        replayStoredState: async (_name, into, at) => {
          expect(exclusive).toBe(false);
          expect(at).toEqual(existingPage.baseVersion);
          Y.applyUpdate(into, update);
          return { ok: true, version: existingPage.baseVersion };
        },
        commitStagedWrites: async ({ writes }) => {
          expect(exclusive).toBe(true);
          for (const write of writes) Y.applyUpdate(live, write.update);
          appended = true;
          return { kind: 'committed', committed: [], unsettled: [] };
        },
      },
      maxDocBytes: 1024,
      residents: { open: async () => undefined, unload: async () => {} },
      runExecCommit: async (commit, request) => {
        exclusive = true;
        live.getText('source').insert(live.getText('source').length, 'human\n');
        try {
          return await run(commit, request);
        } finally {
          exclusive = false;
        }
      },
    },
    stagedRequest([existingPage]),
  );
  expect(outcome.kind).toBe('committed');
  expect(appended).toBe(true);
  expect(live.getText('source').toString()).toContain('human\n');
  expect(live.getText('source').toString()).toContain('agent\n');
});

test('save admits exact-budget text from a history-heavy existing page', async () => {
  const history = new Y.Doc();
  onTestFinished(() => history.destroy());
  history.getText('source').insert(0, 'before\n');
  for (let index = 0; index < 80; index++) {
    history.getText('source').insert(0, 'x');
    history.getText('source').delete(0, 1);
  }
  expect(Y.encodeStateAsUpdate(history).byteLength).toBeGreaterThan(16);
  expect(
    await stagedUpdate(
      async (_name, into) => {
        Y.applyUpdate(into, Y.encodeStateAsUpdate(history));
        return { ok: true, version: existingPage.baseVersion };
      },
      { ...existingPage, text: 'é'.repeat(8) },
      16,
    ),
  ).toHaveProperty('update');
});

test.each([
  { epoch: 'recreated-page', seq: 0 },
  { epoch: 'page-epoch', seq: 1 },
])('save refuses a substituted replay version %j', async (version) => {
  expect(
    await stagedUpdate(
      async () => ({ ok: true, version }),
      {
        documentPath: storedDocumentPath('page.md'),
        baseVersion: { epoch: 'page-epoch', seq: 0 },
        path: storedDocumentPath('page.md'),
        text: 'replacement\n',
        bytes: 12,
        digest: '',
      },
      1024,
    ),
  ).toEqual({
    refusal: { code: 'brain-changed', retryable: true, op: 'commit', path: 'page.md' },
  });
});

test('save refuses with the path the page still has when the log no longer holds what the tool wrote since it was shown the page', async () => {
  const baseVersion = { epoch: 'page-epoch', seq: 4, shownThrough: 2 };
  expect(
    await stagedUpdate(
      async (_name, _into, _at, laterWritesOf) =>
        laterWritesOf === undefined
          ? { ok: true, version: { epoch: 'page-epoch', seq: 4 } }
          : { ok: false, reason: 'version-unreadable', cause: 'gap' },
      { ...existingPage, path: storedDocumentPath('renamed.md'), baseVersion },
      1024,
    ),
  ).toMatchObject({
    refusal: { code: 'base-unreadable', op: 'commit', path: existingPage.documentPath },
  });
});

test('a delete that a recovering page refuses names the page as busy, not the brain history', async () => {
  const lineage = { id: parseDocId('doc-old-name'), epoch: 'epoch-1' };
  const admission = new DocumentAdmission({
    registry: {
      idForPath: (name) => (name === 'old-name.md' ? lineage.id : undefined),
      pathForId: (id) => (id === lineage.id ? storedDocumentPath('old-name.md') : undefined),
      list: () => [storedDocumentPath('old-name.md')],
      currentEpochForPath: () => lineage.epoch,
    },
    timers: { setTimeout: () => undefined, clearTimeout: () => {} },
  });
  const resident = new Y.Doc();
  admission.loaded(resident, lineage, 1);
  let committed = 0;
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const deps: StagedCommitDeps = {
    fileOps: { createDocument: unused, createFolder: unused, rename: unused, delete: unused },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => {
        committed += 1;
        return { kind: 'committed', committed: [], unsettled: [] };
      },
    },
    maxDocBytes: 4 * 1024 * 1024,
    residents: { open: async () => undefined, unload: async () => undefined },
    runExecCommit: inertExecCommit(),
    admission,
  };
  const remove = () =>
    commitStagedChanges(deps, {
      command: 'rm old-name.md',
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
        linkRewriteOnlyDocuments: 0,
        catalog: {
          deletedDocs: [{ path: storedDocumentPath('old-name.md') }],
          renamedDocs: [],
          deletedFolders: [],
          createdFolders: [],
          renamedFolders: [],
          renamedAssets: [],
          deletedAssets: [],
          createdAssets: [],
        },
      },
    });

  expect(await remove()).toMatchObject({ kind: 'committed' });
  expect(committed).toBe(1);
  admission.failed(resident, lineage, 'residual-append-failed');
  expect(await remove()).toMatchObject({
    kind: 'refused',
    refusal: { code: 'document-busy', retryable: true },
  });
  expect(committed).toBe(1);
  admission.destroy();
});

describe('a staged replace of a stored file', () => {
  const encoder = new TextEncoder();
  const EMPTY_CATALOG = {
    deletedDocs: [],
    renamedDocs: [],
    deletedFolders: [],
    createdFolders: [],
    renamedFolders: [],
    renamedAssets: [],
    deletedAssets: [],
    createdAssets: [],
  };

  function replaceOf(path: string, bytes: Uint8Array): StagedStoredFile {
    return {
      path,
      bytes,
      sha256: 'new-sha',
      assetClass: 'text',
      contentType: 'text/plain',
      replaces: { path, sha256: 'stored-sha' },
    };
  }

  function rig() {
    const stored: string[] = [];
    const requests: ExecCatalogRequest[] = [];
    const unused = async (): Promise<never> => {
      throw new Error('unexpected file operation');
    };
    const deps: StagedCommitDeps = {
      fileOps: { createDocument: unused, createFolder: unused, rename: unused, delete: unused },
      persistence: {
        replayStoredState: noPageReplay,
        commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
      },
      maxDocBytes: 4 * 1024 * 1024,
      residents: { open: async () => undefined, unload: async () => undefined },
      storeFile: async (file) => {
        stored.push(file.path);
        return 'created';
      },
      runExecCommit: (commit, request) => {
        requests.push(request);
        return inertExecCommit()(commit, request);
      },
    };
    return { deps, stored, requests };
  }

  function commit(
    deps: StagedCommitDeps,
    files: readonly StagedStoredFile[],
    limit: { limitWrittenFiles?: true } = {},
  ) {
    return commitStagedChanges(deps, {
      ...limit,
      command: "sed -i 's/one/two/' config.json",
      attribution: { actor: 'agent-test', session: 'mcp-tracker', summary: undefined },
      changes: {
        wrote: [],
        unchanged: [],
        documents: [],
        files,
        movedDocs: [],
        movedAssets: [],
        stagedBytes: 0,
        assetLinkRewrites: 0,
        linkRewriteOnlyDocuments: 0,
        catalog: EMPTY_CATALOG,
      },
    });
  }

  test('stores the new bytes and records each replace', async () => {
    const { deps, stored, requests } = rig();

    await commit(deps, [
      replaceOf('closed.json', encoder.encode('{}\n')),
      replaceOf('binary.json', Uint8Array.of(0xff, 0xfe, 0x00)),
    ]);

    expect(stored).toEqual(['closed.json', 'binary.json']);
    expect(requests.map((request) => request.replacedAssets?.map((asset) => asset.path))).toEqual([
      ['closed.json', 'binary.json'],
    ]);
  });

  function manyFiles(count: number): StagedStoredFile[] {
    return Array.from({ length: count }, (_, index) => ({
      ...replaceOf(`data/f${index}.json`, encoder.encode(`{"f":${index}}\n`)),
      sha256: `sha-${index}`,
    }));
  }

  test('after an upload fails, starts no other upload and settles the ones in flight before reporting the first failure', async () => {
    const { deps } = rig();
    let started = 0;
    let settled = 0;
    let committed = false;

    const outcome = commit(
      {
        ...deps,
        persistence: {
          ...deps.persistence,
          commitStagedWrites: async () => {
            committed = true;
            return { kind: 'committed', committed: [], unsettled: [] };
          },
        },
        storeFile: async (file) => {
          started += 1;
          try {
            await new Promise((resolve) =>
              setTimeout(resolve, file.path === 'data/f0.json' ? 0 : 5),
            );
            if (file.path === 'data/f0.json' || file.path === 'data/f1.json')
              throw new Error(`could not store ${file.path}`);
            return 'created';
          } finally {
            settled += 1;
          }
        },
      },
      manyFiles(20),
    );

    await expect(outcome).rejects.toThrow('could not store data/f0.json');
    expect(started).toBe(8);
    expect(settled).toBe(started);
    expect(committed).toBe(false);
  });

  test('never uploads two files with the same content at once', async () => {
    const { deps } = rig();
    const stored: string[] = [];
    const inFlight = new Map<string, number>();
    let mostSameKey = 0;
    const files = [...manyFiles(3), ...manyFiles(3)].map((file, index) => ({
      ...file,
      path: `data/copy${index}.json`,
    }));

    const outcome = await commit(
      {
        ...deps,
        storeFile: async (file) => {
          const now = (inFlight.get(file.sha256) ?? 0) + 1;
          inFlight.set(file.sha256, now);
          mostSameKey = Math.max(mostSameKey, now);
          await new Promise((resolve) => setTimeout(resolve, 1));
          inFlight.set(file.sha256, now - 1);
          stored.push(file.path);
          return 'created';
        },
      },
      files,
    );

    expect(outcome).toMatchObject({ kind: 'committed' });
    expect(mostSameKey).toBe(1);
    expect([...stored].sort()).toEqual(files.map((file) => file.path).sort());
  });

  test('stores up to 8 files at once, all of them before the commit', async () => {
    const { deps } = rig();
    const stored: string[] = [];
    let inFlight = 0;
    let mostInFlight = 0;
    let storedAtCommit: number | undefined;
    const files = manyFiles(20);

    const outcome = await commit(
      {
        ...deps,
        storeFile: async (file) => {
          inFlight += 1;
          mostInFlight = Math.max(mostInFlight, inFlight);
          await Promise.resolve();
          inFlight -= 1;
          stored.push(file.path);
          return 'created';
        },
        persistence: {
          ...deps.persistence,
          commitStagedWrites: async () => {
            storedAtCommit = stored.length;
            return { kind: 'committed', committed: [], unsettled: [] };
          },
        },
      },
      files,
    );

    expect(outcome).toMatchObject({ kind: 'committed' });
    expect(mostInFlight).toBe(8);
    expect(storedAtCommit).toBe(20);
    expect([...stored].sort()).toEqual(files.map((file) => file.path).sort());
  });

  test('stores every file before taking the catalog lock', async () => {
    const { deps, stored } = rig();
    let storedAtLock: number | undefined;

    const outcome = await commit(
      {
        ...deps,
        runExecCommit: (run, request) => {
          storedAtLock = stored.length;
          return deps.runExecCommit(run, request);
        },
      },
      manyFiles(20),
    );

    expect(outcome).toMatchObject({ kind: 'committed' });
    expect(storedAtLock).toBe(20);
  });

  test('a refused commit releases the files it stored and not those whose bytes were already stored', async () => {
    const { deps } = rig();
    const released: string[] = [];

    const outcome = await commit(
      {
        ...deps,
        storeFile: async (file) => (file.path === 'data/f0.json' ? 'exists' : 'created'),
        releaseStoredFiles: async (files) => {
          released.push(...files.map((file) => file.path));
        },
        runExecCommit: refusingExecCommit('name-collision', 'data/f1.json'),
      },
      manyFiles(4),
    );

    expect(outcome).toMatchObject({ kind: 'refused', refusal: { code: 'name-collision' } });
    expect([...released].sort()).toEqual(['data/f1.json', 'data/f2.json', 'data/f3.json']);
  });

  test('a failed upload releases the files already stored before reporting the failure', async () => {
    const { deps } = rig();
    const released: string[] = [];

    const outcome = commit(
      {
        ...deps,
        storeFile: async (file) => {
          if (file.path === 'data/f2.json') throw new Error(`could not store ${file.path}`);
          return 'created';
        },
        releaseStoredFiles: async (files) => {
          released.push(...files.map((file) => file.path));
        },
      },
      manyFiles(3),
    );

    await expect(outcome).rejects.toThrow('could not store data/f2.json');
    expect([...released].sort()).toEqual(['data/f0.json', 'data/f1.json']);
  });

  test('a release that fails leaves a refused command its refusal and a failed upload its error', async () => {
    const { deps } = rig();
    const releaseStoredFiles = async () => {
      throw new Error('SQLITE_IOERR: disk I/O error');
    };

    const refused = await commit(
      {
        ...deps,
        storeFile: async () => 'created',
        releaseStoredFiles,
        runExecCommit: refusingExecCommit('name-collision', 'data/f1.json'),
      },
      manyFiles(2),
    );
    const failed = commit(
      {
        ...deps,
        storeFile: async (file) => {
          if (file.path === 'data/f1.json') throw new Error(`could not store ${file.path}`);
          return 'created';
        },
        releaseStoredFiles,
      },
      manyFiles(2),
    );

    expect(refused).toMatchObject({ kind: 'refused', refusal: { code: 'name-collision' } });
    await expect(failed).rejects.toThrow('could not store data/f1.json');
  });

  test('a committed command releases none of its files', async () => {
    const { deps } = rig();
    const released: string[] = [];

    const outcome = await commit(
      {
        ...deps,
        storeFile: async () => 'created',
        releaseStoredFiles: async (files) => {
          released.push(...files.map((file) => file.path));
        },
      },
      manyFiles(3),
    );

    expect(outcome).toMatchObject({ kind: 'committed' });
    expect(released).toEqual([]);
  });

  test('commits a command that writes 100 files', async () => {
    const { deps, stored } = rig();

    const outcome = await commit(deps, manyFiles(100), { limitWrittenFiles: true });

    expect(outcome).toMatchObject({ kind: 'committed' });
    expect(stored).toHaveLength(100);
  });

  test('commits more than 100 files when the caller asks for no write limit', async () => {
    const { deps, stored } = rig();

    const outcome = await commit(deps, manyFiles(512));

    expect(outcome).toMatchObject({ kind: 'committed' });
    expect(stored).toHaveLength(512);
  });

  test('refuses a command that writes more than 100 files and stores none of them', async () => {
    const { deps, stored, requests } = rig();

    const outcome = await commit(deps, manyFiles(101), { limitWrittenFiles: true });

    expect(outcome).toMatchObject({
      kind: 'refused',
      refusal: { code: 'too-many-files', path: '', detail: '101' },
    });
    expect(stored).toEqual([]);
    expect(requests).toEqual([]);
  });

  test('counts written pages and stored files together toward the 100-file limit', async () => {
    const { deps, stored, requests } = rig();
    const pages = Array.from({ length: 50 }, (_, index) => ({
      ...existingPage,
      path: storedDocumentPath(`notes/p${index}.md`),
      documentPath: storedDocumentPath(`notes/p${index}.md`),
    }));

    const outcome = await commitStagedChanges(deps, {
      command: 'seed notes',
      attribution: { actor: 'agent-test', session: 'mcp-tracker', summary: undefined },
      limitWrittenFiles: true,
      changes: {
        wrote: [],
        unchanged: [],
        documents: pages,
        files: manyFiles(51),
        movedDocs: [],
        movedAssets: [],
        stagedBytes: 0,
        assetLinkRewrites: 0,
        linkRewriteOnlyDocuments: 0,
        catalog: EMPTY_CATALOG,
      },
    });

    expect(outcome).toMatchObject({ kind: 'refused', refusal: { code: 'too-many-files' } });
    expect(stored).toEqual([]);
    expect(requests).toEqual([]);
  });

  test('counts every written page when a runner reports no link-rewrite count', async () => {
    const { deps, stored, requests } = rig();
    const pages = Array.from({ length: 101 }, (_, index) => ({
      ...existingPage,
      path: storedDocumentPath(`notes/p${index}.md`),
      documentPath: storedDocumentPath(`notes/p${index}.md`),
    }));

    const outcome = await commitStagedChanges(deps, {
      command: 'seed notes',
      attribution: { actor: 'agent-test', session: 'mcp-tracker', summary: undefined },
      limitWrittenFiles: true,
      changes: {
        wrote: [],
        unchanged: [],
        documents: pages,
        files: [],
        movedDocs: [],
        movedAssets: [],
        stagedBytes: 0,
        assetLinkRewrites: 0,
        catalog: EMPTY_CATALOG,
      },
    });

    expect(outcome).toMatchObject({
      kind: 'refused',
      refusal: { code: 'too-many-files', detail: '101' },
    });
    expect(stored).toEqual([]);
    expect(requests).toEqual([]);
  });

  test('never counts more link-rewrite pages than the command staged', async () => {
    const { deps } = rig();

    const outcome = await commitStagedChanges(deps, {
      command: 'seed data',
      attribution: { actor: 'agent-test', session: 'mcp-tracker', summary: undefined },
      limitWrittenFiles: true,
      changes: {
        wrote: [],
        unchanged: [],
        documents: [],
        files: manyFiles(101),
        movedDocs: [],
        movedAssets: [],
        stagedBytes: 0,
        assetLinkRewrites: 0,
        linkRewriteOnlyDocuments: 5,
        catalog: EMPTY_CATALOG,
      },
    });

    expect(outcome).toMatchObject({
      kind: 'refused',
      refusal: { code: 'too-many-files', detail: '101' },
    });
  });
});

test.each([
  ['a text document', 'src/notes.ts', 0],
  ['a page', 'notes.md', 1],
] as const)(
  'an exec write to %s that holds a stored Markdown fragment keeps that fragment only on a page',
  async (_kind, path, fragmentLength) => {
    const stored = new Y.Doc();
    onTestFinished(() => stored.destroy());
    stored.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    stored.getText('source').insert(0, '# Title\r\n');
    const staged = await stagedUpdate(
      async (_name, into) => {
        Y.applyUpdate(into, Y.encodeStateAsUpdate(stored));
        return { ok: true, version: existingPage.baseVersion };
      },
      {
        ...existingPage,
        path: storedDocumentPath(path),
        documentPath: storedDocumentPath(path),
        text: '# Title\r\n- appended\r\n',
      },
      1024,
    );
    if (!('update' in staged)) throw new Error(`staged update refused: ${staged.refusal.code}`);
    Y.applyUpdate(stored, staged.update);
    expect(stored.getText('source').toString()).toBe('# Title\r\n- appended\r\n');
    expect(stored.getXmlFragment('default').length).toBe(fragmentLength);
  },
);

test('an exec BOM restore preserves a text document caret, peer edit, and owner undo', async () => {
  const live = new Y.Doc();
  const peer = new Y.Doc();
  onTestFinished(() => {
    live.destroy();
    peer.destroy();
  });
  const liveText = live.getText('source');
  liveText.insert(0, '\uFEFFalpha\nbeta\n');
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(live));
  const caret = Y.createRelativePositionFromTypeIndex(liveText, 3);
  const stage = async (text: string, seq: number): Promise<Uint8Array> => {
    const version = { epoch: 'text-epoch', seq };
    const staged = await stagedUpdate(
      async (_name, into, at) => {
        expect(at).toEqual(version);
        Y.applyUpdate(into, Y.encodeStateAsUpdate(live));
        return { ok: true, version };
      },
      {
        path: storedDocumentPath('selection.txt'),
        documentPath: 'selection.txt' as DocumentPath,
        baseVersion: version,
        text,
        bytes: Buffer.byteLength(text),
        digest: '',
      },
      1024,
    );
    if (!('update' in staged)) throw new Error(`staged update refused: ${staged.refusal.code}`);
    return staged.update;
  };
  const apply = (update: Uint8Array): void => {
    Y.applyUpdate(live, update);
    Y.applyUpdate(peer, update);
  };

  apply(await stage('alpha\nbeta\n', 0));
  expect(Y.createAbsolutePositionFromRelativePosition(caret, live)?.index).toBe(2);

  const restoreDeltas: unknown[] = [];
  liveText.observe((event) => restoreDeltas.push(event.delta));
  apply(await stage('\uFEFFalpha\nbeta\n', 1));
  expect({
    restoreDeltas,
    liveCaret: Y.createAbsolutePositionFromRelativePosition(caret, live)?.index,
    peerCaret: Y.createAbsolutePositionFromRelativePosition(caret, peer)?.index,
  }).toEqual({
    restoreDeltas: [[{ insert: '\uFEFF' }]],
    liveCaret: 3,
    peerCaret: 3,
  });

  const peerText = peer.getText('source');
  peerText.insert(peerText.length - 1, ' PEER');
  Y.applyUpdate(live, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(live)));
  const ownerOrigin = Symbol('owner');
  const undo = new Y.UndoManager(liveText, { trackedOrigins: new Set([ownerOrigin]) });
  live.transact(() => {
    const position = Y.createAbsolutePositionFromRelativePosition(caret, live);
    if (position === null) throw new Error('caret no longer resolves');
    liveText.insert(position.index, 'X');
  }, ownerOrigin);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(live, Y.encodeStateVector(peer)));
  expect(liveText.toString()).toBe('\uFEFFalXpha\nbeta PEER\n');
  expect(peerText.toString()).toBe('\uFEFFalXpha\nbeta PEER\n');
  undo.undo();
  expect(liveText.toString()).toBe('\uFEFFalpha\nbeta PEER\n');
});

test('a commit holds the catalog to the storage limit only when its request asks', async () => {
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const asked: (true | undefined)[] = [];
  const deps: StagedCommitDeps = {
    fileOps: {
      createDocument: unused,
      createFolder: unused,
      rename: unused,
      delete: unused,
      rewriteRenameReferences: unused,
    },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
    },
    maxDocBytes: 512 * 1024,
    residents: { open: async () => undefined, unload: async () => undefined },
    runExecCommit: (commit, request) => {
      asked.push(request.enforceStorageQuota);
      return inertExecCommit()(commit, request);
    },
  };
  const request = {
    command: 'mkdir notes',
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
      linkRewriteOnlyDocuments: 0,
      catalog: {
        deletedDocs: [],
        renamedDocs: [],
        deletedFolders: [],
        createdFolders: ['notes'],
        renamedFolders: [],
        renamedAssets: [],
        deletedAssets: [],
        createdAssets: [],
      },
    },
  } satisfies StagedCommitRequest;

  await commitStagedChanges(deps, request);
  await commitStagedChanges(deps, { ...request, enforceStorageQuota: true });

  expect(asked).toEqual([undefined, true]);
});

describe('a commit that publishes pages records them as created by the writer that supplied them', () => {
  const staging = '.agents/skills/ok-import-1';
  const dest = '.agents/skills/pdf';

  async function publish(publishedPages: readonly string[]) {
    const events: string[] = [];
    const unused = async (): Promise<never> => {
      throw new Error('unexpected file operation');
    };
    const { suppliedWriterId } = parseAgentBodyFields({ agentId: 'api-caller-a' });
    if (suppliedWriterId === undefined) throw new Error('expected a writer id');
    const deps: StagedCommitDeps = {
      fileOps: {
        createDocument: unused,
        createFolder: unused,
        rename: unused,
        delete: unused,
        settleExecCommit: async () => {
          events.push('settled');
          return [];
        },
      },
      persistence: {
        replayStoredState: noPageReplay,
        commitStagedWrites: async () => ({ kind: 'committed', committed: [], unsettled: [] }),
      },
      maxDocBytes: 512 * 1024,
      residents: { open: async () => undefined, unload: async () => {} },
      agentCreates: {
        recordAgentCreate: (id, writerId) => {
          events.push(`record ${id} by ${writerId === suppliedWriterId ? 'writer' : writerId}`);
        },
      },
      runExecCommit: (commit) =>
        commit({
          ok: true,
          docIds: new Map([
            [storedDocumentPath(`${dest}/SKILL.md`), { id: parseDocId('doc-skill'), epoch: 'e' }],
            [
              storedDocumentPath(`${dest}/refs/guide.md`),
              { id: parseDocId('doc-guide'), epoch: 'e' },
            ],
            [`${dest}/README` as DocumentPath, { id: parseDocId('doc-empty-readme'), epoch: 'e' }],
          ]),
          createdPaths: new Map(),
          executableChanges: [],
          sql: () => {},
          settle: () => ({
            removedDocs: [],
            deletedDocs: [],
            deletedAssets: [],
            discardedUploads: [],
            movedDocs: [],
          }),
        }),
    };
    const outcome = await commitStagedChanges(deps, {
      command: `mv ${staging} ${dest}`,
      attribution: { actor: 'agent-a', session: 'session', summary: undefined },
      suppliedWriterId,
      publishedPages,
      changes: {
        wrote: [],
        unchanged: [],
        documents: [],
        files: [],
        movedDocs: [],
        movedAssets: [],
        stagedBytes: 0,
        assetLinkRewrites: 0,
        linkRewriteOnlyDocuments: 0,
        catalog: {
          deletedDocs: [],
          renamedDocs: [],
          deletedFolders: [],
          createdFolders: [],
          renamedFolders: [{ from: staging, to: dest }],
          renamedAssets: [],
          deletedAssets: [],
          createdAssets: [],
        },
      },
    });
    expect(outcome).toMatchObject({ kind: 'committed' });
    return events;
  }

  test('each published page this commit placed is recorded under the id the move carried, before the commit settles', async () => {
    expect(await publish([`${dest}/SKILL.md`, `${dest}/refs/guide.md`])).toEqual([
      'record doc-skill by writer',
      'record doc-guide by writer',
      'settled',
    ]);
  });

  test('a published path that names no page this commit placed records nothing', async () => {
    expect(await publish([`${dest}/refs/kept.md`])).toEqual(['settled']);
  });
});
