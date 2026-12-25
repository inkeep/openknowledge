import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { brainSkill, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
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
