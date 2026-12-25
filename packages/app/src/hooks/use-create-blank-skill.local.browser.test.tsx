import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import type { Notice } from '@/lib/toast';
import {
  type BrainStandIn,
  brainSkill,
  refuse,
  serveBrain,
  skillsPage,
} from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

let skillsState: { status: string; data?: unknown[] } = { status: 'ready', data: [] };
vi.mock('@/hooks/use-skills', () => ({ useSkills: () => skillsState }));

const opened: Array<[string, string]> = [];
vi.mock('@/hooks/use-open-skill', () => ({
  useOpenSkill: () => (scope: string, name: string) => {
    opened.push([scope, name]);
  },
}));

const toastError = vi.fn();
vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: ({ title, tone }: Notice) => {
        if (tone === 'error') toastError(title);
      },
    },
  };
});

let brain: BrainStandIn;
let endpoint: ReturnType<typeof serveDeviceSkills>;
const saved = () =>
  brain.sent('brains.skills.replace').map(({ url }) => url.pathname.split('/').at(-1));

const { useCreateBlankSkill } = await import('./use-create-blank-skill');

const entry = (name: string) => ({
  name,
  scope: 'project',
  path: `.agents/skills/${name}/SKILL.md`,
  installed: true,
  hosts: ['agents'],
});

let createBlank: ReturnType<typeof useCreateBlankSkill>['createBlank'];
function Harness() {
  const hook = useCreateBlankSkill();
  createBlank = hook.createBlank;
  return null;
}

beforeEach(() => {
  opened.length = 0;
  toastError.mockClear();
  skillsState = { status: 'ready', data: [] };
  brain = serveBrain();
  brain.answer('brains.skills.replace', (request) =>
    brainSkill(new URL(request.url).pathname.split('/').at(-1) ?? ''),
  );
  endpoint = serveDeviceSkills();
});

afterEach(cleanup);

test('an unresolved list is resolved before naming, not assumed empty', async () => {
  skillsState = { status: 'loading' };
  brain.answerSkills([brainSkill('new-skill'), brainSkill('new-skill-2')]);
  render(<Harness />);

  await act(async () => {
    await createBlank('project');
  });

  expect(brain.sent('brains.skills.list')).toHaveLength(1);
  expect(saved()).toEqual(['new-skill-3']);
});

test('a ready list is trusted without a second round trip', async () => {
  skillsState = { status: 'ready', data: [entry('new-skill')] };
  render(<Harness />);

  await act(async () => {
    await createBlank('project');
  });

  expect(brain.sent('brains.skills.list')).toEqual([]);
  expect(saved()).toEqual(['new-skill-2']);
});

test('a list that cannot be read refuses to create rather than guessing a name', async () => {
  skillsState = { status: 'loading' };
  brain.answer('brains.skills.list', () => refuse('INTERNAL_SERVER_ERROR', 'Broken.'));
  render(<Harness />);

  await act(async () => {
    await createBlank('project');
  });

  expect(saved()).toEqual([]);
  expect(opened).toEqual([]);
  expect(toastError).toHaveBeenCalledWith("Couldn't create skill: Broken.");
});

test('the created skill is opened', async () => {
  render(<Harness />);
  await act(async () => {
    await createBlank('project');
  });
  expect(opened).toEqual([['project', 'new-skill']]);
});

test('the scope being created for is the scope that gets listed', async () => {
  skillsState = { status: 'loading' };
  const created: unknown[] = [];
  endpoint.answerLocal('device.skills.list', () => skillsPage([deviceSkill('new-skill')]));
  endpoint.answerLocal('device.skills.replace', async (request) => {
    created.push(new URL(request.url).pathname.split('/').at(-1));
    return deviceSkill('new-skill-2');
  });
  render(<Harness />);

  await act(async () => {
    await createBlank('global');
  });

  expect(brain.sent('brains.skills.list')).toEqual([]);
  expect(created).toEqual(['new-skill-2']);
});

test('a failed save never opens a tab for the skill that was not created', async () => {
  brain.answer('brains.skills.replace', () => refuse('STORAGE_FULL', 'disk full'));
  render(<Harness />);

  await act(async () => {
    await createBlank('project');
  });

  expect(opened).toEqual([]);
  expect(toastError).toHaveBeenCalled();
});
