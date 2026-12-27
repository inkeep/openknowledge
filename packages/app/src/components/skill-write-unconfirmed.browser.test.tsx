import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { useCreateBlankSkill } from '@/hooks/use-create-blank-skill';
import { useExplorePreviewAdd } from '@/hooks/use-explore-preview-add';
import { useSkillUpdate } from '@/hooks/use-skill-update';
import { storedSkillsList } from '@/lib/brain-skill-answers';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import {
  type BrainStandIn,
  brainSkill,
  refuse,
  serveBrain,
} from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const openTarget = vi.fn();
const closeTabs = vi.fn();
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: null,
    openTabs: [],
    openTarget,
    closeTabs,
    remapTabIds: () => {},
    getCommittedWorkspace: createEmptyEditorWorkspace,
  }),
}));

const { ImportSkillForm } = await import('./ImportSkillForm');
const { Dialog, DialogContent, DialogTitle } = await import('./ui/base-dialog');
const { SkillBulkDeleteDialog } = await import('./SkillBulkDeleteDialog');
const { SkillDeleteDialog } = await import('./SkillDeleteDialog');
const { SkillFileCreateDialog } = await import('./SkillFileCreateDialog');
const { SkillFileDeleteDialog } = await import('./SkillFileDeleteDialog');
const { SkillFileRenameDialog } = await import('./SkillFileRenameDialog');
const { SkillForkResolveDialog } = await import('./SkillForkResolveDialog');
const { SkillPluginBundleDialog } = await import('./SkillPluginBundleDialog');
const { useSkillActions } = await import('./skill-actions');

const UNCONFIRMED = 'Could not confirm the change. Check Skills before trying again.';
const noAnswer = () => refuse('GATEWAY_TIMEOUT', 'No answer.');

const FILE = '.agents/skills/alpha/references/plan.txt';
const alpha = storedSkillsList(
  { items: [brainSkill('alpha')], nextCursor: null, etag: null, hostAliases: {} },
  'project',
).skills[0] as SkillsListEntry;
const beta: SkillsListEntry = { ...alpha, name: 'beta', path: '.agents/skills/beta/SKILL.md' };

let brain: BrainStandIn;
const onOpenChange = vi.fn();

beforeEach(() => {
  setBrainRuntime(true);
  const origin = {
    source: 'acme/tools',
    publisher: null,
    skill: null,
    marketplaceUrl: null,
    importedAt: '2026-12-06T00:00:00.000Z',
    autoUpdate: null,
  };
  brain = serveBrain([brainSkill('alpha', { origin }), brainSkill('beta')]);
  brain.answer('brains.documents.content.lookup', () => refuse('NOT_FOUND', 'Not a document.'));
  brain.answer('brains.documents.lookup', () => ({
    kind: 'document',
    id: 'doc_01m84fxabffy585zndgfaen1a8',
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path: FILE,
    title: '',
    documentType: 'text',
    size: 3,
    version: 'e1.1',
    executable: false,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  }));
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  onOpenChange.mockClear();
  openTarget.mockClear();
  closeTabs.mockClear();
  setBrainRuntime(false);
});

function show(screen: ReactNode) {
  render(
    <>
      {screen}
      <BaseToaster />
    </>,
  );
}

async function expectUnconfirmed(name: string | null) {
  await waitFor(() =>
    expect(shownNotices()).toContainEqual({
      type: 'error',
      title: UNCONFIRMED,
      description: name,
    }),
  );
  expect(
    shownNotices().filter(
      ({ title }) => title !== UNCONFIRMED && /couldn't|failed/i.test(title ?? ''),
    ),
  ).toEqual([]);
}

const expectNotice = (title: string) =>
  waitFor(() => expect(shownNotices().map((notice) => notice.title)).toContain(title));

const press = (name: string) => userEvent.click(page.getByRole('button', { name, exact: true }));

