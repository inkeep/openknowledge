import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { toast } from '@/lib/toast';
import { brainSkill, refuse, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillFileCreateDialog, type SkillFileCreateTarget } from './SkillFileCreateDialog';

const { openTarget, writeSkillFile } = vi.hoisted(() => ({
  openTarget: vi.fn<(target: ResolvedNavigationTarget) => void>(),
  writeSkillFile: vi.fn<typeof import('@/lib/skills-api').writeSkillFile>(async () => ({
    ok: false as const,
    error: 'A skill file already exists at that path.',
    exists: true as const,
  })),
}));
vi.mock('@/lib/skills-api', () => ({ writeSkillFile }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTarget }),
}));

function skillTarget(name: string): SkillFileCreateTarget {
  return {
    skill: {
      scope: 'project',
      name,
      path: `.agents/skills/${name}/SKILL.md`,
      hosts: ['agents'],
      installed: true,
    },
  };
}

afterEach(() => {
  toast.clearAll();
  cleanup();
  openTarget.mockClear();
  writeSkillFile.mockReset();
});

test.each([
  {
    label: 'a second copy of a Global skill',
    skill: {
      scope: 'global',
      path: '.codex/skills/demo/SKILL.md',
      hostQualifier: 'codex',
      conflictHosts: ['agents'],
    },
    sentHost: 'codex',
    opened: {
      kind: 'skill-file',
      target: 'global/demo:codex/references/new.mdx',
      scope: 'global',
      name: 'demo',
      path: 'references/new.mdx',
      host: 'codex',
      initialView: 'source',
    },
  },
  {
    label: 'the listed copy of a Global skill that another tool holds with other text',
    skill: { scope: 'global', path: '.codex/skills/demo/SKILL.md', conflictHosts: ['claude'] },
    sentHost: 'codex',
    opened: {
      kind: 'skill-file',
      target: 'global/demo:codex/references/new.mdx',
      scope: 'global',
      name: 'demo',
      path: 'references/new.mdx',
      host: 'codex',
      initialView: 'source',
    },
  },
  {
    label: 'a Global skill with one copy',
    skill: { scope: 'global', path: '.codex/skills/demo/SKILL.md' },
    sentHost: 'codex',
    opened: {
      kind: 'skill-file',
      target: 'global/demo:codex/references/new.mdx',
      scope: 'global',
      name: 'demo',
      path: 'references/new.mdx',
      host: 'codex',
      initialView: 'source',
    },
  },
  {
    label: 'a brain skill whose name another folder also holds',
    skill: { scope: 'project', path: '.codex/skills/demo/SKILL.md', conflictHosts: ['agents'] },
    sentHost: 'codex',
    opened: {
      kind: 'doc',
      target: '.codex/skills/demo/references/new.mdx',
      documentPath: '.codex/skills/demo/references/new.mdx',
    },
  },
  {
    label: 'a brain skill with a name of its own',
    skill: { scope: 'project', path: '.agents/skills/demo/SKILL.md' },
    sentHost: undefined,
    opened: {
      kind: 'doc',
      target: '.agents/skills/demo/references/new.mdx',
      documentPath: '.agents/skills/demo/references/new.mdx',
    },
  },
] satisfies {
  label: string;
  skill: Pick<SkillFileCreateTarget['skill'], 'scope' | 'path' | 'hostQualifier' | 'conflictHosts'>;
  sentHost: string | undefined;
  opened: object;
}[])(
  'a new file in $label is written to that copy and opens there',
  async ({ skill, sentHost, opened }) => {
    const path = 'references/new.mdx';
    writeSkillFile.mockResolvedValueOnce({ ok: true, path });
    renderWithI18n(
      <SkillFileCreateDialog
        target={{ skill: { ...skill, name: 'demo', hosts: ['codex'], installed: true } }}
        onOpenChange={vi.fn()}
      />,
    );

    await userEvent.fill(screen.getByRole('textbox', { name: 'Path' }), path);
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(writeSkillFile).toHaveBeenCalledExactlyOnceWith({
      scope: skill.scope,
      ...(skill.scope === 'project' ? { fileAttempt: { idempotencyKey: expect.any(String) } } : {}),
      name: 'demo',
      ...(sentHost === undefined ? {} : { host: sentHost }),
      path,
      content: '# new\n',
      createOnly: true,
    });
    expect(openTarget).toHaveBeenCalledExactlyOnceWith(opened);
  },
);

