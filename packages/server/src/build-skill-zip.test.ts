import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { resolveBundledSkillDir } from './build-skill-zip.ts';

describe('resolveBundledSkillDir', () => {
  test('resolves the discovery bundle to an existing dir containing SKILL.md', () => {
    const dir = resolveBundledSkillDir('discovery');
    expect(dir.endsWith('discovery')).toBe(true);
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);
  });

  test('resolves the write-skill bundle to an existing dir containing SKILL.md', () => {
    const dir = resolveBundledSkillDir('write-skill');
    expect(dir.endsWith('write-skill')).toBe(true);
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);
  });

  test('discovery and write-skill resolve to siblings under one skills/ root (AC4)', () => {
    const d = resolveBundledSkillDir('discovery');
    const p = resolveBundledSkillDir('write-skill');
    expect(dirname(d)).toBe(dirname(p));
  });
});
