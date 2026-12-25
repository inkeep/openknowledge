import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { serveDeviceSkillsFrom } from '@/lib/device-skills-home.test-helper';
import { writeSkillFile } from '@/lib/skills-api';

const BASE = '---\nname: alpha\ndescription: First.\n---\n# Alpha\n\nOne.\n\nTwo.\n\nThree.\n';

const homes: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('a global skill file saved from the app', () => {
  test('a save that started before an outside change is refused instead of overwriting it', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-skill-file-home-')));
    homes.push(home);
    const skill = join(home, '.claude/skills/alpha/SKILL.md');
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, BASE);
    vi.stubGlobal('window', new EventTarget());
    serveDeviceSkillsFrom(home);
    const outside = BASE.replace('Three.', 'Three, outside.');
    writeFileSync(skill, outside);
    const save = (base: string) =>
      writeSkillFile({
        scope: 'global',
        name: 'alpha',
        host: undefined,
        path: 'SKILL.md',
        base,
        content: base.replace('One.', 'One, here.'),
      });

    expect(await save(BASE)).toMatchObject({ ok: false, conflict: true });
    expect(readFileSync(skill, 'utf-8')).toBe(outside);

    expect(await save(outside)).toMatchObject({ ok: true });
    expect(readFileSync(skill, 'utf-8')).toBe(
      BASE.replace('One.', 'One, here.').replace('Three.', 'Three, outside.'),
    );
  });
});