test.each([
  {
    cause: 'a temporary failure',
    path: 'references/other.md',
    refusal: () => refuse('SERVICE_UNAVAILABLE', 'storage diagnostic'),
    description: 'Try again.',
  },
  {
    cause: 'a missing skill',
    path: 'references/other.md',
    refusal: () => refuse('NOT_FOUND', 'Skill not found.'),
    description: '',
  },
  {
    cause: 'a refused file name',
    path: 'references/.md',
    refusal: () => refuse('BAD_REQUEST', 'Skill file needs a name before its ".md" suffix.'),
    description: '',
  },
])(
  'creating a skill file keeps its path after a taken name and $cause',
  async ({ path, refusal, description }) => {
    const onOpenChange = vi.fn();
    renderWithI18n(
      <>
        <SkillFileCreateDialog target={skillTarget('demo')} onOpenChange={onOpenChange} />
        <BaseToaster />
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'Path' });

    fireEvent.change(input, { target: { value: 'references/notes.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(
      await screen.findByText('A file named references/notes.md already exists in this skill.'),
    ).toBeTruthy();
    expect(writeSkillFile).toHaveBeenCalledWith(expect.objectContaining({ createOnly: true }));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(true);

    fireEvent.change(input, { target: { value: path } });

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(false),
    );
    expect(screen.queryByText(/already exists in this skill/)).toBeNull();
    const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
    writeSkillFile.mockImplementationOnce(actual.writeSkillFile);
    serveBrain([brainSkill('demo')]).answer('brains.documents.create', refusal);
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(shownNoticeCards()).toHaveLength(1));
    const [notice] = shownNoticeCards();
    expect(notice).toHaveAccessibleName(`Couldn't create ${path}.`);
    expect(notice).toHaveAccessibleDescription(description);
    expect(notice?.querySelector('code')?.textContent).toBe(path);
    expect(input).toHaveValue(path);
    expect(onOpenChange).not.toHaveBeenCalled();
  },
);

test('a create retry keeps its key and changing the path starts a new action', async () => {
  const failure = { ok: false, error: 'Lost connection' } as const;
  writeSkillFile
    .mockResolvedValueOnce(failure)
    .mockResolvedValueOnce(failure)
    .mockResolvedValueOnce(failure);
  renderWithI18n(<SkillFileCreateDialog target={skillTarget('demo')} onOpenChange={vi.fn()} />);
  const input = screen.getByRole('textbox', { name: 'Path' });
  const submit = screen.getByRole('button', { name: 'Create' });
  await userEvent.fill(input, 'references/notes.md');
  await userEvent.click(submit);
  await userEvent.click(submit);
  await userEvent.fill(input, 'references/other.md');
  await userEvent.click(submit);
  const keys = writeSkillFile.mock.calls.map(([body]) => body.fileAttempt?.idempotencyKey);
  expect(keys).toEqual([expect.any(String), keys[0], expect.any(String)]);
  expect(keys[2]).not.toBe(keys[0]);
});

test('a refused name puts focus back on the path, which it describes, and is announced', async () => {
  renderWithI18n(<SkillFileCreateDialog target={skillTarget('demo')} onOpenChange={vi.fn()} />);
  const input = screen.getByRole('textbox', { name: 'Path' });
  const status = screen.getByRole('status');
  await userEvent.fill(input, 'references/other.md');
  expect(status).toBeEmptyDOMElement();
  await userEvent.keyboard('{Enter}');
  await expect
    .element(status)
    .toHaveTextContent('A file named references/other.md already exists in this skill.');

  await userEvent.fill(input, 'references/notes.md');
  await userEvent.click(screen.getByRole('button', { name: 'Create' }));

  const refusal = 'A file named references/notes.md already exists in this skill.';
  await expect.element(status).toHaveTextContent(refusal);
  await waitFor(() => expect(input).toHaveFocus());
  expect(input).toHaveAccessibleDescription(refusal);
});

