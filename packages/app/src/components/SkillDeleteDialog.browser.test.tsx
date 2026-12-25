import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  expectToastExpiresIn,
  shownNoticeCards,
  shownNotices,
} from '@/components/ui/base-toast.test-helper';
import { setDeleteUndo } from '@/lib/content-trash';
import type { AnswerAt } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { toast } from '@/lib/toast';
import { refuse, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const closeTabs = vi.fn();
let openTabs: string[] = [];
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTabs, closeTabs }),
}));

const { SkillDeleteDialog } = await import('./SkillDeleteDialog');
const { SkillBulkDeleteDialog } = await import('./SkillBulkDeleteDialog');

let deletes: string[] = [];
type Deleted = AnswerAt<PublicApiClient, 'brains.skills.delete'>;
let answerDelete: () => Deleted | Response | Promise<Deleted>;

const deleted = (warnings: string[] = []): Deleted => ({
  existed: true,
  skill: null,
  trashEntry: null,
  warnings: warnings.map((detail) => ({ code: 'skill_copy_kept', detail })),
});

beforeEach(() => {
  deletes = [];
  openTabs = [];
  closeTabs.mockClear();
  answerDelete = () => deleted();
  const brain = serveBrain();
  brain.answer('brains.skills.delete', (request) => {
    const folder = brain.sent('brains.folders.lookup').at(-1)?.url.searchParams.get('path');
    deletes.push(`${new URL(request.url).pathname.split('/').at(-1)} in ${folder}`);
    return answerDelete();
  });
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  setDeleteUndo(false);
});

function skill(overrides: Partial<SkillsListEntry> = {}): SkillsListEntry {
  return {
    name: 'alpha',
    scope: 'project',
    path: '.agents/skills/alpha/SKILL.md',
    installed: true,
    hosts: ['agents'],
    ...overrides,
  };
}

function renderDialog(entry: SkillsListEntry) {
  const onDeleted = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <>
      <SkillDeleteDialog skill={entry} onOpenChange={onOpenChange} onDeleted={onDeleted} />
      <BaseToaster />
    </>,
  );
  return { onDeleted, onOpenChange };
}

async function description() {
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete skill alpha' });
  return dialog.textContent ?? '';
}

describe('the skill delete dialog', () => {
  test('names a folder that links to the skill, and not one with a copy of its own, which stays', async () => {
    renderDialog(skill({ hosts: ['agents', 'claude', 'cursor'], symlinkedHosts: ['claude'] }));

    expect(await description()).toContain('Agents that read .claude/skills lose it too.');
  });

  test('names a folder that reaches the skill through a link to its whole skills folder', async () => {
    renderDialog(skill({ hostAliases: { codex: '.agents/skills' } }));

    expect(await description()).toContain('Agents that read .codex/skills lose it too.');
  });

  test('a Global skill names the other home folders, whose equal copies go with it', async () => {
    renderDialog(
      skill({
        scope: 'global',
        path: '.agents/skills/alpha/SKILL.md',
        hosts: ['agents', 'claude', 'cursor'],
        symlinkedHosts: ['claude'],
      }),
    );

    expect(await description()).toContain(
      'Agents that read ~/.claude/skills, ~/.cursor/skills lose it too.',
    );
  });

  test('a skill copied from a plugin does not name the plugin provider folder, which holds no copy', async () => {
    renderDialog(
      skill({
        origin: {
          source: '/Users/x/.claude/plugins/cache/inkeep-team-skills/eng/1.2.709/skills/alpha',
          publisher: null,
          skill: 'alpha',
          autoUpdate: false,
          importedAt: '2026-11-01T00:00:00.000Z',
        },
      }),
    );

    const text = await description();
    expect(text).toContain('The plugin it was copied from is untouched');
    expect(text).not.toContain('lose it too');
  });

  test('a skill no other folder reaches names no folders', async () => {
    renderDialog(skill());

    const text = await description();
    expect(text).toContain('This permanently removes .agents/skills/alpha/SKILL.md.');
    expect(text).not.toContain('lose it too');
  });

  test.each([
    {
      store: 'a Global skill, in a brain that has a trash',
      scope: 'global' as const,
      deleteUndo: true,
      says: 'This permanently removes',
    },
    {
      store: 'a brain skill on a store without a trash',
      scope: 'project' as const,
      deleteUndo: false,
      says: 'This permanently removes',
    },
    {
      store: 'a brain skill on a store with a trash',
      scope: 'project' as const,
      deleteUndo: true,
      says: "This moves .agents/skills/alpha/SKILL.md to the brain's trash.",
    },
  ])('$store says: $says', async ({ scope, deleteUndo, says }) => {
    setDeleteUndo(deleteUndo);
    renderDialog(skill({ scope }));

    expect(await description()).toContain(says);
  });

  test('a delete that fails says it could not delete the skill and why, and keeps the skill', async () => {
    answerDelete = () => refuse('CONFLICT', 'Skill files changed during the delete.');
    const { onDeleted, onOpenChange } = renderDialog(skill());

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(
        "Couldn't delete alpha. Skill files changed during the delete.",
      );
      expect(within(alert).getByText('alpha')).toBeVisible();
      const [companion] = shownNoticeCards();
      expect(companion).toHaveAttribute('aria-live', 'off');
      expect(companion).toHaveAttribute('data-type', 'error');
      expect(companion).toMatchTextContent(
        "Couldn't delete alpha. Skill files changed during the delete.",
      );
    });
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  test('a delete that succeeds with warnings retains the server sentence for 30 seconds', async ({
    onTestFinished,
  }) => {
    const warning = 'Could not remove the link at .claude/skills/alpha.';
    const reply = Promise.withResolvers<void>();
    answerDelete = async () => {
      await reply.promise;
      return deleted([warning]);
    };
    const { onDeleted } = renderDialog(skill());

    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await commands.parkPointerOutsideViewport();
    window.focus();
    expect(document.hasFocus()).toBe(true);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await act(async () => reply.resolve());

    const card = page.getByRole('dialog', { name: 'Skill alpha deleted' });
    await expect.element(card).toHaveAccessibleDescription(warning);
    expect(onDeleted).toHaveBeenCalled();
    expect(closeTabs).toHaveBeenCalled();
    expect(deletes).toEqual(['alpha in .agents/skills/alpha']);
    expect(shownNotices()).toEqual([
      { type: 'warning', title: 'Skill alpha deleted', description: warning },
    ]);
    await expectToastExpiresIn(card, 30_000);
  });

  test('a delete without warnings reports one plain success', async () => {
    renderDialog(skill());
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect.element(page.getByRole('dialog', { name: 'Skill alpha deleted' })).toBeVisible();
    expect(shownNotices()).toEqual([
      { type: 'success', title: 'Skill alpha deleted', description: null },
    ]);
  });
});

