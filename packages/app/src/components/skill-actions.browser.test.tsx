import { I18nProvider } from '@lingui/react';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import type { Notice } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';

const toastWarning = vi.fn<(notice: Notice) => void>();
const toastSuccess = vi.fn<(notice: Notice) => void>();
const toastError = vi.fn<(notice: Notice) => void>();
const reimportSkillsBulk = vi.fn();

vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'error') toastError(notice);
        if (notice.tone === 'warning') toastWarning(notice);
        if (notice.tone === 'success') toastSuccess(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

vi.doMock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));

vi.doMock('@/lib/skills-api', async (importOriginal) => {
  const api = await importOriginal<typeof import('@/lib/skills-api')>();
  return {
    ...api,
    reimportSkillsBulk: reimportSkillsBulk.mockImplementation(api.reimportSkillsBulk),
  };
});

const { useSkillActions } = await import('./skill-actions');

const { toast } = await import('@/lib/toast');
const { BaseToaster } = await import('@/components/ui/base-toast');
const { shownNotices } = await import('@/components/ui/base-toast.test-helper');
const { deviceSkill, serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
const { refuse, serveBrain } = await import('@/test-utils/brain-stand-in.test-helper');

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.clearAllMocks();
});

const acmeSkill: typeof deviceSkill = (name, fields) =>
  deviceSkill(name, {
    origin: {
      source: 'acme/tools',
      publisher: null,
      skill: null,
      marketplaceUrl: null,
      importedAt: '2026-12-06T00:00:00.000Z',
      autoUpdate: null,
    },
    ...fields,
  });

