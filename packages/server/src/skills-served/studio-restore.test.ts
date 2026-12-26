import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import { Bash, InMemoryFs } from 'just-bash/browser';
import { assert, describe, expect, test } from 'vitest';
import { memoryStore, successfulExec } from '../bash/crdt-fs.test-helper.ts';
import {
  BrainOperationError,
  CommittedChangeError,
  operationProblem,
} from '../brain-operation-error.ts';
import { createSkillCatalog, type ServedSkill, type SkillCatalog } from './catalog.ts';
import { revertStudioSkill, type StudioSkillStore } from './studio-writes.ts';

const FOLDER = '.agents/skills/trip-log';
const TWO = '---\nname: trip-log\ndescription: Use when logging.\n---\n# Version TWO\n';

const encode = (text: string) => new TextEncoder().encode(text);

async function storeOver(
  files: Readonly<Record<string, string>>,
  options: Pick<StudioSkillStore, 'writeSkillAsset' | 'settleProjection'> = {},
): Promise<{ store: StudioSkillStore; fs: InMemoryFs; summaries: string[] }> {
  const fs = new InMemoryFs();
  for (const [path, content] of Object.entries(files)) {
    await fs.mkdir(`/${path.slice(0, path.lastIndexOf('/'))}`, { recursive: true });
    await fs.writeFile(`/${path}`, content);
  }
  const bash = new Bash({ fs, cwd: '/' });
  const skill: ServedSkill = {
    name: 'trip-log',
    path: FOLDER,
    copies: [FOLDER],
    servable: true,
    description: 'Use when logging.',
    frontmatter: { name: 'trip-log', description: 'Use when logging.' },
    files: Object.keys(files).map((path) => ({
      path,
      size: 1,
      digest: path,
      ...(path.endsWith('.md') ? {} : { kind: 'asset' as const }),
    })),
  };
  const catalog: SkillCatalog = {
    ...createSkillCatalog(memoryStore({})),
    listServedSkills: async () => [skill],
    listServedSkillsWithRevision: async () => ({ skills: [skill], revision: undefined }),
    revision: async () => undefined,
    readServedSkill: async () => undefined,
    readServedSkillFile: async () => undefined,
  };
  const paths = () => {
    const all = new Set<string>();
    for (const path of fs.getAllPaths()) {
      const relative = path.replace(/^\//, '');
      if (relative.startsWith(`${FOLDER}/`) || relative === FOLDER) all.add(relative);
    }
    return [...all];
  };
  const summaries: string[] = [];
  const store: StudioSkillStore = {
    catalog,
    paths,
    documentPaths: () => paths().filter(isDocumentName).map(storedDocumentPath),
    readStoredHead: async () => ({ ok: false, reason: 'not-found' }),
    run: async (command, summary) => {
      summaries.push(summary);
      return { ...successfulExec, run: { ...successfulExec.run, ...(await bash.exec(command)) } };
    },
    documents: {
      renameFolder: async () => undefined,
      renameFile: async () => undefined,
      deleteFolder: async () => ({ ok: false }),
      deleteFile: async () => false,
      patchFrontmatter: async () => undefined,
      replaceMarkdown: async () => undefined,
    },
    exclusive: (write) => write(),
    ...options,
  };
  return { store, fs, summaries };
}

describe('reverting a brain skill to its install version', () => {
  const installed = (name: string) =>
    `---\nname: ${name}\ndescription: Use when logging.\n---\n# Installed\n`;
  const revert = (store: StudioSkillStore, skillMd: string) =>
    revertStudioSkill(store, {
      name: 'trip-log',
      skillMd,
      files: [{ path: 'scripts/run.sh', bytes: encode('echo installed\n') }],
      summary: 'skill-revert: trip-log @ a.1',
    });

  test("writes the skill's current name into an install version recorded under another, keeping its byte order mark", async () => {
    const { store, fs } = await storeOver({ [`${FOLDER}/SKILL.md`]: TWO });

    for (const mark of ['', '\uFEFF']) {
      const reverted = await revert(store, `${mark}${installed('old-log')}`);
      expect(reverted).toEqual({ restoredFiles: ['SKILL.md', 'scripts/run.sh'], warnings: [] });
      const written = await fs.readFileBuffer(`/${FOLDER}/SKILL.md`);
      expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(written)).toBe(
        `${mark}${installed('trip-log')}`,
      );
    }
  });

  test.each([
    [
      'no frontmatter to name',
      '# Installed without frontmatter\n',
      "The install version of trip-log's SKILL.md has no frontmatter this server can update, so it was written as recorded and its name may not match the skill.",
    ],
    [
      'frontmatter that only rewriting its line endings brings under 64 KiB',
      `---\r\nname: trip-log\r\ndescription: Use when logging.\r\nnotes:\r\n${'  - xxxxxxxx\r\n'.repeat(4700)}---\r\n# Installed\r\n`,
      "The frontmatter of trip-log's SKILL.md is too large to edit, so the file was written unchanged and agents cannot load the skill. Fix the frontmatter at the source and update the skill, or replace this copy's SKILL.md.",
    ],
  ])(
    'warns, and writes the install version as recorded, when its SKILL.md has %s',
    async (_, skillMd, detail) => {
      const { store, fs } = await storeOver({ [`${FOLDER}/SKILL.md`]: TWO });

      const reverted = await revert(store, skillMd);

      expect(reverted.warnings).toEqual([{ code: 'skill_frontmatter_not_updated', detail }]);
      expect(await fs.readFile(`/${FOLDER}/SKILL.md`)).toBe(skillMd);
    },
  );

  test('keeps the description of an install version whose frontmatter repeats a key', async () => {
    const { store, fs } = await storeOver({ [`${FOLDER}/SKILL.md`]: TWO });
    const repeated = (name: string) =>
      installed(name).replace('\n---\n', '\nlicense: MIT\nlicense: MIT\n---\n');

    await revert(store, repeated('old-log'));

    expect(await fs.readFile(`/${FOLDER}/SKILL.md`)).toBe(repeated('trip-log'));
  });

  test('revert removes local additions even when a folder replaces an installed file', async () => {
    const { store, fs } = await storeOver({
      [`${FOLDER}/SKILL.md`]: TWO,
      [`${FOLDER}/scripts/run.sh/mine.md`]: 'Mine',
      [`${FOLDER}/keep.md`]: 'Local',
    });

    await revert(store, installed('trip-log'));

    expect(await fs.readFile(`/${FOLDER}/scripts/run.sh`)).toBe('echo installed\n');
    expect(await fs.exists(`/${FOLDER}/keep.md`)).toBe(false);
  });

  test('a binary file the brain cannot store refuses the revert in revert terms before anything changes', async () => {
    const { store, fs, summaries } = await storeOver({ [`${FOLDER}/SKILL.md`]: TWO });

    const refusal = await revertStudioSkill(store, {
      name: 'trip-log',
      skillMd: installed('trip-log'),
      files: [{ path: 'assets/logo.png', bytes: new Uint8Array([0, 255, 1]) }],
      summary: 'skill-revert: trip-log @ a.1',
    }).catch((error) => error);

    assert(refusal instanceof BrainOperationError);
    expect(refusal.problem).toMatchObject({
      status: 501,
      type: 'urn:openknowledge:error:not-implemented',
      title:
        "trip-log was not reverted, because its install version holds binary files this brain cannot store: assets/logo.png. Nothing was changed. Restore one of its earlier versions instead, or edit the skill's files directly.",
    });
    expect(await fs.readFile(`/${FOLDER}/SKILL.md`)).toBe(TWO);
    expect(summaries).toEqual([]);
  });

  const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg"/>\n';
  const SETUP = '#!/bin/sh\necho ready\n';
  const edited = {
    [`${FOLDER}/SKILL.md`]: TWO,
    [`${FOLDER}/pic.svg`]: '<svg>edited</svg>\n',
    [`${FOLDER}/scripts/setup`]: 'echo edited\n',
  };
  type SkillFiles = Parameters<typeof revertStudioSkill>[1]['files'];
  const revertStoredText = (store: StudioSkillStore, more: SkillFiles = []) =>
    revertStudioSkill(store, {
      name: 'trip-log',
      skillMd: installed('trip-log'),
      files: [
        { path: 'pic.svg', bytes: encode(PICTURE) },
        { path: 'scripts/setup', bytes: encode(SETUP) },
        ...more,
      ],
      summary: 'skill-revert: trip-log @ a.1',
    });

  test('in Cloud, an edited picture and an edited script with no file ending come back in the one commit of the revert, and only a binary file is uploaded', async () => {
    const uploads: string[] = [];
    const { store, fs, summaries } = await storeOver(edited, {
      writeSkillAsset: async (path) => {
        uploads.push(path);
      },
    });

    await revertStoredText(store, [{ path: 'logo.png', bytes: new Uint8Array([0, 255, 1]) }]);

    expect(uploads).toEqual([`${FOLDER}/logo.png`]);
    expect(summaries).toEqual(['skill-revert: trip-log @ a.1']);
    expect(await fs.readFile(`/${FOLDER}/pic.svg`)).toBe(PICTURE);
    expect(await fs.readFile(`/${FOLDER}/scripts/setup`)).toBe(SETUP);
  });

  test('on the computer, a revert that cannot store a file after its commit says that the skill changed, which files to check and where the removed copies are', async () => {
    const { store } = await storeOver(edited, {
      settleProjection: async () => true,
      writeSkillAsset: async (path) => {
        if (path.endsWith('/pic.svg')) throw operationProblem(503, 'brain-busy', 'Not in sync.');
      },
    });

    const failure = await revertStoredText(store).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CommittedChangeError);
    expect(failure).toMatchObject({
      extensions: { committed: true },
      cause: {
        problem: {
          title:
            'trip-log was changed, but its revert did not finish. These files may be missing or still hold their edits: pic.svg, scripts/setup. The copies that the revert removed are in the trash. Revert it again to finish.',
        },
      },
    });
  });
});
