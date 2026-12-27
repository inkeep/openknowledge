import { SKILL_SERVE_MAX_BYTES } from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { skillBundleContentHash } from '@inkeep/openknowledge-core/skills-catalog/bundle-hash';
import { describe, expect, test, vi } from 'vitest';
import { memoryStore } from '../bash/crdt-fs.test-helper.ts';
import type { AssetStore, SkillImportRecords } from '../storage/providers.ts';
import { streamedAssets } from './catalog.test-helper.ts';
import { createSkillCatalog, exceedsServingLimits, type SkillCatalog } from './catalog.ts';
import {
  skillRenameHashes,
  storedSkillBundle,
  storedSkillProvenanceHost,
} from './stored-skill-provenance.ts';

const FOLDER = '.agents/skills/pdf';
const SKILL_MD = '---\nname: pdf\ndescription: PDF.\n---\n\n# PDF\n';
const GUIDE = '# Guide\n';
const MIB = 1024 * 1024;

const records: SkillImportRecords = {
  pdf: {
    source: 'acme/tools',
    contentHash: 'upstream',
    localHash: 'as-imported',
    importedAt: '2026-10-01T00:00:00.000Z',
  },
};

const host = storedSkillProvenanceHost({
  records: { read: async () => records, change: () => Promise.reject(new Error('no change')) },
});

function recording(recorded: SkillImportRecords) {
  let current = recorded;
  return {
    current: () => current,
    host: storedSkillProvenanceHost({
      records: {
        read: async () => current,
        change: async (update) => {
          current = update(current);
        },
      },
    }),
  };
}

const numbered = (count: number, name: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => name(index));

function skillStore(
  pages: Readonly<Record<string, string>>,
  files: Readonly<Record<string, number>> = {},
) {
  const inFolder = <Value>(entries: Readonly<Record<string, Value>>) =>
    Object.entries(entries).map(([path, value]): [string, Value] => [`${FOLDER}/${path}`, value]);
  const store = memoryStore(Object.fromEntries(inFolder(pages)), [], {
    assets: Object.fromEntries(inFolder(files).map(([path, byteLength]) => [path, { byteLength }])),
  });
  const openFile = vi.fn<AssetStore['get']>(async () => ({ ok: false, reason: 'not-found' }));
  const catalog = createSkillCatalog({ ...store, assets: { get: openFile } });
  return { store, catalog, openFile, readStoredHead: store.ledger.readStoredHead };
}

const provenanceOf = (reads: Parameters<typeof storedSkillBundle>[0]) =>
  host.forStore({ ...reads, importedBy: 'test-writer', authority: async () => undefined });

const manyPages = Object.fromEntries(
  numbered(600, (index) => `references/${index}.md`).map((path) => [path, GUIDE]),
);
const largeFiles = Object.fromEntries(
  numbered(5, (index) => `assets/${index}.png`).map((path) => [path, 4 * MIB]),
);

