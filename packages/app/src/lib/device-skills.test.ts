import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, test } from 'vitest';
import { readSkillList } from './data/skill-lists';
import { deviceSkill, hideDeviceSkills, serveDeviceSkills } from './device-skills.test-helper';
import { writeSkillFile } from './skills-api';

test('a window with no local endpoint is told Global skills are unavailable and sends nothing', async () => {
  hideDeviceSkills();
  await expect(readSkillList('global')).rejects.toThrow(
    'This action is unavailable on this server',
  );
});

test('the Global list reads the device route and answers Global rows', async () => {
  const endpoint = serveDeviceSkills([deviceSkill('pdf', { symlinkedHosts: ['claude'] })]);
  expect(await readSkillList('global')).toMatchObject({
    skills: [{ scope: 'global', name: 'pdf', path: '.agents/skills/pdf/SKILL.md' }],
  });
  expect(endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
    'GET /v1/local/device/skills',
  ]);
});

test('a file save sends the etag of the text the edit started from, and a file changed since is refused with nothing written', async () => {
  const endpoint = serveDeviceSkills();
  const saves: unknown[] = [];
  endpoint.answerLocal('device.skills.files.get', () => ({
    path: 'guide.md',
    text: '# Old\n',
    etag: '"sha256-old"',
  }));
  endpoint.answerLocal('device.skills.files.replace', async (request) => {
    saves.push(await request.json());
    const refusal = publicApiErrorEnvelope(
      'PRECONDITION_FAILED',
      'The file changed since it was read, so nothing was written.',
      undefined,
      { etag: '"sha256-new"' },
    );
    return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
  });
  const save = (base: string) =>
    writeSkillFile({
      scope: 'global',
      name: 'pdf',
      host: undefined,
      path: 'guide.md',
      content: '# Mine\n',
      base,
    });

  expect(await save('# Older\n')).toMatchObject({ ok: false, conflict: true });
  expect(saves).toEqual([]);

  expect(await save('# Old\n')).toMatchObject({ ok: false, conflict: true });
  expect(saves).toEqual([{ text: '# Mine\n', ifMatch: '"sha256-old"' }]);
});
