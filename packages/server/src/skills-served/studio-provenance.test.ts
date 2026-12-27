import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { Bash, InMemoryFs } from 'just-bash/browser';
import { afterEach, assert, beforeEach, describe, expect, test } from 'vitest';
import { outsideTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import { successfulExec } from '../bash/crdt-fs.test-helper.ts';
import { getLogger } from '../logger.ts';
import { createSkillProvenance, skillsLockPath } from '../skill-provenance.ts';
import { readSkillsLockFile } from '../skills-lock-store.ts';
import { publicSkillFetchTransports } from '../skills-marketplace/fetch-transports.test-helper.ts';
import { catalogOfFiles } from './catalog.test-helper.ts';
import type { ServedSkill, SkillCatalog } from './catalog.ts';
import { skillRenameHashes } from './stored-skill-provenance.ts';
import {
  type StudioSkillProvenanceWriter,
  studioSkillProvenanceHost,
} from './studio-provenance.ts';
import { importStudioSkill, type StudioSkillStore } from './studio-writes.ts';

const BOM = '\uFEFF';
const skillMd = `${BOM}---\nname: pdf\ndescription: PDF.\n---\n\n# PDF\n`;
const guide = '# Guide\n';

let root: string;
let brainDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-studio-provenance-'));
  brainDir = join(root, 'project');
  mkdirSync(brainDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const host = () =>
  studioSkillProvenanceHost(
    createSkillProvenance({
      projectDir: brainDir,
      contentDir: brainDir,
      skillsHome: join(root, 'home'),
      pluginSkillsByName: () => new Map(),
      log: getLogger('studio-provenance-test'),
    }),
  );

const nodeHash = (skillMdText = skillMd) => {
  const dir = join(root, 'upstream', 'pdf');
  mkdirSync(join(dir, 'references'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillMdText);
  writeFileSync(join(dir, 'references', 'guide.md'), guide);
  return parseSkillDir(dir)?.contentHash;
};

const writeLock = (localHash: string) => {
  mkdirSync(dirname(skillsLockPath(brainDir)), { recursive: true });
  writeFileSync(
    skillsLockPath(brainDir),
    JSON.stringify({
      schema: 1,
      skills: {
        pdf: {
          source: 'acme/tools',
          contentHash: 'upstream',
          localHash,
          importedAt: '2026-10-01T00:00:00.000Z',
        },
      },
    }),
  );
};

const lockedSkills = () => readSkillsLockFile(skillsLockPath(brainDir)).skills;

const folder = '.agents/skills/pdf';

const pdf: ServedSkill = {
  name: 'pdf',
  path: folder,
  copies: [folder],
  servable: true,
  description: 'PDF.',
  frontmatter: { name: 'pdf', description: 'PDF.' },
  files: [],
};

const servedCatalog = (
  openServedSkill: SkillCatalog['openServedSkill'] = async () => ({ kind: 'missing' }),
): SkillCatalog => ({
  listServedSkills: async () => [],
  listServedSkillsWithRevision: async () => ({ skills: [], revision: undefined }),
  listServedSkillsWithContent: () => Promise.reject(new Error('unexpected content list')),
  revision: async () => undefined,
  readServedSkill: async () => undefined,
  readServedSkillFile: async () => undefined,
  openServedSkill,
});

const serving = (texts: Readonly<Record<string, string>>) =>
  catalogOfFiles(
    Object.entries(texts).map(
      ([rel, text]) => [`${folder}/${rel}`, new TextEncoder().encode(text)] as const,
    ),
  );

function importStore(
  catalog: SkillCatalog = servedCatalog(),
  recordBaseline?: (fs: InMemoryFs) => NonNullable<StudioSkillStore['recordBaseline']>,
): {
  store: StudioSkillStore;
  fs: InMemoryFs;
} {
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  const store: StudioSkillStore = {
    catalog,
    paths: () => [],
    documentPaths: () => [],
    readStoredHead: () => Promise.reject(new Error('unexpected head')),
    documents: {
      renameFolder: () => Promise.reject(new Error('unexpected folder rename')),
      renameFile: () => Promise.reject(new Error('unexpected file rename')),
      deleteFolder: () => Promise.reject(new Error('unexpected folder delete')),
      deleteFile: () => Promise.reject(new Error('unexpected file delete')),
      patchFrontmatter: () => Promise.reject(new Error('unexpected frontmatter patch')),
      replaceMarkdown: () => Promise.reject(new Error('unexpected markdown write')),
    },
    exclusive: (write) => write(),
    run: async (command) => ({
      ...successfulExec,
      run: { ...successfulExec.run, ...(await bash.exec(command)) },
    }),
    ...(recordBaseline === undefined ? {} : { recordBaseline: recordBaseline(fs) }),
  };
  return {
    store: {
      ...store,
      provenance: host().forStore({
        ...store,
        importedBy: 'test-writer',
        authority: async () => undefined,
      }),
    },
    fs,
  };
}

const inlineImport = {
  scope: 'project' as const,
  source: 'acme/tools',
  skill: 'pdf',
  files: [
    { path: 'SKILL.md', text: skillMd },
    { path: 'references/guide.md', text: guide },
  ],
};

test('an import records the upstream hash the Node server computes, byte order mark included', async () => {
  const { store } = importStore();

  const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), inlineImport);

  expect(imported.warnings).toEqual([]);
  expect(imported.provenance.contentHash).toBe(nodeHash());
  expect(readSkillsLockFile(skillsLockPath(brainDir)).skills.pdf).toMatchObject({
    source: 'acme/tools',
    contentHash: nodeHash(),
    files: ['references/guide.md'],
  });
});

test('an import over a lock that cannot be read still writes the skill, says so and leaves the lock as it was', async () => {
  mkdirSync(dirname(skillsLockPath(brainDir)), { recursive: true });
  writeFileSync(skillsLockPath(brainDir), '{ not json');
  const { store, fs } = importStore();

  const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), inlineImport);

  expect(imported.created).toBe(true);
  expect(await fs.readFile(`/${imported.path}`)).toContain('# PDF');
  expect(imported.warnings).toEqual([
    expect.stringMatching(
      /could not be recorded \(.*\), so it cannot be updated from its source\. To record its source, delete "pdf" and import it again\.$/,
    ),
  ]);
  expect(readFileSync(skillsLockPath(brainDir), 'utf-8')).toBe('{ not json');
});