describe('an imported skill whose folder is past the serving limits', () => {
  test.each([
    { label: 'too many pages', pages: { 'SKILL.md': SKILL_MD, ...manyPages }, files: {} },
    {
      label: 'too many pages and no name',
      pages: { 'SKILL.md': '---\ndescription: PDF.\n---\n', ...manyPages },
      files: {},
    },
    { label: 'too many bytes of files', pages: { 'SKILL.md': SKILL_MD }, files: largeFiles },
    {
      label: 'too many bytes of pages',
      pages: {
        'SKILL.md': SKILL_MD,
        ...Object.fromEntries(
          numbered(4, (index) => `references/${index}.md`).map((path) => [
            path,
            'x'.repeat(5 * MIB),
          ]),
        ),
      },
      files: {},
    },
  ])(
    'with $label lists as Modified without reading its files and has no stored hash',
    async ({ pages, files }) => {
      const { store, catalog, openFile, readStoredHead } = skillStore(pages, files);
      const [listed] = await catalog.listServedSkills();
      if (listed === undefined) throw new Error('the skill is not listed');
      expect(listed.servable).toBe(false);
      store.counts.mirrorReads = 0;
      store.counts.headReads = 0;

      expect(await host.forList(catalog).fields(listed)).toEqual({
        origin: {
          source: 'acme/tools',
          publisher: null,
          skill: null,
          importedAt: '2026-10-01T00:00:00.000Z',
          autoUpdate: null,
        },
        modified: true,
      });
      expect(store.counts).toMatchObject({ mirrorReads: 0, headReads: 0 });

      expect(await provenanceOf({ catalog, readStoredHead }).storedSkill(FOLDER)).toEqual({
        kind: 'oversized',
      });
      expect(openFile).not.toHaveBeenCalled();
    },
  );

  test('is not called Modified when its import recorded no hash to compare with', async () => {
    const { catalog } = skillStore({ 'SKILL.md': SKILL_MD }, largeFiles);
    const [listed] = await catalog.listServedSkills();
    if (listed === undefined) throw new Error('the skill is not listed');
    const { localHash: _none, ...entry } = records.pdf;

    expect(await recording({ pdf: entry }).host.forList(catalog).fields(listed)).not.toHaveProperty(
      'modified',
    );
  });

  const writing = (reads: Parameters<typeof storedSkillBundle>[0], held: SkillImportRecords) => {
    const { current, host: recordingHost } = recording(held);
    return {
      current,
      provenance: recordingHost.forStore({
        ...reads,
        importedBy: 'test-writer',
        authority: async () => undefined,
      }),
    };
  };

  test('keeps the hash its import recorded when it is renamed, so edits still show once it is trimmed', async () => {
    const { catalog, readStoredHead } = skillStore({ 'SKILL.md': SKILL_MD }, largeFiles);
    const { current, provenance } = writing({ catalog, readStoredHead }, records);

    await provenance.renamed(
      'pdf',
      'pdf-forms',
      await skillRenameHashes({ catalog, readStoredHead }, FOLDER, 'pdf-forms'),
    );

    expect(current()).toEqual({ 'pdf-forms': { ...records.pdf, files: [] } });
  });

  test('keeps the hash its import recorded when an update leaves it past the limits', async () => {
    const { catalog, readStoredHead } = skillStore({ 'SKILL.md': SKILL_MD }, largeFiles);
    const { current, provenance } = writing({ catalog, readStoredHead }, records);

    await provenance.reimported(
      'pdf',
      records.pdf,
      { contentHash: 'upstream-2', files: ['references/guide.md'] },
      FOLDER,
    );

    expect(current().pdf).toMatchObject({ contentHash: 'upstream-2', localHash: 'as-imported' });
  });

  test.each([
    { label: 'too many pages', pages: manyPages, files: {} },
    { label: 'too many bytes of files', pages: {}, files: largeFiles },
  ])('with $label still hashes the few files an update asks about', async ({ pages, files }) => {
    const { store, catalog, openFile, readStoredHead } = skillStore(
      { ...pages, 'SKILL.md': SKILL_MD, 'references/guide.md': GUIDE },
      files,
    );

    const bundle = await storedSkillBundle(
      { catalog, readStoredHead },
      FOLDER,
      new Set(['references/guide.md', 'references/not-here.md']),
    );

    expect(bundle).toEqual({
      kind: 'read',
      skillMd: SKILL_MD,
      files: ['references/guide.md'],
      contentHash: skillBundleContentHash(SKILL_MD, [
        { relPath: 'references/guide.md', content: GUIDE },
      ]),
    });
    expect(store.counts.mirrorReads).toBeLessThan(10);
    expect(openFile).not.toHaveBeenCalled();
  });
});

describe('a skill at the serving limits', () => {
  const others = SKILL_SERVE_MAX_BYTES - Buffer.byteLength(SKILL_MD);
  const pagesBeside = (count: number) =>
    Object.fromEntries(
      numbered(count, (index) => `references/${index}.md`).map((path) => [path, GUIDE]),
    );
  const smallFiles = (count: number) =>
    Object.fromEntries(numbered(count, (index) => `assets/${index}.png`).map((path) => [path, 1]));

  test.each([
    { label: '512 pages', pages: pagesBeside(511), files: {}, fits: true },
    { label: '513 pages', pages: pagesBeside(512), files: {}, fits: false },
    { label: '512 pages and files', pages: pagesBeside(500), files: smallFiles(11), fits: true },
    { label: '513 pages and files', pages: pagesBeside(500), files: smallFiles(12), fits: false },
    {
      label: '16 MiB with a file',
      pages: {},
      files: { 'assets/logo.png': others },
      fits: true,
    },
    {
      label: '16 MiB and a byte with a file',
      pages: {},
      files: { 'assets/logo.png': others + 1 },
      fits: false,
    },
    { label: '16 MiB of pages', pages: { 'big.md': 'x'.repeat(others) }, files: {}, fits: true },
    {
      label: '16 MiB and a byte of pages',
      pages: { 'big.md': 'x'.repeat(others + 1) },
      files: {},
      fits: false,
    },
  ])('of $label is served and hashed: $fits', async ({ pages, files, fits }) => {
    const { store, readStoredHead } = skillStore({ 'SKILL.md': SKILL_MD, ...pages }, files);
    const catalog = createSkillCatalog({ ...store, assets: streamedAssets(store) });

    const [listed] = await catalog.listServedSkills();
    expect(listed).toMatchObject({ servable: fits });
    expect(listed && exceedsServingLimits(listed)).toBe(!fits);
    expect(await provenanceOf({ catalog, readStoredHead }).storedSkill(FOLDER)).toMatchObject({
      kind: fits ? 'read' : 'oversized',
    });
  });

  test.each([
    { label: 'exactly at', extra: 0, kind: 'read' },
    { label: 'one byte past', extra: 1, kind: 'oversized' },
  ])(
    'counts saved text the list has not caught up with, $label the byte limit',
    async ({ extra, kind }) => {
      const { catalog } = skillStore({ 'SKILL.md': SKILL_MD, 'big.md': GUIDE });

      expect(
        await provenanceOf({
          catalog,
          readStoredHead: async (path) => ({
            ok: true,
            content: path.endsWith('/SKILL.md') ? SKILL_MD : 'x'.repeat(others + extra),
          }),
        }).storedSkill(FOLDER),
      ).toMatchObject({ kind });
    },
  );
});

