import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { I18nProvider } from '@lingui/react';
import { useQuery } from '@tanstack/react-query';
import { act, cleanup, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { globalSkillsReadOptions } from '@/lib/data/skill-lists';
import { deviceSkill, hideDeviceSkills, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { i18n } from '@/lib/i18n';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { globalSkillCopy } from '@/lib/skill-scope';
import { toast } from '@/lib/toast';
import { serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type SkillActions, SkillFileContextMenuItems, useSkillActions } from './skill-actions';
import { Button } from './ui/base-button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from './ui/base-dropdown-menu';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTabs: [], closeTabs: () => {}, remapTabIds: () => {} }),
}));
const openSkill = vi.fn();
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => openSkill }));

afterEach(() => {
  toast.clearAll();
  cleanup();
  openSkill.mockReset();
  setBrainRuntime(false);
});

const skill = {
  scope: 'global',
  name: 'pdf',
  path: '.claude/skills/pdf/SKILL.md',
  installed: true,
  hosts: ['claude'],
} as SkillsListEntry;

function FileTabMenu() {
  const actions = useSkillActions();
  const { data } = useQuery(globalSkillsReadOptions(), queryClient);
  const listed = globalSkillCopy(data?.skills ?? [], { name: 'pdf', host: 'cursor' });
  if (listed === undefined) return null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button />}>Actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <SkillFileContextMenuItems
            skill={listed}
            filePath="references/guide.md"
            host="cursor"
            actions={actions}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      {actions.dialogs}
      <BaseToaster />
    </>
  );
}

async function menu() {
  const actions = {
    requestFileRename: vi.fn(),
    requestFileDelete: vi.fn(),
  } as unknown as SkillActions;
  renderWithI18n(
    <DropdownMenu open>
      <DropdownMenuTrigger render={<Button />}>Actions</DropdownMenuTrigger>
      <DropdownMenuContent>
        <SkillFileContextMenuItems skill={skill} filePath="references/guide.md" actions={actions} />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await screen.findByRole('menu');
}

test('a machine skill file menu offers Rename beside the other file actions', async () => {
  setBrainRuntime(true);
  serveDeviceSkills();
  await menu();
  expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeTruthy();
});

test.each([
  {
    item: 'Rename',
    confirm: async () => {
      await userEvent.fill(screen.getByRole('textbox', { name: 'Path' }), 'references/new.md');
      await userEvent.click(screen.getByRole('button', { name: 'Rename' }));
    },
    notice:
      "Rename failed: Another copy of this skill is in use now, so this one can't be changed here. Choose Resolve in the menu of the read-only copy to pick one.",
  },
  {
    item: 'Delete',
    confirm: () => userEvent.click(screen.getByRole('button', { name: 'Delete' })),
    notice:
      "Couldn't delete file: Another copy of this skill is in use now, so this one can't be changed here. Choose Resolve in the menu of the read-only copy to pick one.",
  },
])(
  '$item from the tab of a tool whose copy is no longer the listed one is refused with where to settle it, sends no change and leaves Resolve in the menu',
  async ({ item, confirm, notice }) => {
    serveBrain();
    let held = deviceSkill('pdf', { path: skill.path, hosts: ['claude', 'cursor'] });
    const endpoint = serveDeviceSkills();
    endpoint.answerLocal('device.skills.list', () => ({
      items: [held],
      nextCursor: null,
      etag: null,
      hostAliases: {},
    }));
    endpoint.answerLocal('device.skills.get', () => held);
    renderWithI18n(<FileTabMenu />);
    await userEvent.click(await screen.findByRole('button', { name: 'Actions' }));
    held = {
      ...held,
      hosts: ['claude'],
      forks: ['cursor', 'codex'].map((host) => ({
        host,
        path: `.${host}/skills/pdf/SKILL.md`,
        description: null,
      })),
    };
    await userEvent.click(await screen.findByRole('menuitem', { name: item }));
    await confirm();

    await expect.poll(shownNotices).toEqual([{ type: 'error', title: notice, description: null }]);
    expect(endpoint.requests.filter(({ method }) => method !== 'GET')).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Actions' }));
    await expect.element(page.getByRole('menuitem', { name: 'Resolve' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: item })).toBeNull();
  },
);

test('a duplicated Global skill opens by the path it was made at', async () => {
  serveBrain();
  serveDeviceSkills().answerLocal('device.skills.duplicate', () => deviceSkill('pdf-copy'));
  const { result } = renderHook(() => useSkillActions(), {
    wrapper: ({ children }) => <I18nProvider i18n={i18n}>{children}</I18nProvider>,
  });
  await act(() => result.current.duplicate(skill, new Set(['pdf'])));

  expect(openSkill.mock.calls).toEqual([
    ['global', 'pdf-copy', { path: '.agents/skills/pdf-copy/SKILL.md' }],
  ]);
});

test('a global skill file menu hides Rename where this machine’s skills cannot be reached', async () => {
  setBrainRuntime(true);
  hideDeviceSkills();
  await menu();
  expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull();
  expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeTruthy();
});

test('a folder brain global skill file retains Rename in the desktop app', async () => {
  setBrainRuntime(false);
  serveDeviceSkills();
  await menu();
  expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeTruthy();
});
