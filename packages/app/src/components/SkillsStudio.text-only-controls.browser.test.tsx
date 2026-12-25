import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { hideDeviceSkills, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ImportSkillDialog } from './ImportSkillDialog';
import { SkillLevelSelect } from './SkillLevelSelect';

vi.mock('@/hooks/use-skill-directory', () => ({
  useSkillDirectory: () => ({ addedScopes: () => [], openResult: () => {} }),
}));

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  setBrainRuntime(false);
});

describe.each([
  ['the desktop app', true],
  ['a browser', false],
] as const)('Skills Studio machine controls on a store project in %s', (_window, machine) => {
  beforeEach(() => {
    setBrainRuntime(true);
    if (machine) serveDeviceSkills();
    else hideDeviceSkills();
  });

  test(`the project or machine scope choice is ${machine ? 'offered' : 'not offered'}`, () => {
    renderWithI18n(<SkillLevelSelect value="project" onRequestMove={() => {}} />);
    expect(screen.queryByTestId('skill-level-select') !== null).toBe(machine);
  });

  test(`the add-skill dialog asked to open on Upload ${machine ? 'opens there' : 'opens on Explore and never mentions it'}`, () => {
    renderWithI18n(
      <ImportSkillDialog
        defaultScope="global"
        defaultTab="upload"
        open
        onOpenChange={() => {}}
        onImported={() => {}}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Add skill' });
    expect(screen.queryByRole('tab', { name: 'Upload' }) !== null).toBe(machine);
    expect(screen.queryByTestId('skill-import-disclosure') !== null).toBe(machine);
    expect(screen.getByRole('tab', { name: 'Explore', selected: !machine })).toBeVisible();
    if (machine) {
      expect(dialog).toMatchTextContent('Browse or upload a skill for this brain.');
    } else {
      expect(dialog).not.toMatchTextContent(/upload/i);
      expect(screen.getByLabelText('Search skills')).toBeVisible();
    }
  });
});
