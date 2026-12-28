import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as browserUserEvent } from 'vitest/browser';
import { discoverSkillsInSource, importSkill } from '@/lib/skills-api';
import type { Notice } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { ImportSkillForm } from './ImportSkillForm';

vi.mock('@/lib/skills-api', () => ({
  discoverSkillsInSource: vi.fn(),
  importSkill: vi.fn(),
  uploadSkill: vi.fn(),
}));

const toastError = vi.fn();
vi.mock('@/lib/toast', () => ({
  toast: {
    show: ({ title, tone }: Notice) => {
      if (tone === 'error') toastError(title);
    },
  },
}));

afterEach(() => {
  cleanup();
  toastError.mockReset();
  vi.mocked(discoverSkillsInSource).mockReset();
  vi.mocked(importSkill).mockReset();
});

test('a taken name names only actions this form offers, not an import with replace', async () => {
  vi.mocked(discoverSkillsInSource).mockResolvedValue({ ok: false, error: 'none' } as never);
  vi.mocked(importSkill).mockResolvedValue({
    ok: false,
    status: 409,
    error: 'A skill named "writer" is already installed. Import with replace to overwrite it.',
  });
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);

  await userEvent.type(screen.getByRole('textbox', { name: 'Remote skill source' }), 'owner/repo');
  await userEvent.click(screen.getByTestId('skill-import-button'));

  await expect.poll(() => toastError.mock.calls.length).toBe(1);
  const message = String(toastError.mock.calls[0][0]);
  expect(message).toContain('Rename or delete that skill');
  expect(message).not.toContain('replace');
});

test('an imported skill is handed on with its path, so it opens without waiting for the list', async () => {
  vi.mocked(discoverSkillsInSource).mockResolvedValue({ ok: false, error: 'none' } as never);
  const path = '.agents/skills/writer/SKILL.md';
  vi.mocked(importSkill).mockResolvedValue({
    ok: true,
    name: 'writer',
    path,
    alreadyImported: false,
    warnings: [],
  });
  const onImported = vi.fn();
  render(<ImportSkillForm onOpenChange={() => {}} onImported={onImported} />);

  await userEvent.type(screen.getByRole('textbox', { name: 'Remote skill source' }), 'owner/repo');
  await userEvent.click(screen.getByTestId('skill-import-button'));

  await expect
    .poll(() => onImported.mock.calls)
    .toEqual([[{ scope: 'global', name: 'writer', path }]]);
});

test('a name held by an unlisted SKILL.md shows the reason and no advice to rename or delete a skill', async () => {
  vi.mocked(discoverSkillsInSource).mockResolvedValue({ ok: false, error: 'none' } as never);
  const error = 'The name is taken by ~/.agents/skills/writer/SKILL.md.';
  vi.mocked(importSkill).mockResolvedValue({ ok: false, status: 409, heldElsewhere: true, error });
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);

  await userEvent.type(screen.getByRole('textbox', { name: 'Remote skill source' }), 'owner/repo');
  await userEvent.click(screen.getByTestId('skill-import-button'));

  await expect.poll(() => toastError.mock.calls).toEqual([[`Import failed: ${error}`]]);
});

test('the form names its controls and the place a skill is imported to', async () => {
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);

  expect(screen.getByRole('combobox', { name: 'Scope' })).toHaveTextContent('Global');
  expect(screen.getByTestId('skill-import-disclosure').textContent).toContain(
    'Saved into your global skills folder',
  );
  await userEvent.click(screen.getByRole('radio', { name: /Zip file/ }));
  expect(screen.getByLabelText('Choose a skill archive')).toHaveAttribute('type', 'file');
});

test('a source the registry cannot browse is not looked up, so it is never reported missing', async () => {
  vi.mocked(discoverSkillsInSource).mockResolvedValue({ ok: false, error: 'none' } as never);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);
  const input = screen.getByRole('textbox', { name: 'Remote skill source' });

  for (const source of [
    './skills/writer',
    'https://github.com/owner/repo.git',
    'https://www.skills.sh/site/docs.example.com/bad%',
  ]) {
    fireEvent.change(input, { target: { value: source } });
    await act(() => vi.runAllTimersAsync());
    expect(discoverSkillsInSource, source).not.toHaveBeenCalled();
  }

  fireEvent.change(input, { target: { value: 'owner/repo' } });
  await act(() => vi.runAllTimersAsync());
  expect(screen.getByText(/No skill found at that source/)).toBeVisible();
});

