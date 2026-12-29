import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useReducer } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { skillPreviewTabId } from '@/editor/editor-tabs';
import { dynamicActivate } from '@/lib/activate-locale';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { emitSkillsChanged, subscribeToSkillsChanged } from '@/lib/documents-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  type BrainStandIn,
  brainSkill,
  refuse,
  STAND_IN_FOLDER_ID,
  serveBrain,
} from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/SkillMarkdownViewer', () => ({
  SkillMarkdownViewer: ({ fileName, text }: { fileName: string; text: string }) => (
    <article data-testid="skill-md-viewer" data-file={fileName}>
      {text}
    </article>
  ),
}));

let skillsState: { status: 'ready'; data: readonly SkillsListEntry[] } = {
  status: 'ready',
  data: [],
};
vi.mock('@/hooks/use-skills', async () => ({
  ...(await vi.importActual<typeof import('@/hooks/use-skills')>('@/hooks/use-skills')),
  useSkills: () => {
    const [, refresh] = useReducer((n: number) => n + 1, 0);
    useEffect(() => subscribeToSkillsChanged(refresh), []);
    return skillsState;
  },
}));

const PREVIEW_TAB = skillPreviewTabId({
  flavor: 'builtin',
  source: '.claude/skills/openknowledge',
  name: 'openknowledge',
  subtitle: '',
  level: 'project',
});
let openTabs: string[] = [];
const closeTab = vi.fn();
const closeTabs = vi.fn();
const openTarget = vi.fn();
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTabs, closeTab, closeTabs, openTarget }),
}));

const notices = vi.fn();
vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        notices(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

const { SkillPreviewTab } = await import('./SkillPreviewTab');
const { SkillDeleteDialog } = await import('./SkillDeleteDialog');

const BEHAVIOR_SKILL_MD = [
  '---',
  'name: openknowledge',
  'description: "How to read and write OpenKnowledge projects."',
  'metadata:',
  '  openknowledge-version: "0.9.0"',
  '---',
  '# OpenKnowledge: agent guidance',
  '',
  'Pick the project first.',
  '',
].join('\n');

const BRAIN_FILES: Record<string, string> = {
  '.claude/skills/openknowledge/SKILL.md': BEHAVIOR_SKILL_MD,
  '.claude/skills/openknowledge/references/linking.md': '# Linking\n\nLink every claim.\n',
  '.claude/skills/grill-me/SKILL.md':
    '---\nname: grill-me\ndescription: Ask hard questions.\n---\nGrill the plan.\n',
};

let files: Record<string, string> = {};
let brain: BrainStandIn;

async function refreshList(): Promise<void> {
  skillsState = {
    status: 'ready',
    data: Object.keys(files)
      .filter((path) => path.endsWith('/SKILL.md'))
      .map((path) => {
        const name = path.split('/').at(-2) ?? '';
        return {
          name,
          scope: 'project',
          path,
          installed: true,
          hosts: ['claude'],
          managed: name === 'openknowledge',
        };
      }),
  };
}

function readsBehaviorSkill() {
  const root = '.claude/skills/openknowledge';
  if (files[`${root}/SKILL.md`] === undefined) return refuse('NOT_FOUND', 'Skill not found.');
  return {
    ...brainSkill('openknowledge', {
      path: `${root}/SKILL.md`,
      hosts: ['claude'],
      managed: true,
      description: 'How to read and write OpenKnowledge projects.',
    }),
    files: Object.entries(files)
      .filter(([path]) => path.startsWith(`${root}/`))
      .map(([path, text]) => ({ path: path.slice(root.length + 1), text })),
  };
}

function serveStore(): void {
  brain = serveBrain();
  brain.answer('brains.skills.get', readsBehaviorSkill);
  brain.answer('brains.skills.delete', async () => {
    const named = brain.sent('brains.folders.lookup').at(-1)?.url.searchParams.get('path');
    const kept = Object.entries(files).filter(([path]) => !path.startsWith(`${named}/`));
    const existed = kept.length < Object.keys(files).length;
    files = Object.fromEntries(kept);
    await refreshList();
    return { existed, skill: null, trashEntry: null };
  });
}

function renderPreview(path?: string, source = '.claude/skills/openknowledge'): void {
  render(
    <SkillPreviewTab
      flavor="builtin"
      source={source}
      name="openknowledge"
      subtitle=""
      level="project"
      {...(path !== undefined ? { path } : {})}
    />,
  );
}

function viewerText(): string {
  return screen.getByTestId('skill-md-viewer').textContent ?? '';
}

beforeEach(async () => {
  setBrainRuntime(true);
  files = { ...BRAIN_FILES };
  openTabs = [PREVIEW_TAB];
  await refreshList();
  serveStore();
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window as object, 'okDesktop');
  closeTab.mockReset();
  closeTabs.mockReset();
  openTarget.mockReset();
  notices.mockClear();
});

