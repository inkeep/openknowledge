import type { SkillSearchResult, SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { hideDeviceSkills, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

let listed: readonly SkillsListEntry[] = [];
vi.mock('@/hooks/use-skills', async () => ({
  ...(await vi.importActual<typeof import('@/hooks/use-skills')>('@/hooks/use-skills')),
  useSkills: () => ({ status: 'ready', data: listed }),
}));

const openTarget = vi.fn();
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTarget }),
}));

const { SkillDirectoryGrid } = await import('./SkillDirectoryGrid');

const SOURCE = 'acme/skills';
const RESULT: SkillSearchResult = {
  id: `${SOURCE}/grill-me`,
  name: 'grill-me',
  source: SOURCE,
  description: 'Ask hard questions.',
  installs: 10,
  publisher: null,
};

function added(scope: 'project' | 'global'): SkillsListEntry {
  return {
    name: 'grill-me',
    scope,
    path:
      scope === 'project'
        ? '.agents/skills/grill-me/SKILL.md'
        : '~/.agents/skills/grill-me/SKILL.md',
    installed: true,
    hosts: ['agents'],
    origin: { source: SOURCE },
  } as SkillsListEntry;
}

function renderGrid() {
  render(<SkillDirectoryGrid results={[RESULT]} loadingLabel="Loading" scope="project" />);
}

function card(): HTMLElement {
  const view = screen.getByRole('button', { name: 'View grill-me' });
  return view.closest('li') ?? view;
}

beforeEach(() => {
  listed = [];
  openTarget.mockClear();
  window.history.replaceState(null, '', '/');
  setBrainRuntime(true);
  serveDeviceSkills();
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  setBrainRuntime(false);
});

describe('an Explore result that is already added', () => {
  test('a result added to both scopes reads Added and names each', () => {
    listed = [added('project'), added('global')];
    renderGrid();

    const badge = within(card()).getByText('Added');
    expect(within(badge).getByRole('img', { name: 'Brain' })).toBeVisible();
    expect(within(badge).getByRole('img', { name: 'Global' })).toBeVisible();
  });

  test('a result added only to Global still opens its preview', async () => {
    listed = [added('global')];
    renderGrid();
    const badge = within(card()).getByText('Added');
    expect(within(badge).getByRole('img', { name: 'Global' })).toBeVisible();
    expect(within(badge).queryByRole('img', { name: 'Brain' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'View grill-me' }));

    expect(window.location.hash).toContain('__skill-preview__/explore');
    expect(openTarget).not.toHaveBeenCalled();
  });

  test('a result added to every scope this computer offers opens the added skill', async () => {
    listed = [added('project'), added('global')];
    renderGrid();

    await userEvent.click(screen.getByRole('button', { name: 'View grill-me' }));

    expect(openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ documentPath: '.agents/skills/grill-me/SKILL.md' }),
      expect.anything(),
    );
  });

  test('where Global skills are hidden, a result added to the brain opens the added skill', async () => {
    hideDeviceSkills();
    listed = [added('project')];
    renderGrid();

    const badge = within(card()).getByText('Added');
    expect(within(badge).getByRole('img', { name: 'Brain' })).toBeVisible();
    expect(within(badge).queryByRole('img', { name: 'Global' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'View grill-me' }));

    expect(openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ documentPath: '.agents/skills/grill-me/SKILL.md' }),
      expect.anything(),
    );
  });

  test('a result not added anywhere shows no Added badge', () => {
    renderGrid();

    expect(screen.getByRole('button', { name: 'View grill-me' })).toBeVisible();
    expect(screen.queryByText('Added')).toBeNull();
  });
});