test('a replace import over a lock that cannot be read names an in-place retry that records its source', async () => {
  mkdirSync(dirname(skillsLockPath(brainDir)), { recursive: true });
  writeFileSync(skillsLockPath(brainDir), '{ not json');
  const { store, fs } = importStore({
    ...serving({ 'SKILL.md': skillMd }),
    listServedSkills: async (filter) =>
      filter?.name === undefined || filter.name === 'pdf' ? [pdf] : [],
  });
  const replace = { ...inlineImport, files: [{ path: 'SKILL.md', text: skillMd }], replace: true };

  const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), replace);

  expect(imported.created).toBe(false);
  expect(imported.path).toBe(`${folder}/SKILL.md`);
  expect(imported.warnings).toEqual([
    expect.stringMatching(
      /could not be recorded \(.*\), so it cannot be updated from its source\. To record its source, import it again with replace\.$/,
    ),
  ]);
  expect(await fs.readFile(`/${folder}/SKILL.md`)).toContain('# PDF');

  rmSync(skillsLockPath(brainDir));
  const retried = await importStudioSkill(store, publicSkillFetchTransports(fetch), replace);

  expect(retried.warnings).toEqual([]);
  expect(lockedSkills().pdf).toMatchObject({
    source: 'acme/tools',
    contentHash: retried.provenance.contentHash,
  });
});

test('the list hashes a served skill as the Node server hashes the same folder', async () => {
  mkdirSync(dirname(skillsLockPath(brainDir)), { recursive: true });
  writeFileSync(
    skillsLockPath(brainDir),
    JSON.stringify({
      schema: 1,
      skills: {
        pdf: {
          source: 'acme/tools',
          contentHash: 'upstream',
          localHash: nodeHash(),
          importedAt: '2026-10-01T00:00:00.000Z',
        },
      },
    }),
  );
  const listed = (texts: Readonly<Record<string, string>>) =>
    host().forList(serving(texts)).fields(pdf);

  expect(await listed({ 'SKILL.md': skillMd, 'references/guide.md': guide })).toEqual({
    origin: {
      source: 'acme/tools',
      publisher: null,
      skill: null,
      importedAt: '2026-10-01T00:00:00.000Z',
      autoUpdate: null,
    },
  });
  expect(
    await listed({ 'SKILL.md': skillMd.slice(1), 'references/guide.md': guide }),
  ).toMatchObject({ modified: true });
  expect(await listed({ 'SKILL.md': skillMd, 'references/guide.md': '# Edited\n' })).toMatchObject({
    modified: true,
  });
});

test('a listed skill whose bytes cannot be read keeps its origin and lists without Modified', async () => {
  writeLock('local');
  const catalog = servedCatalog(() => Promise.reject(new Error('store unavailable')));

  expect(await host().forList(catalog).fields(pdf)).toEqual({
    origin: {
      source: 'acme/tools',
      publisher: null,
      skill: null,
      importedAt: '2026-10-01T00:00:00.000Z',
      autoUpdate: null,
    },
  });
});

