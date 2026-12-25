import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { skillFileTabId } from '@/editor/editor-tabs';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { publishStudioPaths } from '@/lib/studio-doc-views';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const SKILL_DOC = '.agents/skills/ask-matt/SKILL.md';
const REFERENCE_DOC = '.agents/skills/ask-matt/references/notes.md';
const SKILL = {
  scope: 'project',
  name: 'ask-matt',
  path: '.agents/skills/ask-matt/SKILL.md',
  hosts: ['agents'],
  installed: true,
  managed: false,
};

const rig = vi.hoisted(() => ({
  tabs: [] as string[],
  managed: false,
  globalSkills: [] as object[],
}));

vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/handbook', pathSeparator: '/' }),
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
}));
vi.mock('@/components/handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  buildBrainScopedHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: vi.fn() }),
}));
vi.mock('@/hooks/use-skills', () => ({
  useSkills: () => ({
    status: 'ready',
    data: [{ ...SKILL, managed: rig.managed }, ...rig.globalSkills],
  }),
}));
vi.mock('@/hooks/use-conflicts', () => ({ useDocConflict: () => null }));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({ pageMeta: new Map(), pages: new Set([SKILL_DOC, REFERENCE_DOC]) }),
}));
vi.mock('@/components/skill-actions', () => ({
  SkillContextMenuItems: ({ skill }: { skill: { name: string } }) => (
    <div role="menuitem" tabIndex={-1}>
      Delete skill {skill.name}
    </div>
  ),
  SkillFileContextMenuItems: ({
    filePath,
    host,
    skill,
  }: {
    filePath: string;
    host?: string;
    skill: { path: string };
  }) => (
    <div role="menuitem" tabIndex={-1}>
      {['Rename skill file', filePath, 'of', skill.path, ...(host ? ['as', host] : [])].join(' ')}
    </div>
  ),
  useSkillActions: () => ({ dialogs: null }),
}));
vi.mock('@/editor/DocumentContext', () => {
  const noop = () => {};
  const pane = () => ({
    id: 'pane-a',
    openTabs: rig.tabs,
    pinnedTabIds: [],
    previewTabId: null,
    activeTabId: rig.tabs[0] ?? null,
    newTabIds: [],
    activeNewTabId: null,
    activeTarget: null,
    size: 100,
  });
  return {
    isBlobRunnerNewTabId: () => false,
    useDocumentContext: () => ({
      activePath: rig.tabs[0] ?? null,
      activeTabId: rig.tabs[0] ?? null,
      openTabs: rig.tabs,
      visibleTabIds: rig.tabs,
      visibleTabIdsByPane: new Map([['pane-a', rig.tabs]]),
      focusedPaneId: 'pane-a',
      panes: [pane()],
      pinnedTabIds: [],
      newTabIds: [],
      activateTabInPane: noop,
      activateNewTabInPane: noop,
      closeNewTabInPane: noop,
      closeTabInPane: noop,
      closeTabsInPane: noop,
      moveTabToNewPane: () => null,
      openNewTabInPane: noop,
      pinTabInPane: noop,
      promoteTabInPane: noop,
      unpinTabInPane: noop,
      reopenClosedTab: noop,
      reorderTabs: noop,
    }),
  };
});

const { EditorTabs } = await import('./EditorTabs');

beforeEach(() => {
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
});

afterEach(() => {
  cleanup();
  publishStudioPaths(new Set());
  setBrowserBrainId(null);
  rig.managed = false;
  rig.globalSkills = [];
});

async function openTabMenu(tabs: string[], tabName: string) {
  rig.tabs = tabs;
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  renderWithI18n(<EditorTabs paneId="pane-a" />);
  const tab = screen
    .getAllByRole('button', { name: tabName })
    .find((element) => element.tagName === 'BUTTON' && !element.hasAttribute('data-sortable-id'));
  if (tab === undefined) throw new Error(`no tab named ${tabName}`);
  await userEvent.click(tab, { button: 'right' });
  return screen.findByRole('menu');
}

const FILE_ACTIONS = [/^Duplicate/, /^Rename/, /^(Delete|Move to trash)$/, /^Copy link$/];

describe("a skill's SKILL.md tab", () => {
  test('in the Studio view is labelled with the skill and offers the skill menu', async () => {
    publishStudioPaths(new Set([SKILL_DOC]));

    const menu = await openTabMenu([SKILL_DOC], 'ask-matt');

    expect(within(menu).getByRole('menuitem', { name: 'Delete skill ask-matt' })).toBeTruthy();
    for (const name of FILE_ACTIONS)
      expect(within(menu).queryByRole('menuitem', { name })).toBeNull();
  });

  test('in the Studio view of a skill OpenKnowledge manages offers no skill menu', async () => {
    rig.managed = true;
    publishStudioPaths(new Set([SKILL_DOC]));

    const menu = await openTabMenu([SKILL_DOC], 'ask-matt');

    expect(within(menu).getAllByRole('menuitem', { name: /^Close/ }).length).toBeGreaterThan(0);
    expect(within(menu).queryByRole('menuitem', { name: 'Delete skill ask-matt' })).toBeNull();
  });

  test('in the plain view is labelled as the file and offers every file action', async () => {
    const menu = await openTabMenu([SKILL_DOC], '.agents/skills/ask-matt/SKILL.md');

    for (const name of FILE_ACTIONS)
      expect(await within(menu).findByRole('menuitem', { name })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: 'Delete skill ask-matt' })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: 'Open in New Window' })).toBeNull();
  });
});

describe("a skill's reference file tab", () => {
  test('offers every file action', async () => {
    const menu = await openTabMenu([REFERENCE_DOC], '.agents/skills/ask-matt/references/notes.md');

    for (const name of FILE_ACTIONS)
      expect(await within(menu).findByRole('menuitem', { name })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /^Rename skill file/ })).toBeNull();
  });

  test('of a global skill acts on the copy its host owns, and offers no file action while two copies fit', async () => {
    const copy = (host: string, ...alike: string[]) => ({
      scope: 'global',
      name: 'release',
      path: `.${host}/skills/release/SKILL.md`,
      hosts: [host, ...alike],
      managed: false,
    });
    const file = { scope: 'global', name: 'release', path: 'agents/openai.yml' } as const;
    rig.globalSkills = [copy('claude'), copy('agents')];

    const owned = await openTabMenu([skillFileTabId({ ...file, host: 'agents' })], file.path);
    expect(
      within(owned).getByRole('menuitem', {
        name: 'Rename skill file agents/openai.yml of .agents/skills/release/SKILL.md as agents',
      }),
    ).toBeTruthy();
    cleanup();

    rig.globalSkills = [copy('claude', 'cursor'), copy('agents')];
    const alike = await openTabMenu([skillFileTabId({ ...file, host: 'cursor' })], file.path);
    expect(
      within(alike).getByRole('menuitem', {
        name: 'Rename skill file agents/openai.yml of .claude/skills/release/SKILL.md as cursor',
      }),
    ).toBeTruthy();
    cleanup();

    const unowned = await openTabMenu([skillFileTabId(file)], file.path);
    expect(within(unowned).queryByRole('menuitem', { name: /^Rename skill file/ })).toBeNull();
    cleanup();

    rig.globalSkills = [copy('agents')];
    const only = await openTabMenu([skillFileTabId(file)], file.path);
    expect(within(only).getByRole('menuitem', { name: /^Rename skill file/ })).toBeTruthy();
  });
});
