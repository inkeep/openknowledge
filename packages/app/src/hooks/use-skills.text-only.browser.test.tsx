import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import type { DeviceSkill } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import * as api from '@/lib/skills-api';
import {
  type BrainStandIn,
  brainSkill,
  refuse,
  serveBrain,
  skillsPage,
} from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { useCreateBlankSkill } from './use-create-blank-skill';
import { useOpenSkill } from './use-open-skill';
import { useReconcileSkillTabs } from './use-reconcile-skill-tabs';
import { useSkills } from './use-skills';

const openTarget = vi.fn();
const closeDocument = vi.fn();
let openTabs: string[] = [];
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    openTarget,
    closeDocument,
    openTabs,
    activePath: null,
    collabUrl: null,
  }),
}));

const entry = (name: string, hosts: string[] = ['claude']): DeviceSkill =>
  brainSkill(name, { path: `.claude/skills/${name}/SKILL.md`, hosts });

let listed: DeviceSkill[] = [];
let refusal: (() => Response) | null = null;
let brain: BrainStandIn;

function brainServer(): void {
  brain = serveBrain();
  brain.answer('brains.skills.list', () => refusal?.() ?? skillsPage(listed));
  brain.answer('brains.skills.replace', (request) => {
    const created = entry(new URL(request.url).pathname.split('/').at(-1) ?? '');
    listed = [...listed, created];
    return created;
  });
  brain.answer('brains.skills.moveToAgents', () => {
    const [moved, ...rest] = listed;
    if (moved === undefined) return refuse('NOT_FOUND', 'Skill not found.');
    const linked = { ...moved, hosts: ['agents', 'claude'], symlinkedHosts: ['claude'] };
    listed = [linked, ...rest];
    return { ...linked, moved: true };
  });
  brain.answer('brains.skills.import', async (request) => {
    const { skill }: { skill: string } = await request.json();
    listed = [...listed, entry(skill)];
    return { ...entry(skill), outcome: 'created' };
  });
  brain.answer('brains.skills.delete', () => {
    listed = listed.filter(({ name }) => name !== 'pdf');
    return { existed: true, skill: null, trashEntry: null };
  });
}

function Probe() {
  const state = useSkills();
  return (
    <div data-testid="skills">
      {state.status === 'ready'
        ? `ready:${state.data.map((s) => `${s.name}@${s.hosts.join('+')}`).join(',')}`
        : state.status === 'error'
          ? `error:${state.message}`
          : state.status}
    </div>
  );
}

const shown = () => screen.getByTestId('skills').textContent;

describe('Skills Studio data on the text-only runtime', () => {
  beforeEach(() => {
    switchBrainScope(getBrainScope());
    setBrainRuntime(true);
    listed = [entry('pdf')];
    refusal = null;
    openTarget.mockClear();
    closeDocument.mockClear();
    openTabs = [];
    brainServer();
  });

  afterEach(() => {
    cleanup();
    setBrainRuntime(false);
    switchBrainScope(getBrainScope());
  });

  test('the skills list loads from the project server instead of staying switched off', async () => {
    renderWithI18n(<Probe />);
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude'));
    expect(brain.sent('brains.skills.list')).toHaveLength(1);
  });

  test('a server without skill routes (501) reads as no skills, not as a broken response', async () => {
    refusal = () => refuse('NOT_IMPLEMENTED', 'Feature disabled');
    renderWithI18n(<Probe />);
    await waitFor(() => expect(shown()).toBe('ready:'));
  });

  test('a server error other than 501 still surfaces as an error', async () => {
    refusal = () => refuse('INTERNAL_SERVER_ERROR', 'Broken');
    renderWithI18n(<Probe />);
    await waitFor(() => expect(shown()?.startsWith('error:')).toBe(true));
  });

  test('New skill updates the project, opens its SKILL.md as a project document, and the list refreshes', async () => {
    let create: ReturnType<typeof useCreateBlankSkill>['createBlank'] | undefined;
    function Creator() {
      create = useCreateBlankSkill().createBlank;
      return null;
    }
    renderWithI18n(
      <>
        <Probe />
        <Creator />
      </>,
    );
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude'));
    await act(async () => {
      await create?.('project', { name: 'notes', description: 'Take notes.' });
    });
    expect(brain.sent('brains.skills.replace').map(({ body }) => body)).toEqual([
      {
        createOnly: true,
        frontmatter: { name: 'notes', description: 'Take notes.' },
        body: '',
      },
    ]);
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude,notes@claude'));
    expect(openTarget).toHaveBeenCalledWith(
      {
        kind: 'doc',
        target: '.claude/skills/notes/SKILL.md',
        documentPath: '.claude/skills/notes/SKILL.md',
        view: 'studio',
      },
      { disposition: 'permanent' },
    );
  });

  test('opening a listed skill opens its SKILL.md as an ordinary project document, where version history lives', async () => {
    let open: ReturnType<typeof useOpenSkill> | undefined;
    function Opener() {
      open = useOpenSkill();
      return null;
    }
    renderWithI18n(
      <>
        <Probe />
        <Opener />
      </>,
    );
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude'));
    act(() => open?.('project', 'pdf', { path: '.claude/skills/pdf/SKILL.md' }));
    expect(openTarget).toHaveBeenCalledWith(
      {
        kind: 'doc',
        target: '.claude/skills/pdf/SKILL.md',
        documentPath: '.claude/skills/pdf/SKILL.md',
        view: 'studio',
      },
      { disposition: 'permanent' },
    );
  });

  test('an open tab for a skill deleted elsewhere is closed once the list no longer has it', async () => {
    openTabs = ['.claude/skills/pdf/SKILL.md', '.claude/skills/gone/SKILL.md'];
    function Reconciler() {
      useReconcileSkillTabs();
      return null;
    }
    renderWithI18n(<Reconciler />);
    await waitFor(() => expect(closeDocument).toHaveBeenCalledWith('.claude/skills/gone/SKILL.md'));
    expect(closeDocument).not.toHaveBeenCalledWith('.claude/skills/pdf/SKILL.md');
  });

  test("a move to .agents, an import and a delete reach the brain's server and the list follows each write", async () => {
    renderWithI18n(<Probe />);
    await waitFor(() => expect(shown()).toBe('ready:pdf@claude'));

    await act(async () => {
      expect((await api.installSkill({ scope: 'project', name: 'pdf' })).ok).toBe(true);
    });
    expect(brain.sent('brains.skills.moveToAgents')).toHaveLength(1);
    await waitFor(() => expect(shown()).toBe('ready:pdf@agents+claude'));

    await act(async () => {
      expect(
        (await api.importSkill({ source: 'acme/skills', skill: 'lint', scope: 'project' })).ok,
      ).toBe(true);
    });
    expect(brain.sent('brains.skills.import').map(({ body }) => body)).toEqual([
      { source: 'acme/skills', skill: 'lint' },
    ]);
    await waitFor(() => expect(shown()).toBe('ready:pdf@agents+claude,lint@claude'));

    await act(async () => {
      const copy = { host: undefined, path: '.claude/skills/pdf/SKILL.md' };
      expect((await api.deleteSkill('project', 'pdf', copy)).ok).toBe(true);
    });
    expect(brain.sent('brains.skills.delete')).toHaveLength(1);
    await waitFor(() => expect(shown()).toBe('ready:lint@claude'));
  });
});