test.for([true, false])(
  'bulk deletion reports the appropriate result when warnings are %s',
  async (warned, { onTestFinished }) => {
    const warnings = [
      'Could not remove an earlier copy of alpha.',
      'Could not remove an earlier copy of gamma.',
    ];
    let answered = 0;
    const reply = Promise.withResolvers<void>();
    answerDelete = async () => {
      await reply.promise;
      const names = ['alpha', 'beta', 'gamma'];
      const name = names[answered++];
      const warning = name === 'alpha' ? warnings[0] : name === 'gamma' ? warnings[1] : undefined;
      return deleted(warned && warning ? [warning] : []);
    };
    render(
      <>
        <SkillBulkDeleteDialog
          skills={['alpha', 'beta', 'gamma'].map((name) =>
            skill({ name, path: `.agents/skills/${name}/SKILL.md` }),
          )}
          onOpenChange={vi.fn()}
          onDeleted={vi.fn()}
        />
        <BaseToaster />
      </>,
    );

    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await commands.parkPointerOutsideViewport();
    window.focus();
    expect(document.hasFocus()).toBe(true);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await act(async () => reply.resolve());

    const title = warned ? 'Some skills were deleted with a warning' : 'Deleted 3 skills';
    const notice = page.getByRole('dialog', { name: title });
    await expect.element(notice).toBeVisible();
    expect(shownNotices()).toHaveLength(1);
    expect(shownNotices()[0]?.type).toBe(warned ? 'warning' : 'success');
    if (warned) {
      expect(
        notice
          .getByRole('listitem')
          .elements()
          .map((item) => item.textContent),
      ).toEqual([
        'alpha: Could not remove an earlier copy of alpha.',
        'gamma: Could not remove an earlier copy of gamma.',
      ]);
      await expectToastExpiresIn(notice, 30_000);
    }
  },
);

test('Delete on a Global skill that is not the default copy of its name deletes the copy the row shows', async () => {
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.delete', () => ({ existed: true, skill: null }));
  const { onDeleted } = renderDialog(
    skill({
      scope: 'global',
      path: '.codex/skills/alpha/SKILL.md',
      hostQualifier: 'codex',
      hosts: ['codex'],
      conflictHosts: ['agents'],
    }),
  );

  await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

  await waitFor(() => expect(onDeleted).toHaveBeenCalled());
  expect(
    endpoint.requests
      .filter(({ method }) => method === 'DELETE')
      .map(({ url }) => `${url.pathname}${url.search}`),
  ).toEqual(['/v1/local/device/skills/alpha?host=codex']);
});

describe('a brain skill whose name a different skill in another agent folder also holds', () => {
  const claudeCopy = skill({
    path: '.claude/skills/alpha/SKILL.md',
    hosts: ['claude'],
    conflictHosts: ['agents'],
  });
  const tabsOfBothSkills = [
    '.agents/skills/alpha/SKILL.md',
    '.claude/skills/alpha/SKILL.md',
    '.claude/skills/alpha/references/guide.md',
  ];
  const tabsOfClaudeCopy = [
    '.claude/skills/alpha/SKILL.md',
    '.claude/skills/alpha/references/guide.md',
  ];

  test('Delete removes only the copy in its own folder', async () => {
    const { onDeleted } = renderDialog(claudeCopy);

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(deletes).toEqual(['alpha in .claude/skills/alpha']);
  });

  test('Delete closes only the tabs of its own copy', async () => {
    openTabs = tabsOfBothSkills;
    const { onDeleted } = renderDialog(claudeCopy);

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(closeTabs).toHaveBeenCalledWith(tabsOfClaudeCopy, { force: true });
  });

  test('deleting it among selected skills removes only its own copy and closes only its tabs', async () => {
    openTabs = tabsOfBothSkills;
    const onDeleted = vi.fn();
    render(
      <>
        <SkillBulkDeleteDialog skills={[claudeCopy]} onOpenChange={vi.fn()} onDeleted={onDeleted} />
        <BaseToaster />
      </>,
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(deletes).toEqual(['alpha in .claude/skills/alpha']);
    expect(closeTabs).toHaveBeenCalledWith(tabsOfClaudeCopy, { force: true });
  });
});