test('a foreign skill preview displays its literal source path in RTL prose and sends it nowhere', async ({
  onTestFinished,
}) => {
  const source = '/notes/<br/>draft  files/مهارات';
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('ar');
  render(
    <div dir="rtl">
      <SkillPreviewTab flavor="foreign" source={source} name="calendar" subtitle="" />
    </div>,
  );
  const path = screen
    .getByText(/calendar/, { selector: 'bdi' })
    .closest('p')
    ?.querySelector('code');
  if (!(path instanceof HTMLElement)) throw new Error('Missing preview source');
  expect(path.innerText).toBe(source);
  expect(getComputedStyle(path).direction).toBe('ltr');
  expect(getComputedStyle(path).unicodeBidi).toBe('isolate');
  expect(brain.requests).toEqual([]);
});

describe('the behavior skill installed in a store-backed brain', () => {
  test('opens as the read-only built-in preview of the installed copy', async () => {
    renderPreview();

    await waitFor(() => {
      expect(viewerText()).toContain('Pick the project first.');
    });
    expect(viewerText()).toBe(BEHAVIOR_SKILL_MD);
    expect(document.body.textContent).toContain('a built-in skill shipped with OpenKnowledge');
    expect(document.body.textContent).toContain("It's read-only.");
    expect(screen.getByText('How to read and write OpenKnowledge projects.')).toBeTruthy();
    expect([...new Set(brain.requests.map(({ operation }) => operation))]).toEqual([
      'brains.skills.get',
    ]);
  });

  test('shows the new copy after the project skills change, such as after Update', async () => {
    renderPreview(undefined, '.agents/skills/openknowledge');
    await waitFor(() => {
      expect(viewerText()).toBe(BEHAVIOR_SKILL_MD);
    });

    const updated = BEHAVIOR_SKILL_MD.replace('Pick the project first.', 'Pick it again.');
    files['.claude/skills/openknowledge/SKILL.md'] = updated;
    act(() => emitSkillsChanged());

    await waitFor(() => {
      expect(viewerText()).toBe(updated);
    });
  });

  test('a copy the store cannot read says so instead of showing an empty preview', async () => {
    brain.answer('brains.skills.get', () =>
      refuse('SERVICE_UNAVAILABLE', 'The skill store is offline.'),
    );
    renderPreview(undefined, '.codex/skills/openknowledge');

    expect((await screen.findByRole('alert')).textContent).toContain('The skill store is offline.');
    expect(screen.queryByTestId('skill-md-viewer')).toBeNull();
  });

  test('a refetch that fails after the project skills change shows the error, not the old copy', async () => {
    renderPreview(undefined, '.cursor/skills/openknowledge');
    await waitFor(() => {
      expect(viewerText()).toBe(BEHAVIOR_SKILL_MD);
    });

    brain.answer('brains.skills.get', () => refuse('NOT_FOUND', 'The skill was removed.'));
    act(() => emitSkillsChanged());

    expect((await screen.findByRole('alert')).textContent).toContain('The skill was removed.');
    expect(screen.queryByTestId('skill-md-viewer')).toBeNull();
  });

  test("shows the installed copy's other files", async () => {
    renderPreview('references/linking.md');

    await waitFor(() => {
      expect(viewerText()).toBe('# Linking\n\nLink every claim.\n');
    });
    expect(screen.getByTestId('skill-md-viewer').getAttribute('data-file')).toBe(
      'references/linking.md',
    );
  });

  test('offers Remove and none of the install or update actions a store refuses', async () => {
    renderPreview();

    await waitFor(() => {
      expect(viewerText()).toContain('Pick the project first.');
    });
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
    expect(screen.queryByTestId('skill-install-menu-trigger')).toBeNull();
    expect(screen.queryByRole('button', { name: /install|update/i })).toBeNull();
  });

  test('Remove deletes the copy it shows through the Studio route and closes the preview, though another copy stays', async () => {
    files['.agents/skills/openknowledge/SKILL.md'] = BEHAVIOR_SKILL_MD;
    await refreshList();
    renderPreview();

    await waitFor(() => {
      expect(viewerText()).toContain('Pick the project first.');
    });

    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));

    await waitFor(() => {
      expect(closeTabs.mock.calls.flatMap(([ids]) => ids)).toContain(PREVIEW_TAB);
    });
    expect(
      brain.sent('brains.folders.lookup').map(({ url }) => url.searchParams.get('path')),
    ).toEqual(['.claude/skills/openknowledge']);
    expect(
      brain.sent('brains.skills.delete').map(({ url }) => url.searchParams.get('folderId')),
    ).toEqual([STAND_IN_FOLDER_ID]);
    expect(Object.keys(files).filter((path) => path.includes('openknowledge'))).toEqual([
      '.agents/skills/openknowledge/SKILL.md',
    ]);
    expect(notices).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
  });

  test('the delete dialog the Skills tree opens for the behavior skill asks to Remove it, like the preview', async () => {
    const entry = skillsState.data.find((skill) => skill.name === 'openknowledge');
    if (!entry) throw new Error('the behavior skill is not listed');
    render(<SkillDeleteDialog skill={entry} onOpenChange={() => {}} onDeleted={() => {}} />);

    const dialog = await screen.findByRole('alertdialog');
    expect(
      within(dialog).getByRole('heading', { name: 'Remove openknowledge from this brain?' }),
    ).toBeTruthy();
    expect(dialog.textContent).toContain(
      'This removes .claude/skills/openknowledge/SKILL.md from the brain. Agents that load this copy stop following it.',
    );
    expect(within(dialog).getByRole('button', { name: 'Remove' })).toBeTruthy();
    expect(dialog.textContent).not.toContain("until it's recreated");
  });

  test('the delete dialog for a copy the brain does not serve names only that copy when another folder holds the same one', async () => {
    const entry = skillsState.data.find((skill) => skill.name === 'openknowledge');
    if (!entry) throw new Error('the behavior skill is not listed');
    render(
      <SkillDeleteDialog
        skill={{ ...entry, unservableReason: 'reserved_name', hosts: ['claude', 'agents'] }}
        onOpenChange={() => {}}
        onDeleted={() => {}}
      />,
    );

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Remove' })).toBeTruthy();
    expect(dialog.textContent).toContain(
      'This removes .claude/skills/openknowledge/SKILL.md from the brain. Agents that load this copy stop following it.',
    );
    expect(dialog.textContent).not.toContain('.agents/skills');
  });

  test.each([['an ordinary skill of a SQLite or cloud project', 'grill-me']] as const)(
    'the delete dialog for %s keeps the Delete wording',
    async (_, name) => {
      const entry = skillsState.data.find((skill) => skill.name === name);
      if (!entry) throw new Error(`${name} is not listed`);
      render(<SkillDeleteDialog skill={entry} onOpenChange={() => {}} onDeleted={() => {}} />);

      const dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeTruthy();
      expect(dialog.textContent).toContain("until it's recreated");
      expect(within(dialog).queryByRole('button', { name: 'Remove' })).toBeNull();
      expect(dialog.textContent).not.toContain('from this brain?');
    },
  );

  test('a refused Remove keeps the preview open and shows the server message', async () => {
    renderPreview();
    await waitFor(() => {
      expect(viewerText()).toContain('Pick the project first.');
    });
    brain.answer('brains.skills.delete', () =>
      refuse('FORBIDDEN', 'This project does not admit you.'),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't delete openknowledge. This project does not admit you.",
    );
    expect(closeTabs.mock.calls.flatMap(([ids]) => ids)).not.toContain(PREVIEW_TAB);
    expect(Object.keys(files)).toContain('.claude/skills/openknowledge/SKILL.md');
  });
});

test('shows the installed copy in the next brain at the same skill path', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  renderPreview();
  await waitFor(() => expect(viewerText()).toContain('Pick the project first.'));
  cleanup();

  switchBrainScope({ brainPath: null });
  setBrainRuntime(true);
  setBrowserBrainId('0195ca00-0000-7000-8000-000000000010');
  files['.claude/skills/openknowledge/SKILL.md'] = BEHAVIOR_SKILL_MD.replace(
    'Pick the project first.',
    'Check the index first.',
  );
  renderPreview();
  await waitFor(() => expect(viewerText()).toContain('Check the index first.'));
});
