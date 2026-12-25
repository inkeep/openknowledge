import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { i18n } from '@lingui/core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { serveDeviceSkillsFrom } from './device-skills-home.test-helper';
import { createSkill, duplicateSkill, importSkill, moveSkill } from './skills-api';

vi.mock('@/lib/documents-events', () => ({ emitSkillsChanged: () => {} }));

i18n.activate('en');

const skillMd = (name: string) => `---\nname: ${name}\ndescription: Made up.\n---\n# ${name}\n`;

function serveHome(): void {
  const home = mkdtempSync(join(tmpdir(), 'ok-linked-name-test-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  for (const name of ['notes', 'linked'])
    mkdirSync(join(home, '.agents/skills', name), { recursive: true });
  writeFileSync(join(home, '.agents/skills/notes/SKILL.md'), skillMd('notes'));
  writeFileSync(join(home, 'linked.md'), skillMd('linked'));
  symlinkSync(join(home, 'linked.md'), join(home, '.agents/skills/linked/SKILL.md'));
  serveDeviceSkillsFrom(home);
}

const HELD =
  "The name is taken by ~/.agents/skills/linked/SKILL.md. That file leads to another place, so it isn't listed in Skills.";
const bundle = (name: string) => ({
  source: `upload:${name}`,
  skill: name,
  scope: 'global' as const,
  files: [{ path: 'SKILL.md', text: skillMd(name) }],
});

test('a Global name held by a SKILL.md that leads elsewhere is refused with that file, not as a skill the panel lists', async () => {
  serveHome();
  expect(await importSkill(bundle('linked'))).toEqual({
    ok: false,
    error: HELD,
    status: 409,
    heldElsewhere: true,
  });
  expect(await createSkill({ scope: 'global', name: 'linked', description: 'Made up.' })).toEqual({
    ok: false,
    error: HELD,
  });
  expect(
    await moveSkill({ scope: 'global', fromName: 'notes', toName: 'linked', host: undefined }),
  ).toMatchObject({ ok: false, noticeDescription: HELD });
});

test('a duplicated and an imported Global skill answer with the path to open', async () => {
  serveHome();
  expect(await importSkill(bundle('fresh'))).toMatchObject({
    ok: true,
    path: '.agents/skills/fresh/SKILL.md',
  });
  expect(
    await duplicateSkill({
      scope: 'global',
      name: 'notes',
      host: undefined,
      existingNames: new Set(['notes']),
    }),
  ).toEqual({ ok: true, name: 'notes-copy', path: '.agents/skills/notes-copy/SKILL.md' });
});