test('a rename records the hash of the stored text while the catalog still serves the old text', async () => {
  const imported = nodeHash();
  assert(imported);
  writeLock(imported);
  const renamedSkillMd = skillMd.replace('name: pdf', 'name: pdf-forms');
  const stored = new Map([
    [`${folder}/SKILL.md`, skillMd],
    [`${folder}/references/guide.md`, guide],
  ]);
  const store: StudioSkillProvenanceWriter = {
    catalog: serving({ 'SKILL.md': '# Stale text', 'references/guide.md': guide }),
    readStoredHead: async (name) => {
      const content = stored.get(name);
      return content === undefined ? { ok: false, reason: 'not-found' } : { ok: true, content };
    },
    importedBy: 'test-writer',
    authority: async () => undefined,
  };

  const hashes = await skillRenameHashes(store, folder, 'pdf-forms');
  await host().forStore(store).renamed('pdf', 'pdf-forms', hashes);

  expect(lockedSkills()['pdf-forms']?.localHash).toBe(nodeHash(renamedSkillMd));
  expect(nodeHash(renamedSkillMd)).not.toBe(nodeHash());
});

test('a rename whose stored copy cannot be hashed keeps the import hash so later reads show Modified', async () => {
  const imported = nodeHash();
  assert(imported);
  writeLock(imported);
  const store: StudioSkillProvenanceWriter = {
    catalog: serving({ 'SKILL.md': skillMd, 'references/guide.md': guide }),
    readStoredHead: () => Promise.reject(new Error('store unavailable')),
    importedBy: 'test-writer',
    authority: async () => undefined,
  };

  const hashes = await skillRenameHashes(store, folder, 'pdf-forms');
  await host().forStore(store).renamed('pdf', 'pdf-forms', hashes);

  expect(lockedSkills()['pdf-forms']).toMatchObject({ source: 'acme/tools' });
  expect(lockedSkills()['pdf-forms']?.localHash).toBe(imported);
  expect(
    await host()
      .forList(
        serving({
          'SKILL.md': skillMd.replace('name: pdf', 'name: pdf-forms'),
          'references/guide.md': guide,
        }),
      )
      .fields({ ...pdf, name: 'pdf-forms' }),
  ).toEqual({
    modified: true,
    origin: {
      source: 'acme/tools',
      publisher: null,
      skill: null,
      importedAt: '2026-10-01T00:00:00.000Z',
      autoUpdate: null,
    },
  });
});

describe('an imported skill past the serving limits', () => {
  const past = {
    '17 MiB': [[`${folder}/assets/video.mp4`, new Uint8Array(17 * 1024 * 1024)]],
    '513 files': Array.from({ length: 512 }, (_, index) => [
      `${folder}/references/${index}.md`,
      new TextEncoder().encode(guide),
    ]),
  } as const satisfies Record<string, readonly (readonly [string, Uint8Array])[]>;
  const manifest = [`${folder}/SKILL.md`, new TextEncoder().encode(skillMd)] as const;
  const writer = (catalog: SkillCatalog) =>
    host().forStore({
      catalog,
      readStoredHead: () => Promise.reject(new Error('its pages are not read')),
      importedBy: 'test-writer',
      authority: async () => undefined,
    });

  test.each(['17 MiB', '513 files'] as const)(
    'of %s lists as Modified, because an import that large is refused',
    async (size) => {
      writeLock('as-imported');
      const catalog = catalogOfFiles([manifest, ...past[size]]);
      const [listed] = await catalog.listServedSkills();
      if (listed === undefined) throw new Error('the skill is not listed');

      expect(await host().forList(catalog).fields(listed)).toMatchObject({
        origin: { source: 'acme/tools' },
        modified: true,
      });
    },
  );

  test('keeps the hash its import recorded when it is renamed', async () => {
    writeLock('as-imported');

    const catalog = catalogOfFiles([manifest, ...past['17 MiB']]);
    const hashes = await skillRenameHashes(
      { catalog, readStoredHead: () => Promise.reject(new Error('its pages are not read')) },
      folder,
      'pdf-forms',
    );
    await writer(catalog).renamed('pdf', 'pdf-forms', hashes);

    expect(lockedSkills()).toEqual({
      'pdf-forms': {
        source: 'acme/tools',
        contentHash: 'upstream',
        localHash: 'as-imported',
        files: [],
        importedAt: '2026-10-01T00:00:00.000Z',
      },
    });
  });

  test('keeps the hash its import recorded when an update leaves it past the limits', async () => {
    writeLock('as-imported');
    const { pdf: entry } = lockedSkills();
    if (entry === undefined) throw new Error('the import is not recorded');

    await writer(catalogOfFiles([manifest, ...past['17 MiB']])).reimported(
      'pdf',
      entry,
      { contentHash: 'upstream-2', files: [] },
      folder,
    );

    expect(lockedSkills().pdf).toMatchObject({
      contentHash: 'upstream-2',
      localHash: 'as-imported',
    });
  });
});

