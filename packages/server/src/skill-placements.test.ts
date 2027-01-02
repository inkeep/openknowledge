import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { getLocalDir } from './config/paths.ts';
import * as disk from './fs-traced.ts';
import { type InPlaceSkill, scanGlobalInPlaceSkills } from './in-place-skills.ts';
import { createMachineSkillCatalog } from './machine-skill-catalog.ts';
import { skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import {
  clearSkillPlacements,
  forgetAllSkillCopyPlacements,
  isRefusedOpenKnowledgePlacementRoot,
  readSkillPlacements,
  recordedSkillCopies,
  recordSkillPlacement,
  resyncRecordedSkillCopies,
} from './skill-placements.ts';
import {
  readKnownSkillPlacementRoots,
  readSkillPlacementsStore,
  readSkillSourceHostPreferences,
} from './skill-placements-store.ts';

let root: string;
let brainDir: string;
let outsideDir: string;

function writeSkill(dir: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: guarded\ndescription: d\n---\n\n${body}\n`);
  return parseSkillDir(dir)?.contentHash as string;
}

function canonicalSkill(hash: string): InPlaceSkill {
  return {
    name: 'guarded',
    description: 'd',
    dir: '.claude/skills/guarded',
    hosts: ['claude'],
    linkedHosts: [],
    conflictHosts: [],
    copyDirs: [],
    contentHash: hash,
    size: { alwaysOn: 2, onTrigger: 1, onDemand: 0 },
  };
}

function writeLedger(path: string, hash: string): void {
  mkdirSync(getLocalDir(brainDir), { recursive: true });
  writeFileSync(
    join(getLocalDir(brainDir), 'skill-placements.json'),
    JSON.stringify({
      schema: 1,
      skills: { guarded: [{ path, mode: 'copy', hash }] },
    }),
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-placement-safety-'));
  brainDir = join(root, 'project');
  outsideDir = join(root, 'outside');
  mkdirSync(brainDir);
  mkdirSync(outsideDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('placement ledger path safety', () => {
  test('one parser feeds safe placements, roots, and source preferences', () => {
    mkdirSync(getLocalDir(brainDir), { recursive: true });
    writeFileSync(
      join(getLocalDir(brainDir), 'skill-placements.json'),
      JSON.stringify({
        schema: 1,
        skills: {
          guarded: [
            { path: '.tim/skills/guarded', mode: 'copy', hash: 'abc' },
            { path: '../outside/guarded', mode: 'copy', hash: 'def' },
          ],
        },
        roots: ['.custom/skills', '../outside'],
        sources: { guarded: 'claude' },
      }),
    );

    expect(readSkillPlacementsStore(brainDir).skills.guarded).toEqual([
      { path: '.tim/skills/guarded', mode: 'copy', hash: 'abc' },
    ]);
    expect(readKnownSkillPlacementRoots(brainDir)).toEqual(['.custom/skills', '.tim/skills']);
    expect(readSkillSourceHostPreferences(brainDir)).toEqual({ guarded: 'claude' });
  });

  test('a traversal entry cannot refresh or remove a bundle outside the brain', async () => {
    const canonicalHash = writeSkill(join(brainDir, '.claude/skills/guarded'), '# New');
    const outsideSkill = join(outsideDir, 'guarded');
    const outsideHash = writeSkill(outsideSkill, '# Outside');
    writeLedger(relative(brainDir, outsideSkill), outsideHash);

    expect(readSkillPlacements(brainDir)).toEqual({});
    expect(
      await resyncRecordedSkillCopies(brainDir, brainDir, [canonicalSkill(canonicalHash)]),
    ).toEqual({ refreshed: 0, refused: 0 });
    expect(readFileSync(join(outsideSkill, 'SKILL.md'), 'utf-8')).toContain('# Outside');
  });

  test('a placement beneath an escaping parent symlink is ignored', async () => {
    const canonicalHash = writeSkill(join(brainDir, '.claude/skills/guarded'), '# New');
    const outsideSkill = join(outsideDir, 'guarded');
    const outsideHash = writeSkill(outsideSkill, '# Outside');
    symlinkSync(outsideDir, join(brainDir, 'linked'), 'dir');
    writeLedger('linked/guarded', outsideHash);

    expect(readSkillPlacements(brainDir)).toEqual({});
    expect(
      await resyncRecordedSkillCopies(brainDir, brainDir, [canonicalSkill(canonicalHash)]),
    ).toEqual({ refreshed: 0, refused: 0 });
    expect(readFileSync(join(outsideSkill, 'SKILL.md'), 'utf-8')).toContain('# Outside');
  });
});

describe.skipIf(process.platform === 'win32')('recorded copy resync with linked entries', () => {
  async function recordedCopyWithLinkedFolder(target: string, linkName = 'shared') {
    const canonicalDir = join(brainDir, '.agents/skills/guarded');
    const copyDir = join(brainDir, '.codex/skills/guarded');
    const before = writeSkill(canonicalDir, '# One');
    writeSkill(copyDir, '# One');
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.codex/skills/guarded',
      mode: 'copy',
      hash: before,
    });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'notes.txt'), 'linked bytes');
    symlinkSync(target, join(canonicalDir, linkName), 'dir');
    const after = writeSkill(canonicalDir, '# Two');
    return { copyDir, before, skill: { ...canonicalSkill(after), dir: '.agents/skills/guarded' } };
  }

  test.each([
    ['outside the brain', 'shared', () => join(outsideDir, 'shared')],
    ['into its local state', 'shared', () => join(getLocalDir(brainDir), 'shared')],
    [
      'to the config folder it is named for',
      '.openknowledge',
      () => {
        mkdirSync(join(brainDir, '.openknowledge/local'), { recursive: true });
        writeFileSync(join(brainDir, '.openknowledge/local/secret.txt'), 'machine-local bytes');
        return join(brainDir, '.openknowledge');
      },
    ],
    [
      'to a folder that holds a nested repository',
      'shared',
      () => {
        mkdirSync(join(brainDir, 'docs/repo/.git'), { recursive: true });
        writeFileSync(join(brainDir, 'docs/repo/.git/config'), 'repository bytes');
        return join(brainDir, 'docs/repo');
      },
    ],
  ])(
    'a linked folder that resolves %s is not copied and the copy stays as recorded',
    async (_where, linkName, target) => {
      const { copyDir, before, skill } = await recordedCopyWithLinkedFolder(target(), linkName);

      const result = await resyncRecordedSkillCopies(brainDir, brainDir, [skill]);

      expect(existsSync(join(copyDir, linkName))).toBe(false);
      expect(result).toEqual({ refreshed: 0, refused: 1 });
      expect(readFileSync(join(copyDir, 'SKILL.md'), 'utf-8')).toContain('# One');
      expect(readSkillPlacements(brainDir).guarded?.[0]?.hash).toBe(before);
    },
  );

  test('a linked folder that resolves elsewhere in the brain is still copied', async () => {
    const { copyDir, skill } = await recordedCopyWithLinkedFolder(join(brainDir, 'docs', 'shared'));

    expect(await resyncRecordedSkillCopies(brainDir, brainDir, [skill])).toEqual({
      refreshed: 1,
      refused: 0,
    });
    expect(readFileSync(join(copyDir, 'shared', 'notes.txt'), 'utf-8')).toBe('linked bytes');
    expect(readFileSync(join(copyDir, 'SKILL.md'), 'utf-8')).toContain('# Two');
  });

  test.each([
    ['leads into it', () => join(brainDir, '.codex/skills/guarded/guide.txt')],
    ['has lost its target', () => join(outsideDir, 'guide.txt')],
  ])(
    'a copy that holds the file for which the skill has only a link that %s stays as recorded',
    async (_what, target) => {
      const canonicalDir = join(brainDir, '.agents/skills/guarded');
      const copyDir = join(brainDir, '.codex/skills/guarded');
      const guide = join(canonicalDir, 'guide.txt');
      for (const dir of [canonicalDir, copyDir]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'guide.txt'), 'Guide.');
      }
      const before = writeSkill(canonicalDir, '# One');
      writeSkill(copyDir, '# One');
      await recordSkillPlacement(brainDir, 'guarded', {
        path: '.codex/skills/guarded',
        mode: 'copy',
        hash: before,
      });
      const resync = (hash: string) =>
        resyncRecordedSkillCopies(brainDir, brainDir, [
          { ...canonicalSkill(hash), dir: '.agents/skills/guarded' },
        ]);
      rmSync(guide);
      symlinkSync(target(), guide, 'file');

      expect(await resync(writeSkill(canonicalDir, '# Two'))).toEqual({ refreshed: 0, refused: 1 });
      expect(readFileSync(join(copyDir, 'guide.txt'), 'utf-8')).toBe('Guide.');

      rmSync(guide);
      writeFileSync(guide, 'Guide, back.');
      expect(await resync(writeSkill(canonicalDir, '# Two'))).toEqual({ refreshed: 1, refused: 0 });
      expect(readFileSync(join(copyDir, 'guide.txt'), 'utf-8')).toBe('Guide, back.');
    },
  );

  test('a copy that holds the file a link inside a linked folder leads to stays as recorded', async () => {
    const { copyDir, skill } = await recordedCopyWithLinkedFolder(join(outsideDir, 'shared'));
    writeFileSync(join(copyDir, 'guide.txt'), 'Guide.');
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.codex/skills/guarded',
      mode: 'copy',
      hash: skillHash(copyDir),
    });
    symlinkSync(join(copyDir, 'guide.txt'), join(outsideDir, 'shared/guide.txt'), 'file');

    expect(await resyncRecordedSkillCopies(brainDir, brainDir, [skill], 'global')).toEqual({
      refreshed: 0,
      refused: 1,
    });
    expect(readFileSync(join(outsideDir, 'shared/guide.txt'), 'utf-8')).toBe('Guide.');
  });

  const lostGuide = () => join(outsideDir, 'guide.txt');

  test.each([
    [
      'the skill reaches its broken link by two paths',
      (canonicalDir: string) => {
        rmSync(join(canonicalDir, 'shared/guide.txt'));
        symlinkSync(lostGuide(), join(canonicalDir, 'shared/guide.txt'), 'file');
        symlinkSync('shared', join(canonicalDir, 'docs'), 'dir');
      },
    ],
    [
      'the copy reaches it through its own folder link',
      (canonicalDir: string, copyDir: string) => {
        symlinkSync('shared', join(copyDir, 'docs'), 'dir');
        rmSync(join(canonicalDir, 'shared'), { recursive: true });
        mkdirSync(join(canonicalDir, 'docs'));
        symlinkSync(lostGuide(), join(canonicalDir, 'docs/guide.txt'), 'file');
      },
    ],
    [
      'another folder of the skill becomes a link to the one with the broken link',
      (canonicalDir: string, copyDir: string) => {
        mkdirSync(join(copyDir, 'docs'));
        symlinkSync('shared', join(canonicalDir, 'docs'), 'dir');
        rmSync(join(canonicalDir, 'shared/guide.txt'));
        symlinkSync(lostGuide(), join(canonicalDir, 'shared/guide.txt'), 'file');
      },
    ],
  ])('a copy that holds the only real file stays as recorded when %s', async (_how, arrange) => {
    const canonicalDir = join(brainDir, '.agents/skills/guarded');
    const copyDir = join(brainDir, '.codex/skills/guarded');
    for (const dir of [canonicalDir, copyDir]) {
      mkdirSync(join(dir, 'shared'), { recursive: true });
      writeFileSync(join(dir, 'shared/guide.txt'), 'Guide.');
      writeSkill(dir, '# One');
    }
    arrange(canonicalDir, copyDir);
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.codex/skills/guarded',
      mode: 'copy',
      hash: skillHash(copyDir),
    });
    const skill = {
      ...canonicalSkill(writeSkill(canonicalDir, '# Two')),
      dir: '.agents/skills/guarded',
    };

    expect(await resyncRecordedSkillCopies(brainDir, brainDir, [skill], 'global')).toEqual({
      refreshed: 0,
      refused: 1,
    });
    expect(readFileSync(join(copyDir, 'shared/guide.txt'), 'utf-8')).toBe('Guide.');
  });

  test.each([
    ['elsewhere in the brain', () => '../../../docs/manifest.md', '../../../docs/manifest.md'],
    ['in the skill itself', () => 'references/manifest.md', 'references/manifest.md'],
    ['through another link', () => 'references/chained.md', '../../../docs/manifest.md'],
    [
      'in its own folder by absolute path',
      (dir: string) => join(dir, 'references/manifest.md'),
      'references/manifest.md',
    ],
  ])(
    'a copy whose SKILL.md is a link to a file %s keeps refreshing',
    async (_where, linkFrom, linkInCopy) => {
      const canonicalDir = join(brainDir, '.agents/skills/guarded');
      const copyDir = join(brainDir, '.codex/skills/guarded');
      const manifest = '---\nname: guarded\ndescription: d\n---\n';
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs/manifest.md'), manifest);
      for (const dir of [canonicalDir, copyDir]) {
        mkdirSync(join(dir, 'references'), { recursive: true });
        writeFileSync(join(dir, 'references/manifest.md'), manifest);
        symlinkSync('../../../../docs/manifest.md', join(dir, 'references/chained.md'), 'file');
        symlinkSync(linkFrom(dir), join(dir, 'SKILL.md'), 'file');
        writeFileSync(join(dir, 'notes.md'), 'One.');
      }
      await recordSkillPlacement(brainDir, 'guarded', {
        path: '.codex/skills/guarded',
        mode: 'copy',
        hash: skillHash(copyDir),
      });

      for (const text of ['Two.', 'Three.']) {
        writeFileSync(join(canonicalDir, 'notes.md'), text);
        expect(
          await resyncRecordedSkillCopies(brainDir, brainDir, [
            { ...canonicalSkill(skillHash(canonicalDir)), dir: '.agents/skills/guarded' },
          ]),
        ).toEqual({ refreshed: 1, refused: 0 });
        expect(readFileSync(join(copyDir, 'notes.md'), 'utf-8')).toBe(text);
        expect(readlinkSync(join(copyDir, 'SKILL.md'))).toBe(linkInCopy);
      }
    },
  );

  test('the home-folder pass still copies a linked folder from outside it', async () => {
    const { copyDir, skill } = await recordedCopyWithLinkedFolder(join(outsideDir, 'shared'));

    expect(await resyncRecordedSkillCopies(brainDir, brainDir, [skill], 'global')).toEqual({
      refreshed: 1,
      refused: 0,
    });
    expect(readFileSync(join(copyDir, 'shared', 'notes.txt'), 'utf-8')).toBe('linked bytes');
  });
});

describe('recorded copy resync', () => {
  test('a forked copy is never spread to the other recorded copies', async () => {
    const hash = writeSkill(join(brainDir, '.agents/skills/guarded'), '# Shared');
    for (const path of ['.cursor/skills/guarded', '.codex/skills/guarded']) {
      writeSkill(join(brainDir, path), '# Shared');
      await recordSkillPlacement(brainDir, 'guarded', { path, mode: 'copy', hash });
    }
    writeSkill(join(brainDir, '.codex/skills/guarded'), '# Fork');

    expect(await resyncRecordedSkillCopies(brainDir, brainDir)).toEqual({
      refreshed: 0,
      refused: 0,
    });
    expect(readFileSync(join(brainDir, '.cursor/skills/guarded/SKILL.md'), 'utf-8')).toContain(
      '# Shared',
    );
  });

  test('a fork held identically in two folders is neither recorded nor overwritten', async () => {
    const canonical = writeSkill(join(brainDir, '.agents/skills/guarded'), '# Shared');
    const forkDirs = ['.codex/skills/guarded', '.opencode/skills/guarded'];
    const fork = forkDirs.map((path) => writeSkill(join(brainDir, path), '# Fork'))[0] as string;
    const skill = (dir: string, copyDirs: string[], hash: string): InPlaceSkill => ({
      ...canonicalSkill(hash),
      dir,
      copyDirs,
    });
    const scan = [
      skill('.agents/skills/guarded', [], canonical),
      skill('.codex/skills/guarded', ['.opencode/skills/guarded'], fork),
    ];

    expect(await resyncRecordedSkillCopies(brainDir, brainDir, scan)).toEqual({
      refreshed: 0,
      refused: 0,
    });
    expect(readSkillPlacements(brainDir).guarded).toBeUndefined();
    for (const path of forkDirs)
      expect(readFileSync(join(brainDir, path, 'SKILL.md'), 'utf-8')).toContain('# Fork');
  });

  test('a copy adopted below the brain is recorded relative to the brain and refreshed', async () => {
    const contentDir = join(brainDir, 'docs');
    const before = writeSkill(join(contentDir, '.agents/skills/guarded'), '# One');
    writeSkill(join(contentDir, '.codex/skills/guarded'), '# One');
    const scan = [
      {
        ...canonicalSkill(before),
        dir: '.agents/skills/guarded',
        copyDirs: ['.codex/skills/guarded'],
      },
    ];
    await resyncRecordedSkillCopies(brainDir, contentDir, scan);
    expect(readSkillPlacements(brainDir).guarded?.map((p) => p.path)).toEqual([
      'docs/.codex/skills/guarded',
    ]);

    const after = writeSkill(join(contentDir, '.agents/skills/guarded'), '# Two');
    expect(
      await resyncRecordedSkillCopies(brainDir, contentDir, [
        { ...canonicalSkill(after), dir: '.agents/skills/guarded', copyDirs: [] },
      ]),
    ).toEqual({ refreshed: 1, refused: 0 });
    expect(readFileSync(join(contentDir, '.codex/skills/guarded/SKILL.md'), 'utf-8')).toContain(
      '# Two',
    );
  });

  test('a refresh leaves the copy equal to a canonical that dropped and restructured files', async () => {
    const canonicalDir = join(brainDir, '.agents/skills/guarded');
    const copyDir = join(brainDir, '.codex/skills/guarded');
    for (const dir of [canonicalDir, copyDir]) {
      writeSkill(dir, '# One');
      mkdirSync(join(dir, 'references'), { recursive: true });
      writeFileSync(join(dir, 'references', 'dropped.md'), 'dropped');
      writeFileSync(join(dir, 'tool'), 'a file');
      mkdirSync(join(dir, 'scripts'));
      writeFileSync(join(dir, 'scripts', 'run.sh'), 'echo old');
    }
    const before = parseSkillDir(canonicalDir)?.contentHash as string;
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.codex/skills/guarded',
      mode: 'copy',
      hash: before,
    });
    writeSkill(canonicalDir, '# Two');
    rmSync(join(canonicalDir, 'references', 'dropped.md'));
    writeFileSync(join(canonicalDir, 'references', 'added.md'), 'added');
    rmSync(join(canonicalDir, 'tool'));
    mkdirSync(join(canonicalDir, 'tool', 'nested'), { recursive: true });
    writeFileSync(join(canonicalDir, 'tool', 'nested', 'run.sh'), 'echo run');
    rmSync(join(canonicalDir, 'scripts'), { recursive: true });
    writeFileSync(join(canonicalDir, 'scripts'), 'now a file');
    const after = parseSkillDir(canonicalDir)?.contentHash as string;

    expect(
      await resyncRecordedSkillCopies(brainDir, brainDir, [
        { ...canonicalSkill(after), dir: '.agents/skills/guarded', copyDirs: [] },
      ]),
    ).toEqual({ refreshed: 1, refused: 0 });
    expect(parseSkillDir(copyDir)?.contentHash).toBe(after);
    expect(existsSync(join(copyDir, 'references', 'dropped.md'))).toBe(false);
    expect(readFileSync(join(copyDir, 'tool', 'nested', 'run.sh'), 'utf-8')).toBe('echo run');
    expect(readFileSync(join(copyDir, 'scripts'), 'utf-8')).toBe('now a file');
    expect(readSkillPlacements(brainDir).guarded?.[0]?.hash).toBe(after);
  });

  test('an edit to the skill refreshes untouched copies and leaves a fork', async () => {
    const before = writeSkill(join(brainDir, '.agents/skills/guarded'), '# One');
    for (const path of ['.cursor/skills/guarded', '.codex/skills/guarded']) {
      writeSkill(join(brainDir, path), '# One');
      await recordSkillPlacement(brainDir, 'guarded', { path, mode: 'copy', hash: before });
    }
    writeSkill(join(brainDir, '.codex/skills/guarded'), '# Fork');
    writeSkill(join(brainDir, '.agents/skills/guarded'), '# Two');

    expect(await resyncRecordedSkillCopies(brainDir, brainDir)).toEqual({
      refreshed: 1,
      refused: 0,
    });
    expect(readFileSync(join(brainDir, '.cursor/skills/guarded/SKILL.md'), 'utf-8')).toContain(
      '# Two',
    );
    expect(readFileSync(join(brainDir, '.codex/skills/guarded/SKILL.md'), 'utf-8')).toContain(
      '# Fork',
    );
  });
});

describe('concurrent ledger writes', () => {
  test('every placement recorded in parallel survives', async () => {
    const paths = [
      '.claude/skills/parallel',
      '.cursor/skills/parallel',
      '.github/skills/parallel',
      '.opencode/skills/parallel',
      '.pi/skills/parallel',
      '.codex/skills/parallel',
    ];
    for (const path of paths) writeSkill(join(brainDir, path), 'body');

    await Promise.all(
      paths.map((path) => recordSkillPlacement(brainDir, 'parallel', { path, mode: 'copy' })),
    );

    const recorded = (readSkillPlacements(brainDir).parallel ?? []).map((p) => p.path).sort();
    expect(recorded).toEqual([...paths].sort());
  });
});

describe('recorded copies for the one-time conversion', () => {
  test('lists copies inside the content folder relative to it, and forgetting them keeps every other record', async () => {
    await recordSkillPlacement(brainDir, 'guarded', {
      path: 'notes/.claude/skills/guarded',
      mode: 'copy',
      hash: 'h',
    });
    await recordSkillPlacement(brainDir, 'guarded', {
      path: 'notes/.agents/skills/guarded',
      mode: 'link',
    });
    await recordSkillPlacement(brainDir, 'outside', {
      path: '.cursor/skills/outside',
      mode: 'copy',
      hash: 'h',
    });

    expect(recordedSkillCopies(brainDir, join(brainDir, 'notes'))).toEqual([
      { skillName: 'guarded', copyPath: '.claude/skills/guarded' },
    ]);

    await forgetAllSkillCopyPlacements(brainDir);
    expect(readSkillPlacementsStore(brainDir).skills).toEqual({
      guarded: [{ path: 'notes/.agents/skills/guarded', mode: 'link' }],
    });
    expect(recordedSkillCopies(brainDir, brainDir)).toEqual([]);
  });

  test('converting a brain that recorded no copies writes no ledger', async () => {
    await forgetAllSkillCopyPlacements(brainDir);

    expect(existsSync(join(getLocalDir(brainDir), 'skill-placements.json'))).toBe(false);
  });
});

describe('clearSkillPlacements', () => {
  test('drops every record for one skill and leaves the others alone', async () => {
    writeSkill(join(brainDir, '.claude/skills/guarded'), '# A');
    writeSkill(join(brainDir, '.agents/skills/guarded'), '# A');
    writeSkill(join(brainDir, '.claude/skills/other'), '# B');
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.claude/skills/guarded',
      mode: 'link',
    });
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.agents/skills/guarded',
      mode: 'link',
    });
    await recordSkillPlacement(brainDir, 'other', { path: '.claude/skills/other', mode: 'copy' });

    await clearSkillPlacements(brainDir, 'guarded');

    const store = readSkillPlacementsStore(brainDir);
    expect(store.skills.guarded).toBeUndefined();
    expect(store.skills.other).toHaveLength(1);
  });

  test('clearing a skill with no records is a no-op', async () => {
    await expect(clearSkillPlacements(brainDir, 'never-placed')).resolves.toBeUndefined();
  });
});

describe('isRefusedOpenKnowledgePlacementRoot', () => {
  test('refuses roots under either config dir name, in any case', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('.openknowledge')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('.openknowledge/local/skills')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('.ok')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('.OK/skills')).toBe(true);
  });

  test('admits ordinary roots', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('.claude/skills')).toBe(false);
    expect(isRefusedOpenKnowledgePlacementRoot('skills/.ok')).toBe(false);
  });

  test('refuses dot-segment spellings that resolve under either config dir name', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('./.openknowledge')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('./.openknowledge/local')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('x/../.openknowledge/local')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('./.ok')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('x/../.ok/local')).toBe(true);
  });

  test('refuses roots that climb out of the base', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('..')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('../skills')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('skills/../../other')).toBe(true);
  });

  test('refuses drive-prefixed, absolute and home-prefixed roots', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('C:.openknowledge/local')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('c:.ok')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('C:/project/skills')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('/project/.claude/skills')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('~/skills')).toBe(true);
  });

  test('refuses Windows spellings that name either config dir', () => {
    for (const reserved of ['.openknowledge', '.ok']) {
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}./local`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved} /local`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}. .`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}::$INDEX_ALLOCATION/local`)).toBe(
        true,
      );
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}:stream`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}\\local`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`.\\${reserved}`)).toBe(true);
    }
  });

  test('refuses the NTFS short names of either config dir', () => {
    for (const prefix of ['OPEN-K', 'ok']) {
      for (const suffix of ['~1', '~2', '~3', '~4']) {
        const shortName = `${prefix}${suffix}`;
        expect(isRefusedOpenKnowledgePlacementRoot(`${shortName}/local`)).toBe(true);
        expect(isRefusedOpenKnowledgePlacementRoot(`${shortName.toLowerCase()}/local`)).toBe(true);
        expect(isRefusedOpenKnowledgePlacementRoot(`${shortName}. ::$INDEX_ALLOCATION`)).toBe(true);
      }
    }
    expect(isRefusedOpenKnowledgePlacementRoot('skills~1/local')).toBe(false);
  });

  test('decides a long run of dots and spaces in linear time', () => {
    const root = `.${' '.repeat(100_000)}x/local`;
    const started = performance.now();
    expect(isRefusedOpenKnowledgePlacementRoot(root)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test('admits a dot-segment spelling that resolves to an ordinary root', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('./.claude/skills')).toBe(false);
    expect(isRefusedOpenKnowledgePlacementRoot('.openknowledge/../.claude/skills')).toBe(false);
  });
});

describe('staged skill copy refresh', () => {
  afterEach(() => vi.restoreAllMocks());

  const SKILL = '.agents/skills/g';
  const COPY = '.claude/skills/g';
  const skillDoc = (name: string, body: string) =>
    `---\nname: ${name}\ndescription: d\n---\n${body}\n`;
  const putFile = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const syncGlobal = (homeDir: string) =>
    resyncRecordedSkillCopies(homeDir, homeDir, scanGlobalInPlaceSkills(homeDir), 'global');
  const tempFolders = (homeDir: string) =>
    readdirSync(join(homeDir, '.claude/skills')).filter((name) =>
      name.startsWith('.ok-skill-refresh-'),
    );
  const allFileTexts = (dir: string) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));

  async function staleGlobalCopy() {
    const homeDir = skillCopyFixture();
    for (const rel of [SKILL, COPY]) {
      putFile(join(homeDir, rel, 'SKILL.md'), skillDoc('g', 'v1'));
      putFile(join(homeDir, rel, 'references/guide.md'), 'guide v1');
    }
    const skill = join(homeDir, SKILL);
    const copy = join(homeDir, COPY);
    await recordSkillPlacement(homeDir, 'g', {
      path: COPY,
      mode: 'copy',
      hash: skillHash(copy),
    });
    const updateCanonical = (body: string) => {
      writeFileSync(join(skill, 'SKILL.md'), skillDoc('g', body));
      writeFileSync(join(skill, 'references/guide.md'), `guide ${body}`);
    };
    updateCanonical('v2');
    return { homeDir, skill, copy, updateCanonical };
  }

  function onFirstCopyWrite(act: () => void) {
    const copyFile = disk.tracedCpSync;
    let ran = false;
    vi.spyOn(disk, 'tracedCpSync').mockImplementation((...args) => {
      copyFile(...args);
      if (!ran) {
        ran = true;
        act();
      }
    });
  }

  test('a mid-copy write failure keeps the old copy intact, cleans up staging, and does not block other Global saves', async () => {
    const { homeDir, copy } = await staleGlobalCopy();
    putFile(join(homeDir, '.agents/skills/other/SKILL.md'), skillDoc('other', 'v1'));
    const copyFile = disk.tracedCpSync;
    const spy = vi.spyOn(disk, 'tracedCpSync').mockImplementation((from, to, opts) => {
      if (String(from).endsWith('guide.md')) {
        throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
      }
      copyFile(from, to, opts);
    });

    expect(await syncGlobal(homeDir)).toEqual({ refreshed: 0, refused: 1 });
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v1'));
    expect(readFileSync(join(copy, 'references/guide.md'), 'utf8')).toBe('guide v1');
    expect(tempFolders(homeDir)).toEqual([]);

    await createMachineSkillCatalog(homeDir).changing(() =>
      writeFileSync(join(homeDir, '.agents/skills/other/SKILL.md'), skillDoc('other', 'v2')),
    );
    expect(readFileSync(join(homeDir, '.agents/skills/other/SKILL.md'), 'utf8')).toBe(
      skillDoc('other', 'v2'),
    );

    spy.mockRestore();
    expect(await syncGlobal(homeDir)).toEqual({ refreshed: 1, refused: 0 });
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v2'));
    expect(readFileSync(join(copy, 'references/guide.md'), 'utf8')).toBe('guide v2');
    expect(tempFolders(homeDir)).toEqual([]);
  });

  test('a swap that fails puts the old copy back', async () => {
    const { homeDir, copy } = await staleGlobalCopy();
    const rename = disk.tracedRenameSync;
    vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
      if (basename(from) === 'new') throw Object.assign(new Error('I/O error'), { code: 'EIO' });
      rename(from, to);
    });

    expect(await syncGlobal(homeDir)).toEqual({ refreshed: 0, refused: 1 });
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v1'));
    expect(tempFolders(homeDir)).toEqual([]);
  });

  test('a skill that loses its SKILL.md while it is staged leaves the copy as it was', async () => {
    const { homeDir, skill, copy } = await staleGlobalCopy();
    const makeFolder = disk.tracedMkdirSync;
    vi.spyOn(disk, 'tracedMkdirSync').mockImplementation((path, opts) => {
      if (basename(String(path)) === 'new') rmSync(join(skill, 'SKILL.md'));
      return makeFolder(path, opts);
    });

    expect(await syncGlobal(homeDir)).toEqual({ refreshed: 0, refused: 1 });
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v1'));
    expect(tempFolders(homeDir)).toEqual([]);
  });

  test('failing to delete the temporary folder after swap still keeps the refreshed copy', async () => {
    const { homeDir, copy } = await staleGlobalCopy();
    const remove = disk.tracedRmSync;
    vi.spyOn(disk, 'tracedRmSync').mockImplementation((target, opts) => {
      if (String(target).includes('.ok-skill-refresh-')) {
        throw Object.assign(new Error('Resource busy'), { code: 'EBUSY' });
      }
      remove(target, opts);
    });

    expect(await syncGlobal(homeDir)).toEqual({ refreshed: 1, refused: 0 });
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v2'));
    expect(tempFolders(homeDir)).toHaveLength(1);
  });

  test('a copy removed during staging leaves no temporary folder behind', async () => {
    const { homeDir, copy } = await staleGlobalCopy();
    onFirstCopyWrite(() => rmSync(copy, { recursive: true }));

    await syncGlobal(homeDir);
    expect(existsSync(copy)).toBe(false);
    expect(tempFolders(homeDir)).toEqual([]);
  });

  test('a concurrent edit during staging is preserved and survives if another writer refills the copy path', async () => {
    const { homeDir, copy } = await staleGlobalCopy();
    onFirstCopyWrite(() => writeFileSync(join(copy, 'SKILL.md'), skillDoc('g', 'mine')));

    expect(await syncGlobal(homeDir)).toEqual({ refreshed: 0, refused: 0 });
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'mine'));
    expect(tempFolders(homeDir)).toEqual([]);
    vi.restoreAllMocks();

    const second = await staleGlobalCopy();
    onFirstCopyWrite(() => writeFileSync(join(second.copy, 'SKILL.md'), skillDoc('g', 'kept')));
    const rename = disk.tracedRenameSync;
    vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (from === second.copy) putFile(join(second.copy, 'cache/run.json'), '{}');
    });

    expect(await syncGlobal(second.homeDir)).toEqual({ refreshed: 0, refused: 1 });
    expect(allFileTexts(second.homeDir)).toContain(skillDoc('g', 'kept'));
  });

  test('an edit saved immediately after the swap is not overwritten by a later refresh', async () => {
    const { homeDir, copy, updateCanonical } = await staleGlobalCopy();
    const rename = disk.tracedRenameSync;
    vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (to === copy) writeFileSync(join(copy, 'SKILL.md'), skillDoc('g', 'mine'));
    });

    expect(await syncGlobal(homeDir)).toEqual({ refreshed: 1, refused: 0 });
    vi.restoreAllMocks();
    updateCanonical('v3');
    expect(await syncGlobal(homeDir)).toEqual({ refreshed: 0, refused: 0 });
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'mine'));
  });

  test.skipIf(process.platform === 'win32')(
    'a linked SKILL.md replaced by a real one just before the swap is kept',
    async () => {
      const { homeDir, skill, copy } = await staleGlobalCopy();
      const manifest = join(copy, 'SKILL.md');
      for (const [dir, body] of [
        [skill, 'v2'],
        [copy, 'v1'],
      ] as const) {
        putFile(join(dir, 'references/manifest.md'), skillDoc('g', body));
        rmSync(join(dir, 'SKILL.md'));
        symlinkSync('references/manifest.md', join(dir, 'SKILL.md'), 'file');
      }
      await recordSkillPlacement(homeDir, 'g', {
        path: COPY,
        mode: 'copy',
        hash: skillHash(copy),
      });
      const rename = disk.tracedRenameSync;
      let replaced = 0;
      vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
        if (from === copy) {
          replaced += 1;
          rmSync(manifest);
          writeFileSync(manifest, skillDoc('g', 'mine'));
        }
        rename(from, to);
      });

      expect(await syncGlobal(homeDir)).toEqual({ refreshed: 0, refused: 0 });
      expect(replaced).toBe(1);
      expect(readFileSync(manifest, 'utf8')).toBe(skillDoc('g', 'mine'));
      expect(tempFolders(homeDir)).toEqual([]);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'preserves folder symlinks across repeated Global refreshes while keeping direct edits protected',
    async () => {
      const { homeDir, skill, copy, updateCanonical } = await staleGlobalCopy();
      putFile(join(homeDir, 'outside/shared/notes.md'), 'shared note');
      symlinkSync(join(homeDir, 'outside/shared'), join(skill, 'shared'), 'dir');
      symlinkSync(join(homeDir, 'outside/shared/notes.md'), join(skill, 'note.md'), 'file');
      symlinkSync('references/guide.md', join(skill, 'start.md'), 'file');
      symlinkSync(join(homeDir, '.claude/skills'), join(skill, 'peers'), 'dir');
      const catalog = createMachineSkillCatalog(homeDir);

      for (const version of ['v2', 'v3, longer']) {
        await catalog.changing(() => updateCanonical(version));
        expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', version));
        expect(lstatSync(join(copy, 'shared')).isSymbolicLink()).toBe(true);
        expect(scanGlobalInPlaceSkills(homeDir)).toHaveLength(1);
        expect(skillHash(copy)).toBe(skillHash(skill));
        expect(realpathSync(join(copy, 'note.md'))).toBe(join(homeDir, 'outside/shared/notes.md'));
      }

      writeFileSync(join(copy, 'SKILL.md'), skillDoc('g', 'mine'));
      await catalog.changing(() => updateCanonical('v4'));
      expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'mine'));
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an unreadable file in one copy does not block saving another Global skill or refreshing its copy',
    async () => {
      const { homeDir, copy } = await staleGlobalCopy();
      chmodSync(join(copy, 'references/guide.md'), 0o000);
      const other = join(homeDir, '.agents/skills/other/SKILL.md');
      const otherCopy = join(homeDir, '.claude/skills/other/SKILL.md');
      for (const path of [other, otherCopy]) putFile(path, skillDoc('other', 'v1'));
      await recordSkillPlacement(homeDir, 'other', {
        path: '.claude/skills/other',
        mode: 'copy',
        hash: skillHash(dirname(otherCopy)),
      });

      await createMachineSkillCatalog(homeDir).changing(() =>
        putFile(other, skillDoc('other', 'saved')),
      );
      expect(readFileSync(other, 'utf8')).toBe(skillDoc('other', 'saved'));
      expect(readFileSync(otherCopy, 'utf8')).toBe(skillDoc('other', 'saved'));
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a refresh that cannot be recorded stops the save, so the copy still follows the skill later',
    async () => {
      const { homeDir, skill, copy, updateCanonical } = await staleGlobalCopy();
      const save = () =>
        createMachineSkillCatalog(homeDir).changing(() => updateCanonical('v3, longer'));
      const ledgerDir = getLocalDir(homeDir);
      onTestFinished(() => chmodSync(ledgerDir, 0o755));
      chmodSync(ledgerDir, 0o555);

      await expect(save()).rejects.toThrow('EACCES');
      expect(readFileSync(join(skill, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v2'));

      chmodSync(ledgerDir, 0o755);
      await save();
      expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v3, longer'));
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a linked folder that cannot be read in full holds the copy back, and folder-link loops do not',
    async () => {
      const { homeDir, skill, copy, updateCanonical } = await staleGlobalCopy();
      putFile(join(homeDir, 'outside/shared/private/note.md'), 'private');
      symlinkSync(join(homeDir, 'outside/shared'), join(skill, 'shared'), 'dir');
      symlinkSync('.', join(skill, 'self'), 'dir');
      symlinkSync('..', join(skill, 'references/up'), 'dir');

      for (const mode of [0o000, 0o644]) {
        chmodSync(join(homeDir, 'outside/shared/private'), mode);
        expect(await syncGlobal(homeDir)).toEqual({ refreshed: 0, refused: 1 });
        expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v1'));
      }

      chmodSync(join(homeDir, 'outside/shared/private'), 0o755);
      expect(await syncGlobal(homeDir)).toEqual({ refreshed: 1, refused: 0 });
      expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v2'));
      expect(lstatSync(join(copy, 'self')).isSymbolicLink()).toBe(true);
      updateCanonical('v3, longer');
      expect(await syncGlobal(homeDir)).toEqual({ refreshed: 1, refused: 0 });

      const projectDir = skillCopyFixture();
      for (const rel of [SKILL, COPY])
        putFile(join(projectDir, rel, 'SKILL.md'), skillDoc('g', 'v1'));
      const projSkill = join(projectDir, SKILL);
      const projCopy = join(projectDir, COPY);
      await recordSkillPlacement(projectDir, 'g', {
        path: COPY,
        mode: 'copy',
        hash: skillHash(projCopy),
      });
      symlinkSync('.', join(projSkill, 'self'), 'dir');
      writeFileSync(join(projSkill, 'SKILL.md'), skillDoc('g', 'v2'));
      expect(await resyncRecordedSkillCopies(projectDir, projectDir)).toEqual({
        refreshed: 1,
        refused: 0,
      });
      expect(readFileSync(join(projCopy, 'SKILL.md'), 'utf8')).toBe(skillDoc('g', 'v2'));
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a copy stays when a folder in it that cannot be entered holds the only real file',
    async () => {
      const { homeDir, skill, copy } = await staleGlobalCopy();
      const guide = 'node_modules/pkg/guide.md';
      putFile(join(copy, guide), 'only copy');
      mkdirSync(dirname(join(skill, guide)), { recursive: true });
      symlinkSync(join(homeDir, 'outside/lost.md'), join(skill, guide), 'file');
      chmodSync(join(copy, 'node_modules'), 0o644);

      const result = await syncGlobal(homeDir);
      chmodSync(join(copy, 'node_modules'), 0o755);
      expect(result).toEqual({ refreshed: 0, refused: 1 });
      expect(readFileSync(join(copy, guide), 'utf8')).toBe('only copy');
    },
  );

  test.skipIf(process.platform === 'win32')(
    'keeps the mode of the copy folder and gives nested folders the mode they have in the skill, regardless of umask',
    async () => {
      const { homeDir, skill, copy } = await staleGlobalCopy();
      const previousUmask = process.umask(0o077);
      onTestFinished(() => {
        process.umask(previousUmask);
      });
      chmodSync(copy, 0o755);
      chmodSync(join(skill, 'references'), 0o755);
      chmodSync(join(copy, 'references'), 0o700);

      expect(await syncGlobal(homeDir)).toEqual({ refreshed: 1, refused: 0 });
      expect(statSync(copy).mode & 0o777).toBe(0o755);
      expect(statSync(join(copy, 'references')).mode & 0o777).toBe(0o755);
    },
  );
});