test('an attachment cannot be created in a brain skill, says why on the path and sends nothing', async () => {
  renderWithI18n(<SkillFileCreateDialog target={skillTarget('demo')} onOpenChange={vi.fn()} />);
  const input = screen.getByRole('textbox', { name: 'Path' });
  const create = screen.getByRole('button', { name: 'Create' });
  await userEvent.fill(input, 'assets/logo.svg');
  await userEvent.click(create);

  await expect.element(input).toHaveAccessibleDescription('Unsupported file type: .svg.');
  expect(input).toHaveFocus();
  expect(create).toBeDisabled();
  expect(writeSkillFile).not.toHaveBeenCalled();

  await userEvent.fill(input, 'assets/logo.json');
  expect(input).not.toHaveAccessibleDescription(/Unsupported/);
  await userEvent.click(create);
  expect(writeSkillFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: 'assets/logo.json' }),
  );
});

test.each(['project', 'global'] as const)(
  'a name that ends in a dot is created without it in a %s skill, and dots alone are no name',
  async (scope) => {
    const { skill } = skillTarget('demo');
    writeSkillFile.mockResolvedValue({ ok: false, error: 'Lost connection' });
    renderWithI18n(
      <SkillFileCreateDialog target={{ skill: { ...skill, scope } }} onOpenChange={vi.fn()} />,
    );
    const input = screen.getByRole('textbox', { name: 'Path' });
    const create = screen.getByRole('button', { name: 'Create' });

    for (const typed of ['references/notes.', 'references/notes..', 'references/notes.md.']) {
      writeSkillFile.mockClear();
      await userEvent.fill(input, typed);
      expect(screen.getByText(/^Will be created as/)).toHaveTextContent(
        'Will be created as references/notes.md',
      );
      await userEvent.click(create);
      expect(writeSkillFile).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ scope, path: 'references/notes.md', content: '# notes\n' }),
      );
    }

    await userEvent.fill(input, 'references/...');
    expect(create).toBeDisabled();
    expect(screen.getByText('Add a file name (e.g. notes.md)')).toBeVisible();
    await userEvent.fill(input, 'references/..');
    expect(create).toBeDisabled();
    expect(input).toHaveAccessibleDescription(/can't leave the skill/);
    await userEvent.fill(input, 'SKILL.md.');
    expect(create).toBeDisabled();
    expect(input).toHaveAccessibleDescription(/^SKILL\.md is managed by the skill/);
  },
);

test('a Global skill still takes a new attachment', async () => {
  const path = 'assets/logo.svg';
  writeSkillFile.mockResolvedValueOnce({ ok: true, path });
  const { skill } = skillTarget('demo');
  renderWithI18n(
    <SkillFileCreateDialog
      target={{ skill: { ...skill, scope: 'global' } }}
      onOpenChange={vi.fn()}
    />,
  );
  await userEvent.fill(screen.getByRole('textbox', { name: 'Path' }), path);
  await userEvent.click(screen.getByRole('button', { name: 'Create' }));

  expect(writeSkillFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ scope: 'global', path }),
  );
});

test('a refusal does not carry over after the dialog closes and reopens for the same skill', async () => {
  const { rerender } = renderWithI18n(
    <SkillFileCreateDialog target={skillTarget('demo')} onOpenChange={vi.fn()} />,
  );
  fireEvent.change(screen.getByRole('textbox', { name: 'Path' }), {
    target: { value: 'references/notes.md' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  await screen.findByText('A file named references/notes.md already exists in this skill.');

  rerender(<SkillFileCreateDialog target={null} onOpenChange={vi.fn()} />);
  rerender(<SkillFileCreateDialog target={skillTarget('demo')} onOpenChange={vi.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Path' }), {
    target: { value: 'references/notes.md' },
  });

  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(false),
  );
  expect(screen.queryByText(/already exists in this skill/)).toBeNull();
});