test('importing a new source before it is checked never asks for the previous source’s skill', async () => {
  const second = Promise.withResolvers<never>();
  vi.mocked(discoverSkillsInSource)
    .mockResolvedValueOnce({
      ok: true,
      skills: [
        { name: 'writer', description: null },
        { name: 'editor', description: null },
      ],
    } as never)
    .mockReturnValue(second.promise);
  vi.mocked(importSkill).mockResolvedValue({ ok: false, status: 500, error: 'stopped' });
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);
  const input = screen.getByRole('textbox', { name: 'Remote skill source' });
  await userEvent.type(input, 'owner/repo');
  expect(await screen.findByRole('combobox', { name: 'Which skill' })).toHaveTextContent('writer');

  await userEvent.type(input, '-two');
  expect(screen.queryByRole('combobox', { name: 'Which skill' })).toBeNull();
  await userEvent.click(screen.getByTestId('skill-import-button'));

  expect(vi.mocked(importSkill).mock.lastCall).toEqual([
    { source: 'owner/repo-two', scope: 'global' },
  ]);
});

test('the source stays as submitted while its import runs', async () => {
  const running = Promise.withResolvers<Awaited<ReturnType<typeof importSkill>>>();
  vi.mocked(discoverSkillsInSource).mockResolvedValue({ ok: false, error: 'none' } as never);
  vi.mocked(importSkill).mockReturnValue(running.promise);
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);
  const input = screen.getByRole('textbox', { name: 'Remote skill source' });
  await userEvent.type(input, 'owner/repo');
  await userEvent.click(screen.getByTestId('skill-import-button'));

  await userEvent.type(input, '-two');
  expect(input).toHaveValue('owner/repo');
  await userEvent.click(screen.getByText('Zip file'));
  expect(screen.getByRole('radio', { name: /^Remote/ })).toBeChecked();

  running.resolve({ ok: false, status: 500, error: 'stopped' });
  await expect.poll(() => toastError.mock.calls.length).toBe(1);
  await userEvent.type(input, '-two');
  expect(input).toHaveValue('owner/repo-two');
  await userEvent.click(screen.getByText('Zip file'));
  expect(screen.getByRole('radio', { name: /^Zip file/ })).toBeChecked();
});

const several = (...choices: string[]) =>
  ({
    ok: false,
    status: 400,
    error: `Source has multiple skills; pass \`skill\` to choose one. ${choices.join(', ')}`,
    choices,
  }) as const;

const sourceField = () => screen.getByRole('textbox', { name: 'Remote skill source' });

test.each(['https://github.com/owner/repo', 'git@github.com:owner/repo'])(
  'importing %s, which holds several skills, moves to the choice of skill and imports the chosen one',
  async (address) => {
    const onImported = vi.fn();
    vi.mocked(importSkill)
      .mockResolvedValueOnce(several('editor', 'writer'))
      .mockResolvedValue({ ok: true, name: 'writer', alreadyImported: false, warnings: [] });
    render(<ImportSkillForm onOpenChange={() => {}} onImported={onImported} />);
    await browserUserEvent.fill(sourceField(), address);
    await browserUserEvent.click(screen.getByRole('button', { name: 'Import' }));

    const choice = await screen.findByRole('combobox', { name: 'Which skill' });
    expect(choice).toHaveFocus();
    expect(choice).toHaveTextContent('editor');
    expect(choice).toHaveAccessibleDescription(
      'This source bundles several skills — choose the one to import.',
    );
    expect(toastError).not.toHaveBeenCalled();
    expect(onImported).not.toHaveBeenCalled();

    await browserUserEvent.click(choice);
    await browserUserEvent.click(await screen.findByRole('option', { name: 'writer' }));
    await browserUserEvent.click(screen.getByRole('button', { name: 'Import' }));

    await expect.poll(() => onImported.mock.calls).toEqual([[{ scope: 'global', name: 'writer' }]]);
    expect(vi.mocked(importSkill).mock.calls).toEqual([
      [{ source: address, scope: 'global' }],
      [{ source: address, skill: 'writer', scope: 'global' }],
    ]);
    expect(discoverSkillsInSource).not.toHaveBeenCalled();
  },
);

test('a name that several skills share is offered once, and says that Import takes only one of them', async () => {
  vi.mocked(importSkill).mockResolvedValue(several('access', 'configure', 'configure'));
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);
  await browserUserEvent.fill(sourceField(), 'https://github.com/owner/repo');
  await browserUserEvent.click(screen.getByRole('button', { name: 'Import' }));

  const choice = await screen.findByRole('combobox', { name: 'Which skill' });
  expect(choice).toHaveAccessibleDescription(/choose the one to import/);
  await browserUserEvent.click(choice);
  await browserUserEvent.click(await screen.findByRole('option', { name: 'configure' }));

  await expect
    .element(choice)
    .toHaveAccessibleDescription(
      'Several skills here share this name, and Import takes only one of them. To be sure which one you get, download its folder and import that.',
    );
});

