import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainSkill, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { readSkillList } from './data/skill-lists';
import { machineSkillsHidden } from './device-skills';
import { hideDeviceSkills } from './device-skills.test-helper';
import { serveDeviceSkillsFrom } from './device-skills-home.test-helper';
import { i18n } from './i18n';
import {
  deleteSkill,
  deleteSkillFile,
  duplicateSkill,
  fetchSkillPreview,
  installSkill,
  listDetectedSkills,
  moveSkill,
  reimportSkillsBulk,
  renameSkillFile,
  uploadSkill,
} from './skills-api';

vi.mock('@/lib/documents-events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-events')>()),
  emitSkillsChanged: () => {},
}));

const originalFetch = globalThis.fetch;
const requested: string[] = [];
const SKILL = '---\nname: notes\ndescription: Notes.\n---\n# Notes\n';

function homeWithCopies(copies: Readonly<Record<string, string>>): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-global-skills-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  for (const [root, text] of Object.entries(copies)) {
    mkdirSync(join(home, root, 'notes'), { recursive: true });
    writeFileSync(join(home, root, 'notes', 'SKILL.md'), text);
  }
  return home;
}

function picked(path: string, body: string): File {
  const file = new File([body], path.split('/').at(-1) ?? path);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

async function globalCalls() {
  const global = { scope: 'global', name: 'notes', host: undefined } as const;
  const renamed = { ...global, name: 'jots' } as const;
  const upload = picked('uploaded/SKILL.md', SKILL.replace('name: notes', 'name: uploaded'));
  const unread = { source: '/home/u/.codex/skills/handy', name: 'handy' };
  return {
    list: await readSkillList('global', { fresh: true }).then(
      () => true,
      () => false,
    ),
    detect: (await listDetectedSkills()).ok,
    install: (await installSkill(global)).ok,
    upload: (await uploadSkill([upload], 'global')).ok,
    previewOfAFolder: (await fetchSkillPreview(unread)).ok,
    duplicate: (await duplicateSkill({ ...global, existingNames: new Set(['notes']) })).ok,
    rename: (await moveSkill({ ...global, fromName: 'notes', toName: 'jots' })).ok,
    renameFile: (await renameSkillFile({ ...renamed, from: 'a.md', to: 'references/b.md' })).ok,
    deleteFile: await deleteSkillFile({ ...renamed, path: 'references/b.md' }),
    update: await reimportSkillsBulk({ scope: 'global', names: ['jots'] }),
    delete: (
      await deleteSkill('global', 'jots', {
        host: undefined,
        path: '.agents/skills/jots/SKILL.md',
      })
    ).ok,
  };
}

beforeEach(() => {
  i18n.activate('en');
  requested.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requested.push(String(input));
    return Response.json({ skills: [], packs: [], truncated: false, name: 'notes' });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  hideDeviceSkills();
});

describe('machine skills routing', () => {
  test('a desktop window reaches this machine through the device skills routes', async () => {
    const home = homeWithCopies({ '.agents/skills': SKILL });
    writeFileSync(join(home, '.agents/skills/notes/a.md'), '# A\n');
    const endpoint = serveDeviceSkillsFrom(home);

    expect(machineSkillsHidden()).toBe(false);
    expect(await globalCalls()).toEqual({
      list: true,
      detect: true,
      install: true,
      upload: true,
      previewOfAFolder: false,
      duplicate: true,
      rename: true,
      renameFile: true,
      deleteFile: { ok: true, existed: true },
      update: expect.objectContaining({
        updated: 0,
        results: [expect.objectContaining({ requested: 'jots', status: 'failed' })],
      }),
      delete: true,
    });
    expect(endpoint.skillRequests).toEqual([
      'GET /v1/local/device/skills',
      'GET /v1/local/device/detected-skills',
      'POST /v1/local/device/skills/notes/move-to-agents',
      'POST /v1/local/device/skills/import',
      'POST /v1/local/device/skills/notes/duplicate',
      'POST /v1/local/device/skills/notes/rename',
      'POST /v1/local/device/skills/jots/files/move',
      'DELETE /v1/local/device/skills/jots/files',
      'POST /v1/local/device/skills/jots/reimport',
      'DELETE /v1/local/device/skills/jots',
    ]);
    expect(requested).toEqual([]);
  });

  test('a window with no local endpoint has no machine to reach', async () => {
    hideDeviceSkills();

    expect(machineSkillsHidden()).toBe(true);
    expect(await globalCalls()).toEqual({
      list: false,
      detect: true,
      install: false,
      upload: false,
      previewOfAFolder: false,
      duplicate: false,
      rename: false,
      renameFile: false,
      deleteFile: {
        ok: false,
        error: 'This action is unavailable on this server',
      },
      update: { ok: false, error: 'This action is unavailable on this server' },
      delete: false,
    });
    expect(await listDetectedSkills()).toEqual({ ok: true, skills: [], packs: [] });
    expect(requested).toEqual([]);
  });

  test('brain calls stay on the brain server', async () => {
    const endpoint = serveDeviceSkillsFrom(homeWithCopies({ '.agents/skills': SKILL }));
    const brain = serveBrain([brainSkill('pdf')]);

    await installSkill({ scope: 'project', name: 'pdf' });
    await readSkillList('project');
    await fetchSkillPreview({ source: 'acme/kit', name: 'alpha' });

    expect(brain.requests.map(({ operation }) => operation)).toEqual([
      'brains.skills.moveToAgents',
      'brains.skills.list',
      'skillRegistry.get',
    ]);
    expect(endpoint.skillRequests).toEqual([]);
  });

  test('copying and renaming a Global skill use the selected host', async () => {
    const home = homeWithCopies({
      '.agents/skills': SKILL,
      '.claude/skills': `${SKILL}Claude copy.\n`,
    });
    serveDeviceSkillsFrom(home);

    const copy = { scope: 'global', name: 'notes', host: 'claude' } as const;
    const existingNames = new Set(['notes']);
    expect(await duplicateSkill({ ...copy, existingNames })).toMatchObject({ name: 'notes-copy' });
    existingNames.add('notes-copy');
    expect(await duplicateSkill({ ...copy, existingNames })).toMatchObject({
      name: 'notes-copy-2',
    });
    for (const name of ['notes-copy', 'notes-copy-2'])
      expect(readFileSync(join(home, '.agents/skills', name, 'SKILL.md'), 'utf8')).toContain(
        'Claude copy.',
      );
    expect(
      await moveSkill({ scope: 'global', host: 'claude', fromName: 'notes', toName: 'jots' }),
    ).toMatchObject({
      ok: true,
      to: '.claude/skills/jots',
    });
    expect(readFileSync(join(home, '.agents/skills/notes/SKILL.md'), 'utf8')).toBe(SKILL);
  });

  test.each([
    ['one of them in .agents', '.claude/skills', '.agents/skills'],
    ['none of them in .agents', '.copilot/skills', '.gemini/skills'],
  ])(
    'deleting the shown copy of a Global skill whose copies differ, %s, removes only that copy',
    async (_name, shown, other) => {
      const home = homeWithCopies({ [shown]: `${SKILL}Shown.\n`, [other]: `${SKILL}Other.\n` });
      serveDeviceSkillsFrom(home);

      expect(
        await deleteSkill('global', 'notes', {
          host: undefined,
          path: `${shown}/notes/SKILL.md`,
        }),
      ).toMatchObject({ ok: true, existed: true });
      expect(existsSync(join(home, shown, 'notes'))).toBe(false);
      expect(existsSync(join(home, other, 'notes'))).toBe(true);

      expect(
        await deleteSkill('global', 'notes', {
          host: undefined,
          path: `${other}/notes/SKILL.md`,
        }),
      ).toMatchObject({ ok: true, existed: true });
      expect(existsSync(join(home, other, 'notes'))).toBe(false);
    },
  );

  test('deleting a file of a Global skill removes that file and nothing else', async () => {
    const home = homeWithCopies({ '.agents/skills': SKILL });
    writeFileSync(join(home, '.agents/skills/notes/a.md'), 'A.\n');
    const endpoint = serveDeviceSkillsFrom(home);

    expect(
      await deleteSkillFile({ scope: 'global', name: 'notes', host: undefined, path: 'a.md' }),
    ).toEqual({ ok: true, existed: true });
    expect(existsSync(join(home, '.agents/skills/notes/a.md'))).toBe(false);
    expect(readFileSync(join(home, '.agents/skills/notes/SKILL.md'), 'utf8')).toBe(SKILL);
    expect(endpoint.skillRequests).toEqual(['DELETE /v1/local/device/skills/notes/files']);
  });

  test('deleting a Global skill with a host the device does not know is refused and deletes nothing', async () => {
    const home = homeWithCopies({ '.agents/skills': SKILL });
    serveDeviceSkillsFrom(home);

    expect(
      await deleteSkill('global', 'notes', {
        host: 'agnets',
        path: '.agents/skills/notes/SKILL.md',
      }),
    ).toMatchObject({ ok: false });
    expect(existsSync(join(home, '.agents/skills/notes'))).toBe(true);
  });
});
