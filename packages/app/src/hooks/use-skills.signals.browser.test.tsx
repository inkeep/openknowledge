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
import { advanceTime, useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import { useSkills } from './use-skills';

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
  const brain = serveBrain([brainSkill('old')]);
  render(<Probe />);
  await vi.waitFor(() => expect(shown()).toBe('old'), { timeout: 5000 });
  useControlledTime();

  const reads = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  let started = 0;
  let name = 'old';
  brain.answer('brains.skills.list', async () => {
    const snapshot = skillsPage([brainSkill(name)]);
    const read = reads[started++];
    if (read) await read.promise;
    return snapshot;
  });

  act(() => emitDocumentsChanged(['files']));
  await advanceTime(300);
  for (const [index, read] of reads.entries()) {
    await vi.waitFor(() => expect(started).toBe(index + 1));
    name = `written-${index + 1}`;
    act(() => emitDocumentsChanged(['files']));
    await advanceTime(300);
    read.resolve();
  }
  await advanceTime(1500);
  await vi.waitFor(() => expect(shown()).toBe('written-4'));

  cleanup();
  render(<Probe />);
  await vi.waitFor(() => expect(shown()).toBe(name), { timeout: 4000 });
});