test('the skills offered belong to the address that was refused, and are read again once the chosen one is gone', async () => {
  vi.mocked(importSkill)
    .mockResolvedValueOnce(several('editor', 'writer'))
    .mockResolvedValueOnce({ ok: false, status: 404, error: 'Named skill not in source.' })
    .mockResolvedValueOnce(several('author', 'reviewer'))
    .mockResolvedValue({ ok: false, status: 500, error: 'stopped' });
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);
  const send = () => browserUserEvent.click(screen.getByRole('button', { name: 'Import' }));
  const choice = () => screen.queryByRole('combobox', { name: 'Which skill' });
  const address = 'https://github.com/owner/repo';
  await browserUserEvent.fill(sourceField(), address);
  await send();
  await expect.poll(() => choice()?.textContent).toBe('editor');

  await send();
  await expect.poll(() => toastError.mock.calls.length).toBe(1);
  await expect.poll(choice).toBeNull();
  await send();
  await expect.poll(() => choice()?.textContent).toBe('author');

  await browserUserEvent.fill(sourceField(), `${address}-two`);
  await expect.poll(choice).toBeNull();
  await send();
  await expect.poll(() => toastError.mock.calls.length).toBe(2);
  expect(vi.mocked(importSkill).mock.calls).toEqual([
    [{ source: address, scope: 'global' }],
    [{ source: address, skill: 'editor', scope: 'global' }],
    [{ source: address, scope: 'global' }],
    [{ source: `${address}-two`, scope: 'global' }],
  ]);
});

test('a skill that was listed for owner/repo and is gone from it is not asked for again', async () => {
  vi.mocked(discoverSkillsInSource).mockResolvedValue({
    ok: true,
    skills: [
      { name: 'editor', description: null },
      { name: 'writer', description: null },
    ],
  } as never);
  vi.mocked(importSkill)
    .mockResolvedValueOnce({ ok: false, status: 404, error: 'Named skill not in source.' })
    .mockResolvedValue(several('author', 'reviewer'));
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);
  const send = () => browserUserEvent.click(screen.getByRole('button', { name: 'Import' }));
  const choice = () => screen.queryByRole('combobox', { name: 'Which skill' });
  await browserUserEvent.fill(sourceField(), 'owner/repo');
  await expect.poll(() => choice()?.textContent).toBe('editor');

  await send();
  await expect.poll(choice).toBeNull();
  await send();

  await expect.poll(() => choice()?.textContent).toBe('author');
  expect(vi.mocked(importSkill).mock.calls).toEqual([
    [{ source: 'owner/repo', skill: 'editor', scope: 'global' }],
    [{ source: 'owner/repo', scope: 'global' }],
  ]);
});

test('an import sent before the source is checked offers the skills it found, and the late check leaves the choice alone', async () => {
  const checked = Promise.withResolvers<Awaited<ReturnType<typeof discoverSkillsInSource>>>();
  vi.mocked(discoverSkillsInSource).mockReturnValue(checked.promise);
  const answered = Promise.withResolvers<Awaited<ReturnType<typeof importSkill>>>();
  vi.mocked(importSkill)
    .mockReturnValueOnce(answered.promise)
    .mockResolvedValue({ ok: false, status: 500, error: 'stopped' });
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);
  await browserUserEvent.fill(sourceField(), 'owner/repo');
  await expect.poll(() => vi.mocked(discoverSkillsInSource).mock.calls.length).toBe(1);
  await browserUserEvent.click(sourceField());
  await browserUserEvent.keyboard('{Enter}');
  answered.resolve(several('editor', 'writer'));

  const choice = await screen.findByRole('combobox', { name: 'Which skill' });
  expect(screen.queryByText('Checking source')).toBeNull();
  await browserUserEvent.click(choice);
  await browserUserEvent.click(await screen.findByRole('option', { name: 'writer' }));
  await act(async () => {
    checked.resolve({ ok: true, skills: [{ name: 'listed-only', description: null }] });
  });

  expect(choice).toHaveTextContent('writer');
  expect(screen.queryByText(/Found one skill/)).toBeNull();
  await browserUserEvent.click(screen.getByRole('button', { name: 'Import' }));
  expect(vi.mocked(importSkill).mock.lastCall).toEqual([
    { source: 'owner/repo', skill: 'writer', scope: 'global' },
  ]);
});

test('Import keeps the focus while it works and after a source that cannot be reached, to try again', async () => {
  const answered = Promise.withResolvers<Awaited<ReturnType<typeof importSkill>>>();
  vi.mocked(importSkill).mockReturnValue(answered.promise);
  render(<ImportSkillForm onOpenChange={() => {}} onImported={() => {}} />);
  await browserUserEvent.fill(
    screen.getByRole('textbox', { name: 'Remote skill source' }),
    'https://git.example.test/team/skills.git',
  );
  const send = screen.getByRole('button', { name: 'Import' });
  await browserUserEvent.click(send);
  await expect.element(send).toHaveTextContent('Importing');
  await browserUserEvent.keyboard('{Enter}');
  expect(send).toHaveFocus();

  answered.resolve({ ok: false, status: 400, error: 'git clone failed' });
  await expect.poll(() => send.textContent).toBe('Import');
  expect(send).toHaveFocus();
  expect(importSkill).toHaveBeenCalledTimes(1);

  await browserUserEvent.keyboard('{Enter}');
  expect(importSkill).toHaveBeenCalledTimes(2);
});
