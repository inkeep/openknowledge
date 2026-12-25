import { mkdtempSync, openAsBlob, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainSkill, refuse, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { withTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import { serveDeviceSkillsFrom } from './device-skills-home.test-helper';
import { importSkill, uploadSkill } from './skills-api';

vi.mock('@/lib/documents-events', () => ({ emitSkillsChanged: () => {} }));

describe('importSkill', () => {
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
