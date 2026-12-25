import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  brainSkill,
  refuse,
  serveBrain,
  settleRequests,
} from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillFileViewer } from './SkillFileViewer';

beforeEach(() => setBrainRuntime(true));
afterEach(() => {
  cleanup();
  setBrainRuntime(false);
});

test('a file opened from one of two different copies of a skill shows the text of that copy', async () => {
  const brain = serveBrain([
    brainSkill('demo', {
      forks: [
        { host: 'claude', path: '.claude/skills/demo/SKILL.md', description: null, folderId: null },
      ],
    }),
  ]);
  brain.answer('brains.documents.content.lookup', (request) => ({
    document: {} as never,
    content: `text of ${new URL(request.url).searchParams.get('path')}`,
    etag: 'e',
  }));

  renderWithI18n(
    <SkillFileViewer scope="project" name="demo" path="references/run.md" host="claude" />,
  );

  await waitFor(() =>
    expect(document.body.textContent).toContain('text of .claude/skills/demo/references/run.md'),
  );
});

const GUIDE_LINKS =
  'Read [the guide](references/guide.md), then `references/steps.md` and `scripts/run.sh`.\n';

function serveCopies(fields: Parameters<typeof deviceSkill>[1]) {
  const skill = deviceSkill('demo', fields);
  const endpoint = serveDeviceSkills([skill]);
  endpoint.answerLocal('device.skills.files.get', (request) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    return { path, text: `listed ${path}`, etag: '"sha256-listed"' };
  });
  endpoint.answerLocal('device.skills.get', (request) =>
    new URL(request.url).searchParams.has('host')
      ? { ...skill, hosts: ['codex', 'cursor'], path: '.cursor/skills/demo/SKILL.md' }
      : skill,
  );
  endpoint.answerLocal('device.detectedSkills.files.get', (request) => {
    const query = new URL(request.url).searchParams;
    const path = query.get('path') ?? '';
    return {
      path,
      text: `${query.get('skillPath')} ${path}\n\n${GUIDE_LINKS}`,
      etag: '"sha256-codex"',
    };
  });
  return endpoint;
}

const CODEX_FORK = { host: 'codex', path: '.codex/skills/demo/SKILL.md', description: null };
const editButton = page.getByRole('button', { name: 'Edit' });
const saveButton = page.getByRole('button', { name: 'Save' });

test.each([
  {
    copy: 'a differing copy',
    path: 'SKILL.md',
    host: 'codex',
    bar: 'This is a preview of demo, detected in Codex at the Global level.',
  },
  {
    copy: 'a differing copy',
    path: 'scripts/run.sh',
    host: 'codex',
    bar: 'This is a preview of demo, detected in Codex at the Global level.',
  },
  {
    copy: 'a differing copy that the list names after another tool',
    path: 'scripts/run.sh',
    host: 'cursor',
    bar: 'Read-only file in the demo skill',
  },
])(
  '$path of $copy, opened for $host, shows its own text, with nothing to edit or save',
  async (row) => {
    serveCopies({ forks: [CODEX_FORK] });

    renderWithI18n(<SkillFileViewer scope="global" name="demo" path={row.path} host={row.host} />);

    await waitFor(() =>
      expect(document.body.textContent).toContain(`${CODEX_FORK.path} ${row.path}`),
    );
    await expect.element(page.getByText(row.bar)).toBeVisible();
    expect(editButton.query()).toBeNull();
    expect(saveButton.query()).toBeNull();
  },
);

test('a link in a differing copy leads to the file of that copy', async () => {
  serveBrain();
  serveCopies({ forks: [CODEX_FORK] });
  onTestFinished(() => {
    window.location.hash = '';
  });
  renderWithI18n(<SkillFileViewer scope="global" name="demo" path="SKILL.md" host="codex" />);

  await page.getByText('references/steps.md').click();
  await expect
    .poll(() => window.location.hash)
    .toBe('#/__skill__/global/demo%40codex/references/steps.md');

  await page.getByText('scripts/run.sh').click();
  await expect.poll(() => window.location.hash).toContain('/demo%3Acodex/scripts/run.sh');

  await page.getByText('the guide').click();
  await expect.poll(() => window.location.hash).toContain('demo%40codex/references/guide.md');
});

test('while the list of skills cannot be read, a tab that names a copy shows it once, with nothing to edit', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serveBrain();
  const endpoint = serveCopies({ forks: [CODEX_FORK] });
  let lists = 0;
  endpoint.answerLocal('device.skills.list', () => {
    lists += 1;
    return refuse('INTERNAL_SERVER_ERROR', 'Unreadable.');
  });

  renderWithI18n(<SkillFileViewer scope="global" name="demo" path="SKILL.md" host="codex" />);
  const text = page.getByText(`${CODEX_FORK.path} SKILL.md`);
  await expect.element(text).toBeVisible();
  const shown = text.element();
  await settleRequests();

  expect(lists).toBe(2);
  expect(shown.isConnected).toBe(true);
  expect(editButton.query()).toBeNull();
});
