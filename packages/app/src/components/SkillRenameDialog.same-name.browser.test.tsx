import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  type BrainStandIn,
  brainSkill,
  STAND_IN_FOLDER_ID,
  serveBrain,
} from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const documentState = vi.hoisted(() => ({
  openTabs: [] as string[],
  activePath: null as string | null,
  openTarget: (() => {}) as (...args: unknown[]) => void,
  remapTabIds: (() => {}) as (map: (tabId: string) => string) => void,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () =>
    new Proxy(documentState, {
      get: (target, key) => (key in target ? Reflect.get(target, key) : vi.fn()),
    }),
}));

const { SkillRenameDialog } = await import('./SkillRenameDialog');
const { skillFileTabId } = await import('@/editor/editor-tabs');
const { SkillFileRenameDialog } = await import('./SkillFileRenameDialog');

let brain: BrainStandIn;

beforeEach(() => {
  documentState.openTabs = [];
  documentState.activePath = null;
  documentState.openTarget = vi.fn();
  documentState.remapTabIds = vi.fn();
  brain = serveBrain();
  brain.answerSkills([
    brainSkill('alpha', {
      forks: [{ host: 'claude', path: '.claude/skills/alpha/SKILL.md', description: null }],
    }),
  ]);
  brain.answer('brains.skills.rename', () =>
    brainSkill('beta', { path: '.claude/skills/beta/SKILL.md', hosts: ['claude'] }),
  );
});

afterEach(cleanup);

const claudeCopy: SkillsListEntry = {
  name: 'alpha',
  scope: 'project',
  path: '.claude/skills/alpha/SKILL.md',
  installed: true,
  hosts: ['claude'],
  conflictHosts: ['agents'],
  description: 'The .claude one.',
};

test('Rename on the .claude one of two same-named skills sends its folder', async () => {
  render(<SkillRenameDialog skill={claudeCopy} existingNames={new Set()} onOpenChange={vi.fn()} />);

  const input = await screen.findByRole('textbox');
  await userEvent.clear(input);
  await userEvent.type(input, 'beta');
  await userEvent.click(screen.getByRole('button', { name: 'Rename' }));

  await waitFor(() =>
    expect(brain.sent('brains.skills.rename').map(({ body }) => body)).toEqual([
      { toName: 'beta', folderId: STAND_IN_FOLDER_ID },
    ]),
  );
  expect(brain.sent('brains.folders.lookup')[0]?.url.searchParams.get('path')).toBe(
    '.claude/skills/alpha',
  );
});

test('a name a skill cannot have is explained on the field', async () => {
  render(<SkillRenameDialog skill={claudeCopy} existingNames={new Set()} onOpenChange={vi.fn()} />);

  const input = await screen.findByRole('textbox');
  const status = screen.getByRole('status');
  expect(status).toBeEmptyDOMElement();
  await userEvent.fill(input, 'Beta');

  await expect.element(status).toHaveTextContent('Use lowercase letters, digits, and - only.');
  expect(input).toHaveAccessibleDescription('Use lowercase letters, digits, and - only.');
  expect(input).toBeInvalid();
});

test('renaming a file in the .claude one of two same-named skills never renames the .agents one', async () => {
  render(
    <>
      <SkillFileRenameDialog
        target={{ skill: claudeCopy, filePath: 'references/notes.md' }}
        onOpenChange={vi.fn()}
      />
      <BaseToaster />
    </>,
  );

  const input = await screen.findByRole('textbox');
  await userEvent.clear(input);
  await userEvent.type(input, 'references/renamed.md');
  await userEvent.click(screen.getByRole('button', { name: 'Rename' }));

  await screen.findByRole('dialog', {
    name: /This skill has a different copy in \.agents\/skills\. Rename or delete that copy first\./,
  });
  expect(brain.sent('brains.documents.move')).toEqual([]);
});

test("renaming the .claude one of two same-named skills leaves the .agents one's tabs alone", async () => {
  const agentsFile = skillFileTabId({
    scope: 'project',
    name: 'alpha',
    path: 'references/notes.md',
    host: 'agents',
  });
  const claudeFile = skillFileTabId({
    scope: 'project',
    name: 'alpha',
    path: 'references/notes.md',
    host: 'claude',
  });
  documentState.activePath = '.agents/skills/alpha/SKILL';
  documentState.openTabs = ['.agents/skills/alpha/SKILL', agentsFile, claudeFile];
  const remaps: ((tabId: string) => string)[] = [];
  documentState.remapTabIds = (map) => {
    remaps.push(map);
  };
  render(<SkillRenameDialog skill={claudeCopy} existingNames={new Set()} onOpenChange={vi.fn()} />);

  const input = await screen.findByRole('textbox');
  await userEvent.clear(input);
  await userEvent.type(input, 'beta');
  await userEvent.click(screen.getByRole('button', { name: 'Rename' }));

  await waitFor(() => expect(remaps).toHaveLength(1));
  expect(documentState.openTarget).not.toHaveBeenCalled();
  expect(remaps[0]?.(agentsFile)).toBe(agentsFile);
  expect(remaps[0]?.(claudeFile)).toBe(
    skillFileTabId({ scope: 'project', name: 'beta', path: 'references/notes.md', host: 'claude' }),
  );
});