describe('a skill write whose answer is lost', () => {
  test('closes the delete dialog and leaves the tabs open', async () => {
    brain.answer('brains.skills.delete', noAnswer);
    const onDeleted = vi.fn();
    show(<SkillDeleteDialog skill={alpha} onOpenChange={onOpenChange} onDeleted={onDeleted} />);

    await press('Delete');

    await expectUnconfirmed('alpha');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onDeleted).not.toHaveBeenCalled();
    expect(closeTabs).not.toHaveBeenCalled();
  });

  test('names each skill of a bulk delete that got no answer and counts only the others', async () => {
    let first = true;
    brain.answer('brains.skills.delete', () => {
      if (!first) return { existed: true, skill: null, trashEntry: null };
      first = false;
      return noAnswer();
    });
    show(
      <SkillBulkDeleteDialog
        skills={[alpha, beta]}
        onOpenChange={onOpenChange}
        onDeleted={() => {}}
      />,
    );

    await press('Delete');

    await expect.element(page.getByText('Deleted 1 skills', { exact: true })).toBeInTheDocument();
    await expectUnconfirmed('alpha');
  });

  test('keeps the new file dialog open, and Create again sends the same key', async () => {
    brain.answer('brains.documents.create', noAnswer);
    show(
      <SkillFileCreateDialog
        target={{ skill: alpha, prefix: 'references/plan.txt' }}
        onOpenChange={onOpenChange}
      />,
    );

    await press('Create');
    await expectUnconfirmed('alpha');
    expect(onOpenChange).not.toHaveBeenCalled();
    await press('Create');

    await waitFor(() => expect(brain.sent('brains.documents.create')).toHaveLength(2));
    const [sent, again] = brain.sent('brains.documents.create').map(({ body }) => body);
    expect(sent).toHaveProperty('idempotencyKey');
    expect(again).toEqual(sent);
    await expectNotice('Could not confirm 2 changes');
  });

  test('closes the file delete dialog and names the skill to check', async () => {
    brain.answer('brains.documents.delete', noAnswer);
    show(
      <SkillFileDeleteDialog
        target={{ skill: alpha, filePath: 'references/plan.txt' }}
        onOpenChange={onOpenChange}
      />,
    );

    await press('Delete');

    await expectUnconfirmed('alpha');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('keeps the file rename dialog open with the typed path', async () => {
    brain.answer('brains.documents.move', noAnswer);
    show(
      <SkillFileRenameDialog
        target={{ skill: alpha, filePath: 'references/plan.txt' }}
        onOpenChange={onOpenChange}
      />,
    );

    await page.getByLabelText('Path').fill('references/next.txt');
    await press('Rename');

    await expectUnconfirmed('alpha');
    expect(onOpenChange).not.toHaveBeenCalled();
    await expect.element(page.getByLabelText('Path')).toHaveValue('references/next.txt');
  });

  test('keeps the import form open with the typed source', async () => {
    serveDeviceSkills().answerLocal('device.skills.import', noAnswer);
    show(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Add skill</DialogTitle>
          <ImportSkillForm onOpenChange={onOpenChange} onImported={() => {}} />
        </DialogContent>
      </Dialog>,
    );

    const source = page.getByRole('textbox').first();
    await source.fill('acme/skills');
    await press('Import');

    await expectUnconfirmed(null);
    expect(onOpenChange).not.toHaveBeenCalled();
    await expect.element(source).toHaveValue('acme/skills');
  });

  test('closes the dialog that settles the copies of a Global skill', async () => {
    const forked = deviceSkill('alpha', {
      forks: [{ host: 'codex', path: '.codex/skills/alpha/SKILL.md', description: null }],
    });
    serveDeviceSkills([forked]).answerLocal('device.skills.resolveFork', noAnswer);
    show(
      <SkillForkResolveDialog skill={{ ...alpha, scope: 'global' }} onOpenChange={onOpenChange} />,
    );

    await userEvent.click(page.getByRole('radio').first());
    await press('Delete the other copy');

    await expectUnconfirmed('alpha');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('is told apart from the skills of a plugin that were added', async () => {
    brain.answer('brains.skills.import', async (request) => {
      const { skill }: { skill: string } = await request.json();
      return skill === 'gamma' ? noAnswer() : { ...brainSkill(skill), outcome: 'created' };
    });
    show(
      <SkillPluginBundleDialog
        bundle={{ plugin: 'tools', names: ['gamma', 'delta'], descriptions: {} }}
        source="acme/skills"
        onOpenChange={onOpenChange}
      />,
    );

    await userEvent.click(page.getByRole('checkbox', { name: 'gamma' }));
    await userEvent.click(page.getByRole('checkbox', { name: 'delta' }));
    await userEvent.click(page.getByRole('button', { name: /^Add/ }).first());

    await expectNotice('Added 1 skill from tools');
    await expectUnconfirmed('gamma');
  });

  test.each([
    {
      write: 'a new skill',
      operation: 'brains.skills.replace',
      name: 'gamma',
      useRun: () => {
        const { createBlank } = useCreateBlankSkill();
        return () => void createBlank('project', { name: 'gamma' });
      },
    },
    {
      write: 'a duplicate',
      operation: 'brains.skills.duplicate',
      name: 'alpha',
      useRun: () => {
        const { duplicate } = useSkillActions();
        return () => void duplicate(alpha, new Set(['alpha']));
      },
    },
    {
      write: 'an update of every skill from one source',
      operation: 'brains.skills.reimport',
      name: 'alpha',
      useRun: () => {
        const { updateAllFromSource } = useSkillActions();
        return () =>
          void updateAllFromSource({
            scope: 'project',
            skills: [{ name: 'alpha' }],
            sourceLabel: 'acme',
          });
      },
    },
    {
      write: 'an update of one skill',
      operation: 'brains.skills.reimport',
      name: 'alpha',
      useRun: () => {
        const { update } = useSkillUpdate({ name: 'alpha', imported: false });
        return () => update.mutate({ confirmed: false });
      },
    },
    {
      write: 'an update over edits',
      operation: 'brains.skills.reimport',
      name: 'alpha',
      useRun: () => {
        const { update } = useSkillUpdate({ name: 'alpha', imported: false });
        return () => update.mutate({ confirmed: true });
      },
    },
    {
      write: 'a revert',
      operation: 'brains.skills.revert',
      name: 'alpha',
      useRun: () => {
        const { revert } = useSkillUpdate({ name: 'alpha', imported: false });
        return () => revert.mutate();
      },
    },
    {
      write: 'a skill added from its preview',
      operation: 'brains.skills.import',
      name: 'gamma',
      useRun: () => {
        const { add } = useExplorePreviewAdd({ source: 'acme/skills', name: 'gamma' });
        return () => void add('project');
      },
    },
  ] as const)('$write says it could not be confirmed and opens nothing', async (row) => {
    brain.answer(row.operation, noAnswer);
    function Trigger() {
      const run = row.useRun();
      return (
        <button type="button" onClick={run}>
          Run
        </button>
      );
    }
    show(<Trigger />);

    await press('Run');

    await expectUnconfirmed(row.name);
    expect(shownNotices()).toHaveLength(1);
    expect(openTarget).not.toHaveBeenCalled();
  });
});
