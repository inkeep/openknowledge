import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { act, cleanup } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { useSyncExternalStore } from 'react';
import { afterAll, afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { pressPointerOn } from '../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildSkillHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    getCommittedWorkspace: createEmptyEditorWorkspace,
    remapTabIds: () => {},
  }),
}));

const { SkillsTree } = await import('./SkillsTree');
type SkillActions = import('./skill-actions').SkillActions;

const stylesheet = document.createElement('style');

beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

afterEach(() => cleanup());

function skill(name: string): SkillsListEntry {
  return {
    name,
    scope: 'project',
    path: `.claude/skills/${name}/SKILL.md`,
    installed: true,
    hosts: ['claude'],
  };
}

function skillRow(name: string) {
  return page.getByRole('treeitem', { name, exact: true });
}

function renderSkills(initial: string[]) {
  let names = initial;
  const listeners = new Set<() => void>();
  const onOpenSkillMd = vi.fn<(entry: SkillsListEntry) => void>();
  function ListedSkills() {
    const shown = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      () => names,
    );
    return (
      <div className="h-96 w-80">
        <SkillsTree
          paths={shown.map((name) => `PROJECT/${name}/SKILL.md`)}
          activePath={undefined}
          initialExpandedPaths={['PROJECT/']}
          onExpandedChange={() => {}}
          sort={(left, right) => left.path.localeCompare(right.path)}
          skillByPrefix={new Map(shown.map((name) => [`PROJECT/${name}`, skill(name)]))}
          detectedByPrefix={new Map()}
          groupByPrefix={new Map()}
          labelToScope={new Map([['PROJECT', 'project']])}
          scopeDescription={{ global: 'Global', project: 'Project' }}
          existingNames={{ global: new Set(), project: new Set(shown) }}
          actions={{} as SkillActions}
          onOpenSkillMd={onOpenSkillMd}
          onOpenFile={() => {}}
          onOpenDetected={() => {}}
          onOpenManaged={() => {}}
          onNewSkill={() => {}}
          onAddSkill={() => {}}
        />
      </div>
    );
  }
  renderWithI18n(<ListedSkills />);
  return {
    openedSkills: () => onOpenSkillMd.mock.calls.map(([{ name }]) => name),
    list: (next: string[]) =>
      act(() => {
        names = next;
        for (const listener of listeners) listener();
      }),
  };
}

function focusSkillRow(name: string) {
  const element = skillRow(name).element();
  if (element instanceof HTMLElement) element.focus();
}

const CONTROL_OR_META = isMacOS() ? 4 : 2;
const SELECTION_IGNORED_AFTER_MODIFIER_PRESS_MS = 50;

test.each([
  { press: 'press', modifiers: 0 },
  { press: 'press with Ctrl or Cmd held', modifiers: CONTROL_OR_META },
])(
  'a $press on a skill whose row shows another skill by its release opens neither, and the next key press or click opens the skill it points at',
  async ({ modifiers }) => {
    const { list, openedSkills } = renderSkills(['deploy', 'review']);
    await expect.element(skillRow('review')).toBeVisible();
    const { top } = skillRow('review').element().getBoundingClientRect();

    const release = await pressPointerOn(skillRow('review').element(), 'left', modifiers);
    list(['deploy', 'publish', 'review']);
    await expect.element(skillRow('publish')).toBeVisible();
    expect(skillRow('publish').element().getBoundingClientRect().top).toBe(top);
    await release();
    expect(openedSkills()).toEqual([]);
    const releasedAt = performance.now();
    await expect
      .poll(() => performance.now() - releasedAt)
      .toBeGreaterThan(SELECTION_IGNORED_AFTER_MODIFIER_PRESS_MS);

    focusSkillRow('deploy');
    await userEvent.keyboard('{Enter}');
    await expect.poll(openedSkills).toEqual(['deploy']);
    await (await pressPointerOn(skillRow('review').element()))();
    await expect.poll(openedSkills).toEqual(['deploy', 'review']);
    focusSkillRow('publish');
    await userEvent.keyboard('{Enter}');
    await expect.poll(openedSkills).toEqual(['deploy', 'review', 'publish']);
  },
);

test('a held Space on a skill that is gone by the time it comes up does not open the skill that took its row', async () => {
  const { list, openedSkills } = renderSkills(['deploy', 'publish', 'review']);
  await expect.element(skillRow('deploy')).toBeVisible();
  onTestFinished(() => userEvent.keyboard('[/Space]'));

  focusSkillRow('deploy');
  await userEvent.keyboard('[Space>]');
  list(['publish', 'review']);
  await expect.element(skillRow('deploy')).not.toBeInTheDocument();
  await userEvent.keyboard('[/Space]');
  focusSkillRow('review');
  await userEvent.keyboard('[Space]');

  await expect.poll(openedSkills).toEqual(['review']);
});
