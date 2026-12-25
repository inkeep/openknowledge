import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import type { Notice } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const state = vi.hoisted(() => ({
  skills: {} as Record<string, unknown>,
  saved: [] as string[],
  toastError: [] as string[],
}));

vi.mock('@/hooks/use-skills', () => ({ useSkills: () => state.skills }));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));
vi.mock('@/lib/toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/toast')>()),
  toast: {
    show: ({ title, tone }: Notice) => {
      if (tone === 'error') state.toastError.push(renderedMessageText(title));
    },
  },
}));
const { useCreateBlankSkill } = await import('./use-create-blank-skill');

let endpoint: ReturnType<typeof serveDeviceSkills>;
const listReads = () =>
  endpoint.requests.filter(
    ({ method, url }) => method === 'GET' && url.pathname.endsWith('/skills'),
  );

let createBlank: ReturnType<typeof useCreateBlankSkill>['createBlank'];
function Harness() {
  createBlank = useCreateBlankSkill().createBlank;
  return null;
}

beforeEach(() => {
  state.saved.length = 0;
  state.toastError.length = 0;
  endpoint = serveDeviceSkills([deviceSkill('reviewer')]);
  endpoint.answerLocal('device.skills.replace', (request) => {
    const name = new URL(request.url).pathname.split('/').at(-1) ?? '';
    state.saved.push(name);
    return deviceSkill(name);
  });
});

afterEach(cleanup);

test.each([
  { when: 'while the Global list is still loading', machinePending: true, machineError: null },
  { when: 'after the Global list failed to load', machinePending: false, machineError: 'timeout' },
])(
  'naming a new Global skill after an existing one $when refuses instead of overwriting it',
  async ({ machinePending, machineError }) => {
    state.skills = { status: 'ready', data: [], machinePending, machineError };
    render(<Harness />);

    let created: boolean | undefined;
    await act(async () => {
      created = await createBlank('global', { name: 'reviewer' });
    });

    expect(created).toBe(false);
    expect(listReads()).toHaveLength(1);
    expect(state.saved).toEqual([]);
    expect(state.toastError).toEqual(['A skill named reviewer already exists here']);
  },
);

test('a free Global name is created once a fresh list confirms it is free', async () => {
  state.skills = { status: 'ready', data: [], machinePending: true, machineError: null };
  render(<Harness />);

  let created: boolean | undefined;
  await act(async () => {
    created = await createBlank('global', { name: 'writer' });
  });

  expect(created).toBe(true);
  expect(listReads()).toHaveLength(1);
  expect(state.saved).toEqual(['writer']);
});
