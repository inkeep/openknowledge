import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { serveBrain, settleRequests } from '@/test-utils/brain-stand-in.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const openTarget = vi.hoisted(() => vi.fn());
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTabs: [], openTarget, providerPool: null }),
}));
const { useOpenSkill } = await import('./use-open-skill');
const { useSkills } = await import('./use-skills');
const { useCreateBlankSkill } = await import('./use-create-blank-skill');

beforeEach(() => {
  switchBrainScope({ brainPath: '/projects/atlas' });
  setBrainRuntime(true);
  openTarget.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
});

function toasts() {
  const shown: string[] = [];
  vi.spyOn(toast, 'show').mockImplementation(((notice: { title: never }) => {
    shown.push(renderedMessageText(notice.title));
  }) as never);
  return shown;
}

function leaveForAnotherBrain() {
  act(() => {
    switchBrainScope({ brainPath: '/projects/binder' });
    setBrowserBrainId('c2169a0e-0f79-4df5-99a2-13fbc7ea1bf5');
  });
}

test('opening a skill whose list read is cut by a brain switch says nothing in the next brain', async () => {
  const shown = toasts();
  const brain = serveBrain();
  const lists = () => brain.sent('brains.skills.list');
  let open: ReturnType<typeof useOpenSkill> | undefined;
  function Harness() {
    open = useOpenSkill();
    return <p>{useSkills().status}</p>;
  }
  renderWithI18n(<Harness />);
  await screen.findByText('ready');
  brain.answer('brains.skills.list', () => new Promise(() => {}));
  const before = lists().length;
  act(() => open?.('project', 'drafting'));
  await vi.waitFor(() => expect(lists().length).toBeGreaterThan(before));
  leaveForAnotherBrain();
  await act(settleRequests);
  expect(shown).toEqual([]);
});

test('creating a skill whose list read is cut by a brain switch says nothing in the next brain', async () => {
  const shown = toasts();
  const brain = serveBrain();
  brain.answer('brains.skills.list', () => new Promise(() => {}));
  let create: ReturnType<typeof useCreateBlankSkill>['createBlank'] | undefined;
  function Harness() {
    const { createBlank, creating } = useCreateBlankSkill();
    create = createBlank;
    return <p>{creating ? 'creating' : 'idle'}</p>;
  }
  renderWithI18n(<Harness />);
  await vi.waitFor(() => expect(brain.sent('brains.skills.list')).toHaveLength(1));
  act(() => void create?.('project', { name: 'notes' }));
  await screen.findByText('creating');
  leaveForAnotherBrain();
  await screen.findByText('idle');
  await act(settleRequests);
  expect(shown).toEqual([]);
});
