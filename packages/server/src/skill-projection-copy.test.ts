import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as disk from './fs-traced.ts';
import { scanGlobalInPlaceSkills } from './in-place-skills.ts';
import { skillHash } from './skill-copy-fixture.test-helper.ts';
import { recordSkillPlacement, resyncRecordedSkillCopies } from './skill-placements.ts';
import { projectInPlaceSkill } from './skill-projection.ts';

let cwd: string;

function makeSource(name: string): string {
  const dir = join(cwd, '.openknowledge', 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n\nBody.\n`);
  return dir;
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'ok-projection-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

function hasAnySymlink(dir: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isSymbolicLink()) return true;
    if (entry.isDirectory() && hasAnySymlink(abs)) return true;
  }
  return false;
}

function makeLinkedSource(name: string): string {
  const src = makeSource(name);
  const outside = join(cwd, 'outside');
  mkdirSync(join(outside, 'shared', 'a'), { recursive: true });
  mkdirSync(join(outside, 'shared', 'b'), { recursive: true });
  writeFileSync(join(outside, 'note.md'), 'Outside note.\n');
  writeFileSync(join(outside, 'more.md'), 'Nested target.\n');
  symlinkSync(join(outside, 'note.md'), join(src, 'note.md'), 'file');
  symlinkSync('../more.md', join(outside, 'shared', 'more.md'), 'file');
  symlinkSync('../b', join(outside, 'shared', 'a', 'to-b'), 'dir');
  symlinkSync('../a', join(outside, 'shared', 'b', 'to-a'), 'dir');
  symlinkSync(join(outside, 'shared'), join(src, 'shared'), 'dir');
  symlinkSync('.', join(src, 'self'), 'dir');
  symlinkSync(join(outside, 'missing.md'), join(src, 'dangling.md'), 'file');
  symlinkSync('loop-b', join(src, 'loop-a'), 'file');
  symlinkSync('loop-a', join(src, 'loop-b'), 'file');
  symlinkSync(join(cwd, '.claude'), join(src, 'holds-the-copy'), 'dir');
  symlinkSync('..', join(src, 'holds-the-skill'), 'dir');
  symlinkSync('shared/../more.md', join(src, 'through-shared.md'), 'file');
  execFileSync('mkfifo', [join(src, 'pipe')]);
  return src;
}

describe('projectInPlaceSkill mode', () => {
  test('copy writes a real dir that survives source removal', () => {
    const src = makeSource('acquired');
    const { hosts } = projectInPlaceSkill({
      canonicalAbs: src,
      canonicalHash: skillHash(src),
      canonicalRootRel: '.openknowledge/skills',
      name: 'acquired',
      cwd,
      targets: ['claude'],
      mode: 'copy',
    });
    expect(hosts).toEqual(['claude']);
    const dest = join(cwd, '.claude', 'skills', 'acquired');
    expect(lstatSync(dest).isSymbolicLink()).toBe(false);
    expect(lstatSync(dest).isDirectory()).toBe(true);
    rmSync(src, { recursive: true, force: true });
    expect(existsSync(join(dest, 'SKILL.md'))).toBe(true);
  });

  test('explicit link stays a link', () => {
    const src = makeSource('local');
    projectInPlaceSkill({
      canonicalAbs: src,
      canonicalHash: skillHash(src),
      canonicalRootRel: '.openknowledge/skills',
      name: 'local',
      cwd,
      targets: ['claude'],
      mode: 'link',
    });
    const dest = join(cwd, '.claude', 'skills', 'local');
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
  });

  test.skipIf(process.platform === 'win32')(
    'a copy of a skill with links still counts as its copy and follows later edits',
    async () => {
      const src = join(cwd, '.agents', 'skills', 'linked');
      const copy = join(cwd, '.claude', 'skills', 'linked');
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'SKILL.md'), '---\nname: linked\ndescription: d\n---\nOne.\n');
      writeFileSync(join(src, 'guide.md'), 'Guide.\n');
      writeFileSync(join(cwd, 'outside.md'), 'Outside.\n');
      symlinkSync('guide.md', join(src, 'alias.md'), 'file');
      symlinkSync(join(cwd, 'outside.md'), join(src, 'outside.md'), 'file');
      const project = () =>
        projectInPlaceSkill({
          canonicalAbs: src,
          canonicalHash: skillHash(src),
          canonicalRootRel: '.agents/skills',
          name: 'linked',
          cwd,
          targets: ['claude'],
          mode: 'copy',
        });
      project();
      expect(readFileSync(join(copy, 'outside.md'), 'utf8')).toBe('Outside.\n');
      expect(project()).toMatchObject({ hosts: ['claude'], conflicted: [] });

      await recordSkillPlacement(cwd, 'linked', {
        path: '.claude/skills/linked',
        mode: 'copy',
        hash: skillHash(src),
      });
      writeFileSync(join(src, 'SKILL.md'), '---\nname: linked\ndescription: d\n---\nTwo.\n');
      expect(
        await resyncRecordedSkillCopies(cwd, cwd, scanGlobalInPlaceSkills(cwd), 'global'),
      ).toEqual({ refreshed: 1, refused: 0 });
      expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toContain('Two.');
    },
  );

  test.skipIf(process.platform === 'win32').each(['EPERM', 'ENOTSUP'])(
    'link fallback under %s materializes linked entries without symlinks',
    (code) => {
      const src = makeLinkedSource('fallback-linked');
      vi.spyOn(disk, 'tracedSymlinkSync').mockImplementation(() => {
        throw Object.assign(new Error('Symlink refused'), { code });
      });
      const result = projectInPlaceSkill({
        canonicalAbs: src,
        canonicalHash: skillHash(src),
        canonicalRootRel: '.openknowledge/skills',
        name: 'fallback-linked',
        cwd,
        targets: ['claude'],
        mode: 'link',
      });
      expect(result.hosts).toEqual(['claude']);
      expect(result.linkFallbacks).toEqual(['claude']);
      const dest = join(cwd, '.claude', 'skills', 'fallback-linked');
      expect(hasAnySymlink(dest)).toBe(false);
      expect(readFileSync(join(dest, 'note.md'), 'utf8')).toBe('Outside note.\n');
      expect(readFileSync(join(dest, 'shared', 'more.md'), 'utf8')).toBe('Nested target.\n');
      expect(readFileSync(join(dest, 'through-shared.md'), 'utf8')).toBe('Nested target.\n');
      expect(readdirSync(dest).sort()).toEqual([
        'SKILL.md',
        'note.md',
        'shared',
        'through-shared.md',
      ]);
    },
  );

  test
    .skipIf(process.platform === 'win32' || process.getuid?.() === 0)
    .each(['copy', 'link'] as const)(
    'a failed %s projection removes any partial destination directory instead of leaving an empty folder',
    (mode) => {
      const src = makeSource(`broken-${mode}`);
      const unreadable = join(src, 'secret.md');
      writeFileSync(unreadable, 'secret');
      const hash = skillHash(src);
      chmodSync(unreadable, 0o000);
      if (mode === 'link') {
        vi.spyOn(disk, 'tracedSymlinkSync').mockImplementation(() => {
          throw Object.assign(new Error('Symlink permission denied'), { code: 'EPERM' });
        });
      }
      try {
        expect(() =>
          projectInPlaceSkill({
            canonicalAbs: src,
            canonicalHash: hash,
            canonicalRootRel: '.openknowledge/skills',
            name: `broken-${mode}`,
            cwd,
            targets: ['claude'],
            mode,
          }),
        ).toThrow();
      } finally {
        chmodSync(unreadable, 0o644);
      }
      expect(existsSync(join(cwd, '.claude', 'skills', `broken-${mode}`))).toBe(false);
    },
  );
});