describe('updating every skill from one source', () => {
  test.each(['project', 'global'] as const)(
    'keeps an edit saved during the group update and names that skill in %s, for as long as that scope is shown',
    async (scope) => {
      const reader = acmeSkill('reader');
      const brain = serveBrain();
      const device = serveDeviceSkills();
      let edited = false;
      const read = ({ url }: Request) =>
        url.endsWith('/writer') ? acmeSkill('writer', { modified: edited }) : reader;
      const update = () => {
        edited = true;
        return { ...reader, source: 'acme/tools', updated: true };
      };
      brain.answer('brains.skills.get', read);
      device.answerLocal('device.skills.get', read);
      brain.answer('brains.skills.reimport', update);
      device.answerLocal('device.skills.reimport', update);
      const { result } = renderHook(() => useSkillActions(), { wrapper: Locale });

      await act(() =>
        result.current.updateAllFromSource({
          scope,
          skills: [{ name: 'reader' }, { name: 'writer' }],
          sourceLabel: 'acme/tools',
        }),
      );

      const notice = page.getByRole('dialog');
      await expect.element(notice).toBeVisible();
      const requests = [...brain.requests, ...device.requests]
        .map(({ url }) => url.pathname)
        .filter((path) => path.endsWith('/reimport'));
      expect(requests).toEqual([expect.stringMatching(/\/reader\/reimport$/)]);
      expect(shownNotices()).toEqual([
        {
          title: 'acme/tools: 1 updated, 0 already up to date',
          description:
            scope === 'project'
              ? 'Skipped writer to keep local edits. To replace those edits, open each skill and choose Update when available.'
              : 'Skipped writer to keep local edits. For a newer version, rename each edited skill and import it again.',
          type: 'warning',
        },
      ]);
      await act(async () => switchBrainScope({ brainPath: null }));
      expect(shownNotices()).toHaveLength(scope === 'project' ? 0 : 1);
    },
  );

  test.each(['project', 'global'] as const)(
    'names every skill that was marked at the click or is edited by its turn when none can be updated in %s',
    async (scope) => {
      const brain = serveBrain();
      const device = serveDeviceSkills();
      const lookedAt = ({ url }: Request) =>
        url.endsWith('/reader') ? acmeSkill('reader', { modified: true }) : acmeSkill('writer');
      brain.answer('brains.skills.get', lookedAt);
      device.answerLocal('device.skills.get', lookedAt);
      const { result } = renderHook(() => useSkillActions(), { wrapper: Locale });
      await act(() =>
        result.current.updateAllFromSource({
          scope,
          skills: [{ name: 'writer', modified: true }, { name: 'reader' }],
          sourceLabel: 'acme/tools',
        }),
      );
      expect(brain.sent('brains.skills.reimport')).toEqual([]);
      expect(device.requests.filter((request) => request.method === 'POST')).toEqual([]);
      expect(shownNotices()).toEqual([
        expect.objectContaining({
          title: 'Skipped writer and reader to keep local edits.',
          type: 'warning',
        }),
      ]);
    },
  );

  test('sends no update and says nothing once the brain is left', async () => {
    const brain = serveBrain();
    const checked = Promise.withResolvers<ReturnType<typeof deviceSkill>>();
    brain.answer('brains.skills.get', () => checked.promise);
    const { result } = renderHook(() => useSkillActions(), { wrapper: Locale });
    const ended = result.current.updateAllFromSource({
      scope: 'project',
      skills: [{ name: 'writer' }, { name: 'reader' }],
      sourceLabel: 'acme/tools',
    });
    await expect.poll(() => brain.sent('brains.skills.get')).toHaveLength(1);
    await act(async () => switchBrainScope({ brainPath: null }));

    checked.resolve(acmeSkill('writer'));
    await act(() => ended);

    expect(brain.sent('brains.skills.reimport')).toEqual([]);
    expect(shownNotices()).toEqual([]);
  });

  test.each([
    { check: 'its source is not known', answer: () => deviceSkill('writer') },
    { check: 'the check fails', answer: () => refuse('INTERNAL_SERVER_ERROR', 'Broken.') },
    {
      check: 'the check gets no answer',
      answer: () => Promise.reject(new TypeError('Failed to fetch')),
    },
  ])('sends no update for a skill when $check, and says that it failed', async ({ answer }) => {
    const brain = serveBrain();
    brain.answer('brains.skills.get', answer);
    const { result } = renderHook(() => useSkillActions(), { wrapper: Locale });

    await act(() =>
      result.current.updateAllFromSource({
        scope: 'project',
        skills: [{ name: 'writer' }],
        sourceLabel: 'acme/tools',
      }),
    );

    expect(brain.sent('brains.skills.reimport')).toEqual([]);
    expect(shownNotices()).toEqual([
      expect.objectContaining({ title: expect.stringContaining('1 failed'), type: 'warning' }),
    ]);
  });

  test('shows each warning the rows carry once, after the update count', async () => {
    const unrecorded =
      'writer was updated, but its new version could not be recorded in .openknowledge/skills-lock.json.';
    const shared = 'Skill descriptions over 1024 characters are cut short by some agents.';
    reimportSkillsBulk.mockResolvedValueOnce({
      ok: true,
      updated: 2,
      upToDate: 0,
      failed: 0,
      results: [
        {
          requested: 'writer',
          status: 'updated',
          source: 'acme/tools',
          warnings: [unrecorded, shared],
          warningCodes: [],
        },
        {
          requested: 'reader',
          status: 'updated',
          source: 'acme/tools',
          warnings: [shared],
          warningCodes: [],
        },
      ],
    });
    const { result } = renderHook(() => useSkillActions(), { wrapper: Locale });

    await act(() =>
      result.current.updateAllFromSource({
        scope: 'project',
        skills: [{ name: 'writer' }, { name: 'reader' }],
        sourceLabel: 'acme/tools',
      }),
    );

    expect(toastWarning.mock.calls.map(([{ title }]) => title)).toEqual([unrecorded, shared]);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess.mock.invocationCallOrder[0]).toBeLessThan(
      toastWarning.mock.invocationCallOrder[0] ?? 0,
    );
    expect(toastError).not.toHaveBeenCalled();
  });

  test('names a skill without a reason last, so that it does not seem to share the reason of others', async () => {
    const tooLarge = 'This skill is too large.';
    reimportSkillsBulk.mockResolvedValueOnce({
      ok: true,
      updated: 0,
      upToDate: 0,
      results: [
        { requested: 'gone', status: 'not-found', warnings: [] },
        { requested: 'writer', status: 'failed', error: tooLarge, warnings: [] },
        { requested: 'reader', status: 'failed', error: tooLarge, warnings: [] },
      ],
    });
    const { result } = renderHook(() => useSkillActions(), { wrapper: Locale });

    await act(() =>
      result.current.updateAllFromSource({
        scope: 'project',
        skills: [{ name: 'gone' }, { name: 'writer' }, { name: 'reader' }],
        sourceLabel: 'acme/tools',
      }),
    );

    expect(toastWarning.mock.calls.map(([{ title }]) => renderedMessageText(title))).toEqual([
      'acme/tools: 0 updated, 0 already up to date, 3 failed — writer, reader (This skill is too large.), gone',
    ]);
  });
});

function Locale({ children }: PropsWithChildren) {
  return (
    <I18nProvider i18n={i18n}>
      {children}
      <BaseToaster />
    </I18nProvider>
  );
}
