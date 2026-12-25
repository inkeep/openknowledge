import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { skillFileTabId } from '@/editor/editor-tabs';
import { readSkillList } from '@/lib/data/skill-lists';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { skillFileFromHash, skillPreviewFromHash } from '@/lib/doc-hash';
import { useOpenSkill } from './use-open-skill';

const { openTarget, openTabs, skills } = vi.hoisted(() => ({
  openTarget: vi.fn(),
  openTabs: { current: [] as string[] },
  skills: { current: [] as SkillsListEntry[] },
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTarget, openTabs: openTabs.current }),
}));
vi.mock('@/hooks/use-skills', () => ({
  useSkills: () => ({ status: 'ready', data: skills.current }),
}));

const entry = {
  scope: 'project' as const,
  name: 'hidden',
  path: '.claude/skills/hidden/SKILL.md',
  installed: true,
  hosts: [],
};
afterEach(() => {
  cleanup();
  openTarget.mockClear();
  skills.current = [];
  openTabs.current = [];
  window.history.replaceState(null, '', window.location.pathname);
});

describe('useOpenSkill symlinked-bundle routing', () => {
  test('a symlinked skill opens its read-only linked preview, not the source doc', () => {
    skills.current = [
      {
        ...entry,
        name: 'adding-env-variables',
        path: '.agents/skills/adding-env-variables/SKILL.md',
        canonicalPath: 'public/agents/plugins/agents/skills/adding-env-variables/SKILL.md',
        absolutePath: '/repo/public/agents/plugins/agents/skills/adding-env-variables/SKILL.md',
      },
    ];
    const { result } = renderHook(() => useOpenSkill());
    result.current('project', 'adding-env-variables');

    expect(openTarget).not.toHaveBeenCalled();
    const hash = decodeURIComponent(window.location.hash);
    expect(hash.startsWith('#/__skill-preview__/linked/')).toBe(true);
    expect(hash).toContain('/repo/public/agents/plugins/agents/skills/adding-env-variables');
    expect(hash).not.toContain('SKILL.md');
  });

  test('an ordinary in-place skill still opens its live doc', () => {
    skills.current = [{ ...entry, absolutePath: '/repo/.claude/skills/hidden/SKILL.md' }];
    const { result } = renderHook(() => useOpenSkill());
    result.current('project', 'hidden');

    expect(openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ documentPath: '.claude/skills/hidden/SKILL.md' }),
      { disposition: 'permanent' },
    );
  });

  test('a managed built-in opens its read-only builtin preview, never the live doc', () => {
    skills.current = [
      {
        ...entry,
        managed: true,
        canonicalPath: 'somewhere/else/SKILL.md',
        absolutePath: '/abs/somewhere/else/SKILL.md',
      },
    ];
    const { result } = renderHook(() => useOpenSkill());
    result.current('project', 'hidden');

    const hash = decodeURIComponent(window.location.hash);
    expect(hash).toContain('/builtin/');
    expect(hash).toContain('/abs/somewhere/else');
    expect(hash).not.toContain('/linked/');
    expect(openTarget).not.toHaveBeenCalled();
  });

  test('a managed built-in installed in a project store opens the builtin preview of that copy', () => {
    skills.current = [
      {
        ...entry,
        name: 'openknowledge',
        path: '.claude/skills/openknowledge/SKILL.md',
        managed: true,
      },
    ];
    const { result } = renderHook(() => useOpenSkill());
    result.current('project', 'openknowledge');

    expect(skillPreviewFromHash(window.location.hash)).toEqual({
      flavor: 'builtin',
      source: '.claude/skills/openknowledge',
      name: 'openknowledge',
      subtitle: '',
      level: 'project',
    });
    expect(openTarget).not.toHaveBeenCalled();
  });
});

describe('useOpenSkill on a Global skill', () => {
  const opened = (host?: string) => [
    expect.objectContaining({
      kind: 'skill-file',
      target: `global/pdf${host === undefined ? '' : `:${host}`}/SKILL.md`,
    }),
    { disposition: 'permanent' },
  ];
  const listed: SkillsListEntry = {
    ...entry,
    scope: 'global',
    name: 'pdf',
    path: '.claude/skills/pdf/SKILL.md',
    hosts: ['claude'],
  };

  test('a listed skill already open in a tab that names no tool goes back to that tab', () => {
    skills.current = [listed];
    openTabs.current = [skillFileTabId({ scope: 'global', name: 'pdf', path: 'SKILL.md' })];
    const { result } = renderHook(() => useOpenSkill());
    result.current('global', 'pdf');

    expect(openTarget.mock.calls).toEqual([opened()]);
  });

  test('a listed skill opens in a tab that names its one copy', () => {
    skills.current = [listed];
    const { result } = renderHook(() => useOpenSkill());
    result.current('global', 'pdf');

    expect(openTarget.mock.calls).toEqual([opened('claude')]);
    expect(skillFileFromHash(window.location.hash)).toMatchObject({ name: 'pdf', host: 'claude' });
  });

  test('a skill made a moment ago opens in a tab that names the copy it was made in', () => {
    const { result } = renderHook(() => useOpenSkill());
    result.current('global', 'pdf', { path: '.agents/skills/pdf/SKILL.md' });

    expect(openTarget.mock.calls).toEqual([opened('agents')]);
  });

  test('a skill the list does not show yet opens in a tab that names the copy a fresh list has', async () => {
    serveDeviceSkills([deviceSkill('pdf')]);
    const { result } = renderHook(() => useOpenSkill());
    result.current('global', 'pdf');

    await vi.waitFor(() => expect(openTarget.mock.calls).toEqual([opened('agents')]));
  });

  test('a skill the list does not show yet does not open once the person has gone elsewhere', async () => {
    const answer = Promise.withResolvers<void>();
    const endpoint = serveDeviceSkills();
    endpoint.answerLocal('device.skills.list', async () => {
      await answer.promise;
      return { items: [deviceSkill('pdf')], nextCursor: null, etag: null, hostAliases: {} };
    });
    const { result } = renderHook(() => useOpenSkill());
    result.current('global', 'pdf');
    const read = readSkillList('global');
    window.history.pushState(null, '', '#/elsewhere');
    answer.resolve();

    expect((await read).skills.map(({ name }) => name)).toEqual(['pdf']);
    await new Promise((resolve) => setTimeout(resolve));
    expect(openTarget).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('#/elsewhere');
  });
});
