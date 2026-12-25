import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  brainSkill,
  serveBrain,
  settleRequests,
  skillsPage,
} from '@/test-utils/brain-stand-in.test-helper';
import { useSkills } from './use-skills';

const pause = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
function Probe() {
  const state = useSkills();
  return (
    <div data-testid="p">
      {state.status === 'ready' ? state.data.map(({ name }) => name).join(',') : state.status}
    </div>
  );
}
const shown = () => document.querySelector('[data-testid="p"]')?.textContent;
beforeEach(() => {
  switchBrainScope(getBrainScope());
  setBrainRuntime(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  switchBrainScope(getBrainScope());
});

test('a Global skill added while no brain was open is in the list of the next brain opened', async () => {
  serveBrain([brainSkill('triage')]);
  const endpoint = serveDeviceSkills([deviceSkill('old-global')]);
  const first = render(<Probe />);
  await vi.waitFor(() => expect(shown()).toBe('triage,old-global'), { timeout: 4000 });
  first.unmount();
  switchBrainScope(getBrainScope());
  endpoint.answerLocal('device.skills.list', () => ({
    items: [deviceSkill('old-global'), deviceSkill('added-meanwhile')],
    nextCursor: null,
    etag: null,
    hostAliases: {},
  }));
  render(<Probe />);
  await vi.waitFor(() => expect(shown()).toBe('triage,old-global,added-meanwhile'), {
    timeout: 4000,
  });
});

test('a signal on a channel other than files reads no skills again', async () => {
  const brain = serveBrain([brainSkill('kept')]);
  render(<Probe />);
  await vi.waitFor(() => expect(shown()).toBe('kept'), { timeout: 4000 });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  emitDocumentsChanged(['backlinks']);
  await act(() => vi.advanceTimersByTimeAsync(400));
  await act(settleRequests);
  expect(brain.sent('brains.skills.list')).toHaveLength(1);
});

test('an agent that writes through four reads in a row: a list opened later shows what it wrote', async () => {
  const brain = serveBrain();
  let reads = 0;
  let writing = false;
  let name = 'old';
  brain.answer('brains.skills.list', async () => {
    reads += 1;
    const answer = skillsPage([brainSkill(name)]);
    if (!writing) return answer;
    await new Promise((resolve) => setTimeout(resolve, 100));
    name = `written-${reads}`;
    emitDocumentsChanged(['files']);
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (reads >= 5) writing = false;
    return answer;
  });
  render(<Probe />);
  await vi.waitFor(() => expect(shown()).toBe('old'), { timeout: 5000 });
  await pause(300);
  writing = true;
  act(() => emitDocumentsChanged(['files']));
  await vi.waitFor(() => expect(writing).toBe(false), { timeout: 8000 });
  await pause(1500);
  cleanup();
  render(<Probe />);
  await vi.waitFor(() => expect(shown()).toBe(name), { timeout: 4000 });
});
