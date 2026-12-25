import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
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

  running.resolve({ ok: false, status: 500, error: 'stopped' });
  await expect.poll(() => toastError.mock.calls.length).toBe(1);
  await userEvent.type(input, '-two');
  expect(input).toHaveValue('owner/repo-two');
});
