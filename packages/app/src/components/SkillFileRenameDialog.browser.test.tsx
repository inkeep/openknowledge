import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillFileRenameDialog } from './SkillFileRenameDialog';

const { renameSkillFile } = vi.hoisted(() => ({
  renameSkillFile: vi.fn<typeof import('@/lib/skills-api').renameSkillFile>(),
}));
vi.mock('@/lib/skills-api', () => ({ renameSkillFile }));
vi.mock('@/components/ManagedArtifactProperties', () => ({
  useManagedArtifactRetarget: () => () => {},
  useSkillFileTabRetarget: () => () => {},
}));

afterEach(() => {
  cleanup();
  renameSkillFile.mockReset();
});

test('a path the skill cannot hold is explained on the field, and any other folder is accepted without a final dot', async () => {
  renameSkillFile.mockResolvedValue({
    ok: true,
    from: 'references/notes.md',
    to: 'guides/notes.md',
  });
  const onOpenChange = vi.fn();
  renderWithI18n(
    <SkillFileRenameDialog
      target={{
        skill: {
          scope: 'global',
          name: 'demo',
          path: '.agents/skills/demo/SKILL.md',
          hosts: ['agents', 'cursor'],
          installed: true,
        },
        filePath: 'references/notes.md',
        host: 'cursor',
      }}
      onOpenChange={onOpenChange}
    />,
  );
  const path = screen.getByRole('textbox', { name: 'Path' });
  expect(path).not.toHaveAccessibleDescription();
  expect(screen.getByRole('dialog', { name: 'Rename file' })).toHaveAccessibleDescription(
    /any folder works/,
  );

  const status = screen.getByRole('status');
  expect(status).toBeEmptyDOMElement();
  await userEvent.fill(path, '../notes.md');
  await expect
    .element(status)
    .toHaveTextContent(
      'Use a relative path inside the skill (no .., no spaces; SKILL.md is managed).',
    );
  expect(path).toBeInvalid();
  expect(path).toHaveAccessibleDescription(/Use a relative path inside the skill/);

  await userEvent.fill(path, 'guides/...');
  expect(path).toBeInvalid();
  expect(screen.getByRole('button', { name: 'Rename' })).toBeDisabled();

  await userEvent.fill(path, 'guides/notes.md.');
  expect(path).toBeValid();
  expect(path).not.toHaveAccessibleDescription();
  await userEvent.click(screen.getByRole('button', { name: 'Rename' }));

  await expect.poll(() => onOpenChange.mock.calls).toEqual([[false]]);
  expect(renameSkillFile.mock.lastCall?.[0]).toMatchObject({
    host: 'cursor',
    to: 'guides/notes.md',
  });
});