test('an import whose stored copy cannot be hashed is recorded without a local hash', async () => {
  const { store } = importStore(
    servedCatalog(() => Promise.reject(new Error('store unavailable'))),
  );

  const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), inlineImport);

  expect(imported.warnings).toEqual([]);
  expect(lockedSkills().pdf).toMatchObject({ source: 'acme/tools', contentHash: nodeHash() });
  expect(lockedSkills().pdf).not.toHaveProperty('localHash');
});

test('an inline import records its installed version once the bundle is written, and keeps that version in its lock record', async () => {
  const requests: unknown[] = [];
  const { store } = importStore(servedCatalog(), (fs) => async (request) => {
    requests.push({ ...request, skillMd: await fs.readFile(`/${request.folder}/SKILL.md`) });
    return { ok: true, baselineRef: 'a.7', recorded: true };
  });

  const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), inlineImport);

  expect(requests).toEqual([
    {
      name: 'pdf',
      folder: imported.path.replace(/\/SKILL\.md$/, ''),
      trigger: 'import',
      skillMd: expect.stringContaining('# PDF'),
    },
  ]);
  expect(imported.warnings).toEqual([]);
  expect(imported.warningCodes).toEqual([]);
  expect(lockedSkills().pdf).toMatchObject({ source: 'acme/tools', baselineRef: 'a.7' });
});

test('an inline import whose installed version is not recorded still imports, with a coded warning and no version in its lock record', async () => {
  const { store, fs } = importStore(servedCatalog(), () => async () => ({
    ok: false,
    reason: 'too-large',
  }));

  const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), inlineImport);

  expect(imported.created).toBe(true);
  expect(await fs.readFile(`/${imported.path}`)).toContain('# PDF');
  expect(imported.warnings).toEqual([
    'pdf was imported, but its installed version was not recorded because it is larger than version history keeps, so it cannot be reverted to its installed version. Importing it again will not record it.',
  ]);
  expect(imported.warningCodes).toEqual(['skill_baseline_not_recorded']);
  expect(lockedSkills().pdf).toMatchObject({ source: 'acme/tools', contentHash: nodeHash() });
  expect(lockedSkills().pdf).not.toHaveProperty('baselineRef');
});

test('the warning code for an unrecorded version pairs with its own warning when the lock record also fails, and both name the same step, which is not replace', async () => {
  mkdirSync(dirname(skillsLockPath(brainDir)), { recursive: true });
  writeFileSync(skillsLockPath(brainDir), '{ not json');
  const { store } = importStore(servedCatalog(), () => async () => ({
    ok: false,
    reason: 'unsettled',
  }));

  const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), inlineImport);

  expect(imported.warningCodes).toEqual([
    'skill_baseline_not_recorded',
    'skill_source_not_recorded',
  ]);
  expect(imported.warnings).toEqual([
    expect.stringMatching(
      /^pdf was imported, but its installed version was not recorded because the brain had not finished storing its files/,
    ),
    expect.stringMatching(/where it came from could not be recorded \(/),
  ]);
  expect(imported.warnings).toEqual([
    expect.stringMatching(/ To record it, delete "pdf" and import it again\.$/),
    expect.stringMatching(/To record its source, delete "pdf" and import it again\.$/),
  ]);
  expect(outsideTempDir(imported.warnings.join('\n'))).not.toContain('replace');
});

test.each([
  [
    'too-large',
    'it is larger than version history keeps',
    'Importing it again will not record it.',
  ],
  [
    'skill-not-found',
    'the skill could not be found again to record it',
    'Importing it again will not record it.',
  ],
  [
    'unsettled',
    'the brain had not finished storing its files',
    'To record it, delete "pdf" and import it again.',
  ],
  [
    'inconsistent',
    'its stored files changed while they were being recorded',
    'To record it, delete "pdf" and import it again.',
  ],
  [
    'storage-failed',
    'version history could not be written',
    'To record it, delete "pdf" and import it again.',
  ],
] as const)(
  'an installed version refused as %s says why and whether importing again records it',
  async (reason, cause, next) => {
    const { store } = importStore(servedCatalog(), () => async () => ({ ok: false, reason }));

    const imported = await importStudioSkill(
      store,
      publicSkillFetchTransports(fetch),
      inlineImport,
    );

    expect(imported.warnings).toEqual([
      `pdf was imported, but its installed version was not recorded because ${cause}, so it cannot be reverted to its installed version. ${next}`,
    ]);
    expect(imported.warningCodes).toEqual(['skill_baseline_not_recorded']);
  },
);
