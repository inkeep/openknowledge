import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { scanGlobalInPlaceSkills } from './in-place-skills.ts';
import { readonlySkill, skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import { recordSkillPlacement, resyncRecordedSkillCopies } from './skill-placements.ts';
import { projectInPlaceSkill, removeInPlaceSkillCopies } from './skill-projection.ts';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  symlinkSync: () => {
    throw Object.assign(new Error('Symlink permission denied'), { code: 'EPERM' });
  },
}));

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'managed copies after symlink denial',
  () => {
    test('removes a read-only source copy made by the link fallback', () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.agents/skills');
      const input = {
        canonicalAbs: source,
        canonicalHash: skillHash(source),
        canonicalRootRel: '.agents/skills',
        name: 'readonly-source',
        cwd: root,
        targets: ['claude'] as const,
      };
      const projected = projectInPlaceSkill({ ...input, mode: 'link' });
      expect(projected.linkFallbacks).toEqual(['claude']);
      expect(() => removeInPlaceSkillCopies(input)).not.toThrow();
      expect(existsSync(join(root, '.claude/skills/readonly-source'))).toBe(false);
      expect(statSync(source).mode & 0o777).toBe(0o555);
    });

    test('a refreshed copy gets the file behind a link', async () => {
      const { symlinkSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
      const root = skillCopyFixture();
      const [skill, copy] = ['.agents/skills/linked', '.claude/skills/linked'].map((dir) => {
        mkdirSync(join(root, dir), { recursive: true });
        writeFileSync(
          join(root, dir, 'SKILL.md'),
          '---\nname: linked\ndescription: d\n---\nOne.\n',
        );
        return join(root, dir);
      }) as [string, string];
      await recordSkillPlacement(root, 'linked', {
        path: '.claude/skills/linked',
        mode: 'copy',
        hash: skillHash(copy),
      });
      writeFileSync(join(root, 'shared.md'), 'Shared.');
      symlinkSync(join(root, 'shared.md'), join(skill, 'shared.md'), 'file');
      writeFileSync(join(skill, 'SKILL.md'), '---\nname: linked\ndescription: d\n---\nTwo.\n');

      expect(
        await resyncRecordedSkillCopies(root, root, scanGlobalInPlaceSkills(root), 'global'),
      ).toEqual({ refreshed: 1, refused: 0 });
      expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toContain('Two.');
      expect(readFileSync(join(copy, 'shared.md'), 'utf8')).toBe('Shared.');
    });
  },
);
