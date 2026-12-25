import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openAsBlob, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainSkill, refuse, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import { withTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import { serveDeviceSkillsFrom } from './device-skills-home.test-helper';
import { importSkill, uploadSkill } from './skills-api';

vi.mock('@/lib/documents-events', () => ({ emitSkillsChanged: () => {} }));

describe('importSkill', () => {
  test('names the skills a git address holds, imports the chosen one, and names none for an address it cannot reach', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-git-import-test-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    onTestFinished(() => void vi.unstubAllEnvs());
    for (const key of Object.keys(process.env))
      if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.${root}/.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://github.com/acme/');
    const kit = join(root, 'kit');
    for (const folder of ['.claude/skills/writer', 'skills/editor', 'skills/writer']) {
      mkdirSync(join(kit, folder), { recursive: true });
      const name = folder.split('/').at(-1);
      writeFileSync(
        join(kit, folder, 'SKILL.md'),
        `---\nname: ${name}\ndescription: The ${name}.\n---\n# Use\n`,
      );
    }
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', kit, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    execFileSync('git', ['init', '-q', kit]);
    configureTestGitRepository(kit);
    git('add', '-A');
    git('commit', '-q', '-m', 'skills');
    const home = join(root, 'home');
    mkdirSync(home);
    serveDeviceSkillsFrom(home);
    const source = 'https://github.com/acme/kit';

    expect(await importSkill({ source, scope: 'global' })).toMatchObject({
      ok: false,
      status: 400,
      choices: ['editor', 'writer', 'writer'],
    });
    expect(await importSkill({ source, skill: 'gone', scope: 'global' })).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(existsSync(join(home, '.agents/skills'))).toBe(false);
    expect(await importSkill({ source, skill: 'writer', scope: 'global' })).toMatchObject({
      ok: true,
      name: 'writer',
    });
    const unreachable = await importSkill({
      source: 'https://github.com/acme/missing',
      scope: 'global',
    });
    expect(unreachable).toMatchObject({ ok: false, status: 400 });
    expect(unreachable).not.toHaveProperty('choices');
  });

  test('shows the violated metadata rule when a machine skill bundle is rejected', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-global-import-test-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const endpoint = serveDeviceSkillsFrom(home);

    expect(
      await importSkill({
        source: 'upload:pdf',
        skill: 'pdf',
        scope: 'global',
        files: [
          {
            path: 'SKILL.md',
            text: '---\nname: pdf\ndescription: Reads PDFs.\nmetadata:\n  pages: [1]\n---\n# PDF\n',
          },
        ],
      }),
    ).toEqual({
      ok: false,
      error: 'Invalid skill bundle: metadata must map text keys to text values',
      status: 400,
    });
    expect(endpoint.skillRequests).toEqual(['POST /v1/local/device/skills/import']);
  });

  test('reads the rule an earlier server names in its old spelling', async () => {
    serveBrain().answer('brains.skills.import', () =>
      refuse('BAD_REQUEST', 'Invalid skill bundle. metadata-invalid'),
    );

    expect(await importSkill({ source: 'upload:pdf', skill: 'pdf', scope: 'project' })).toEqual({
      ok: false,
      error: 'Invalid skill bundle: metadata must map text keys to text values',
      status: 400,
    });
  });
});

describe('uploadSkill', () => {
  const picked = (path: string, body: string) => {
    const file = new File([body], path.split('/').at(-1) ?? path);
    Object.defineProperty(file, 'webkitRelativePath', { value: path });
    return file;
  };
  const SKILL = '---\nname: notes-skill\ndescription: Notes.\n---\n# Notes\n';

  test('sends a brain upload to the import route as an inline bundle, not as multipart', async () => {
    const brain = serveBrain();
    brain.answer('brains.skills.import', () => ({
      ...brainSkill('notes-skill'),
      outcome: 'created',
    }));

    expect(
      await uploadSkill(
        [
          picked('notes-skill/SKILL.md', SKILL),
          picked('notes-skill/references/guide.md', '# Guide\n'),
        ],
        'project',
      ),
    ).toMatchObject({ ok: true, name: 'notes-skill', alreadyImported: false });
    expect(brain.requests).toMatchObject([{ operation: 'brains.skills.import' }]);
    expect(brain.requests[0]?.body).toEqual({
      source: 'upload:notes-skill',
      skill: 'notes-skill',
      files: [
        { path: 'SKILL.md', text: SKILL },
        { path: 'references/guide.md', text: '# Guide\n' },
      ],
    });
  });

  test('refuses an upload with no SKILL.md before any request', async () => {
    const brain = serveBrain();
    expect(await uploadSkill([picked('notes/readme.md', 'x')], 'project')).toEqual({
      ok: false,
      error: 'No SKILL.md found in the upload.',
    });
    expect(brain.requests).toEqual([]);
  });

  test('answers with the read failure when a picked file changed on disk', async () => {
    const brain = serveBrain();
    await withTempDir('skill-upload-', async (dir) => {
      const path = join(dir, 'SKILL.md');
      await writeFile(path, SKILL);
      const file = new File([await openAsBlob(path)], 'SKILL.md');
      Object.defineProperty(file, 'webkitRelativePath', { value: 'notes-skill/SKILL.md' });
      await writeFile(path, `${SKILL}Edited after the pick.\n`);
      const unreadable = await file.arrayBuffer().catch((error: Error) => error.message);

      expect(await uploadSkill([file], 'project')).toEqual({ ok: false, error: unreadable });
    });
    expect(brain.requests).toEqual([]);
  });
});