test('hashing a stored skill looks at the brain as often for many binary files as for a few', async () => {
  const listings = async (count: number) => {
    const files = Object.fromEntries(
      numbered(count, (index) => `assets/${index}.png`).map((path) => [path, 8]),
    );
    const { store, readStoredHead } = skillStore({ 'SKILL.md': SKILL_MD }, files);
    const catalog = createSkillCatalog({ ...store, assets: streamedAssets(store) });

    expect(await provenanceOf({ catalog, readStoredHead }).storedSkill(FOLDER)).toMatchObject({
      contentHash: skillBundleContentHash(
        SKILL_MD,
        Object.keys(files).map((path) => ({
          relPath: path,
          content: null,
          bytes: new Uint8Array(8),
        })),
      ),
    });
    expect(store.calls.assetReads).toBe(count);
    return store.calls.catalogSnapshot + store.calls.folderGraph;
  };

  const few = await listings(2);
  expect(few).toBeGreaterThan(0);
  expect(await listings(64)).toBe(few);
});

describe('hashing a stored skill', () => {
  const pages = ['scripts/run.py', 'references/é.md', 'references/a.md', 'B.md'];
  const files = ['assets/logo.png', 'references/b.png', 'a.bin'];
  const pageAt = (path: string): DocumentPath => storedDocumentPath(`${FOLDER}/${path}`);

  function holding(readAsset: (relPath: string) => Promise<Uint8Array | undefined>): SkillCatalog {
    return {
      listServedSkills: async () => [],
      listServedSkillsWithRevision: async () => ({ skills: [], revision: undefined }),
      listServedSkillsWithContent: () => Promise.reject(new Error('unexpected content list')),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
      openServedSkill: async () => ({
        kind: 'opened',
        pages: ['SKILL.md', ...pages].map((path) => ({ path: pageAt(path), text: 'listed' })),
        assets: files.map((path) => ({
          path: `${FOLDER}/${path}`,
          read: () => readAsset(path),
        })),
      }),
    };
  }

  test('takes in each file before it reads the next, so it never holds the folder in memory', async () => {
    const oneFile = new Uint8Array(8);
    const fillOf = (path: string) => files.indexOf(path) + 1;
    const open = { now: 0, most: 0 };

    const bundle = await provenanceOf({
      catalog: holding(async (path) => oneFile.fill(fillOf(path))),
      readStoredHead: async (path) => {
        open.now += 1;
        open.most = Math.max(open.most, open.now);
        await new Promise((resolve) => setImmediate(resolve));
        open.now -= 1;
        return { ok: true, content: `stored ${path}` };
      },
    }).storedSkill(FOLDER);

    expect(bundle).toEqual({
      kind: 'read',
      skillMd: `stored ${FOLDER}/SKILL.md`,
      files: [...pages, ...files],
      contentHash: skillBundleContentHash(`stored ${FOLDER}/SKILL.md`, [
        ...pages.map((path) => ({ relPath: path, content: `stored ${FOLDER}/${path}` })),
        ...files.map((path) => ({
          relPath: path,
          content: null,
          bytes: new Uint8Array(8).fill(fillOf(path)),
        })),
      ]),
    });
    expect(open.most).toBe(1);
  });

  test('stops once saved text the list has not caught up with passes the byte limit', async () => {
    const readStoredHead = vi.fn(async () => ({ ok: true as const, content: 'x'.repeat(6 * MIB) }));

    const bundle = await provenanceOf({
      catalog: holding(async () => new Uint8Array(8)),
      readStoredHead,
    }).storedSkill(FOLDER);

    expect(bundle).toEqual({ kind: 'oversized' });
    expect(readStoredHead.mock.calls.length).toBeLessThan(pages.length + 1);
  });
});
