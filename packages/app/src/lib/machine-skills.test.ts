import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainSkill, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { readSkillList } from './data/skill-lists';
import { machineSkillsHidden } from './device-skills';
import { hideDeviceSkills, serveDeviceSkills } from './device-skills.test-helper';
import { serveDeviceSkillsFrom } from './device-skills-home.test-helper';
import { i18n } from './i18n';
import { setBrainRuntime } from './runtime-profile';
import {
  deleteSkill,
  deleteSkillFile,
  duplicateSkill,
  fetchSkillPreview,
  installSkill,
  listDetectedSkills,
  moveSkill,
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

function homeWithNotesSkill(): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-global-skills-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, '.agents', 'skills', 'notes');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), SKILL);
  writeFileSync(join(folder, 'a.md'), '# A\n');
  return home;
}

function picked(path: string, body: string): File {
  const file = new File([body], path.split('/').at(-1) ?? path);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

async function globalCalls(): Promise<boolean[]> {
  requested.length = 0;
  const listed = { scope: 'global', host: undefined } as const;
  const answered = [
    await readSkillList('global', { fresh: true }).then(
      () => ({ ok: true }),
      () => ({ ok: false }),
    ),
    await listDetectedSkills(),
    await installSkill({ scope: 'global', name: 'notes' }),
    await uploadSkill(
      [picked('uploaded/SKILL.md', SKILL.replace('name: notes', 'name: uploaded'))],
      'global',
    ),
    await fetchSkillPreview({ source: '/home/u/.codex/skills/handy', name: 'handy' }),
    await duplicateSkill({ ...listed, name: 'notes', existingNames: new Set(['notes']) }),
    await moveSkill({ ...listed, fromName: 'notes', toName: 'jots' }),
    await renameSkillFile({ ...listed, name: 'jots', from: 'a.md', to: 'b.md' }),
    await deleteSkill('global', 'jots', {
      host: undefined,
      path: '.agents/skills/jots/SKILL.md',
    }),
  ];
  return answered.map(({ ok }) => ok);
}

beforeEach(() => {
  i18n.activate('en');
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requested.push(String(input));
    return Response.json({ skills: [], packs: [], truncated: false, name: 'notes' });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  hideDeviceSkills();
  setBrainRuntime(false);
});

describe('machine skills routing', () => {
  test('a desktop window reaches this machine through the device skills routes', async () => {
    setBrainRuntime(true);
    const endpoint = serveDeviceSkillsFrom(homeWithNotesSkill());

    expect(machineSkillsHidden()).toBe(false);
    expect(await globalCalls()).toEqual([true, true, true, true, false, true, true, true, true]);
    expect(endpoint.skillRequests).toEqual([
      'GET /v1/local/device/skills',
      'GET /v1/local/device/detected-skills',
      'POST /v1/local/device/skills/notes/move-to-agents',
      'POST /v1/local/device/skills/import',
      'POST /v1/local/device/skills/notes/duplicate',
      'POST /v1/local/device/skills/notes/rename',
      'POST /v1/local/device/skills/jots/files/move',
      'DELETE /v1/local/device/skills/jots',
    ]);
    expect(requested).toEqual([]);
  });

  test('copying and renaming a Global skill use the selected host', async () => {
    setBrainRuntime(true);
    const home = homeWithNotesSkill();
    const folder = join(home, '.claude/skills/notes');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), `${SKILL}Claude copy.\n`);
    serveDeviceSkillsFrom(home);

    const copy = { scope: 'global', name: 'notes', host: 'claude' } as const;
    expect(await duplicateSkill({ ...copy, existingNames: new Set(['notes']) })).toMatchObject({
      ok: true,
      name: 'notes-copy',
    });
    expect(
      await duplicateSkill({ ...copy, existingNames: new Set(['notes', 'notes-copy']) }),
    ).toMatchObject({ ok: true, name: 'notes-copy-2' });
    expect(readFileSync(join(home, '.agents/skills/notes-copy-2/SKILL.md'), 'utf8')).toContain(
      'Claude copy.',
    );
    expect(readFileSync(join(home, '.agents/skills/notes-copy/SKILL.md'), 'utf8')).toContain(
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

  test('deleting a file of a Global skill removes that file and nothing else', async () => {
    setBrainRuntime(true);
    const home = homeWithNotesSkill();
    const endpoint = serveDeviceSkillsFrom(home);

    expect(
      await deleteSkillFile({ scope: 'global', name: 'notes', host: undefined, path: 'a.md' }),
    ).toEqual({ ok: true, existed: true });
    expect(existsSync(join(home, '.agents/skills/notes/a.md'))).toBe(false);
    expect(readFileSync(join(home, '.agents/skills/notes/SKILL.md'), 'utf8')).toBe(SKILL);
    expect(endpoint.skillRequests).toEqual(['DELETE /v1/local/device/skills/notes/files']);
  });

  test('deleting the shown copy of a Global skill whose copies differ removes only that copy', async () => {
    setBrainRuntime(true);
    const home = mkdtempSync(join(tmpdir(), 'ok-global-skills-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    for (const [root, body] of [
      ['.agents/skills', 'Agents copy.'],
      ['.claude/skills', 'Claude copy.'],
    ] as const) {
      mkdirSync(join(home, root, 'notes'), { recursive: true });
      writeFileSync(join(home, root, 'notes', 'SKILL.md'), `${SKILL}${body}\n`);
    }
    serveDeviceSkillsFrom(home);

    const claude = await deleteSkill('global', 'notes', {
      host: undefined,
      path: '.claude/skills/notes/SKILL.md',
    });
    expect(claude).toMatchObject({ ok: true, existed: true });
    expect(existsSync(join(home, '.claude/skills/notes'))).toBe(false);
    expect(existsSync(join(home, '.agents/skills/notes'))).toBe(true);

    const agents = await deleteSkill('global', 'notes', {
      host: undefined,
      path: '.agents/skills/notes/SKILL.md',
    });
    expect(agents).toMatchObject({ ok: true, existed: true });
    expect(existsSync(join(home, '.agents/skills/notes'))).toBe(false);
  });

  test('deleting a shown copy of a Global skill held only outside .agents removes only that copy', async () => {
    setBrainRuntime(true);
    const home = mkdtempSync(join(tmpdir(), 'ok-global-skills-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    for (const [root, body] of [
      ['.copilot/skills', 'Copilot copy.'],
      ['.gemini/skills', 'Gemini copy.'],
    ] as const) {
      mkdirSync(join(home, root, 'notes'), { recursive: true });
      writeFileSync(join(home, root, 'notes', 'SKILL.md'), `${SKILL}${body}\n`);
    }
    serveDeviceSkillsFrom(home);

    const copilot = await deleteSkill('global', 'notes', {
      host: undefined,
      path: '.copilot/skills/notes/SKILL.md',
    });
    expect(copilot).toMatchObject({ ok: true, existed: true });
    expect(existsSync(join(home, '.copilot/skills/notes'))).toBe(false);
    expect(existsSync(join(home, '.gemini/skills/notes'))).toBe(true);
  });

  test('deleting a Global skill with a host the device does not know is refused and deletes nothing', async () => {
    setBrainRuntime(true);
    const home = mkdtempSync(join(tmpdir(), 'ok-global-skills-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.agents/skills/notes'), { recursive: true });
    writeFileSync(join(home, '.agents/skills/notes/SKILL.md'), `${SKILL}Agents copy.\n`);
    serveDeviceSkillsFrom(home);

    expect(
      await deleteSkill('global', 'notes', {
        host: 'agnets',
        path: '.agents/skills/notes/SKILL.md',
      }),
    ).toMatchObject({ ok: false });
    expect(existsSync(join(home, '.agents/skills/notes'))).toBe(true);
  });

  test('a window with no local endpoint has no machine to reach', async () => {
    setBrainRuntime(true);
    hideDeviceSkills();

    expect(machineSkillsHidden()).toBe(true);
    expect(await globalCalls()).toEqual([
      false,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(requested).toEqual([]);
  });

  test('project-scope calls on a store project stay on the project server', async () => {
    setBrainRuntime(true);
    const endpoint = serveDeviceSkillsFrom(homeWithNotesSkill());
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

  test('detected skills come from this machine alone when the brain serves no skill moves', async () => {
    setBrainRuntime(true);
    const endpoint = serveDeviceSkills();
    endpoint.answerLocal('device.detectedSkills.list', () => ({
      items: [
        {
          name: 'global-one',
          description: null,
          path: '/home/u/.claude/plugins/kit/skills/global-one',
          hosts: ['claude'],
          filePaths: ['SKILL.md'],
          plugin: null,
          outsideBrain: true,
        },
      ],
      nextCursor: null,
    }));
    requested.length = 0;

    const detected = await listDetectedSkills();

    expect(detected.ok && detected.skills.map((skill) => skill.name)).toEqual(['global-one']);
    expect(endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
      'GET /v1/local/device/detected-skills',
    ]);
    expect(requested).toEqual([]);
  });

  test.each([
    ['folder', false],
    ['cloud-in-browser', true],
  ] as const)(
    'a %s runtime with no machine answers no detected skills without a request',
    async (_host, brainRuntime) => {
      setBrainRuntime(brainRuntime);
      hideDeviceSkills();
      requested.length = 0;
      expect(await listDetectedSkills()).toEqual({ ok: true, skills: [], packs: [] });
      expect(requested).toEqual([]);
    },
  );
});
