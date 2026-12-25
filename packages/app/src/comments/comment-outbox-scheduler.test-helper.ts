import { waitFor } from '@testing-library/react';
import { expect } from 'vitest';
import type {
  OutboxSchedulerEventKind,
  stepOutboxScheduler,
} from './machines/outbox-scheduler-machine';

type SchedulerMachine = typeof import('./machines/outbox-scheduler-machine');

const schedulerSteps: (ReturnType<typeof stepOutboxScheduler> & {
  event: OutboxSchedulerEventKind;
})[] = [];

export function recordSchedulerSteps(machine: SchedulerMachine): SchedulerMachine {
  return {
    ...machine,
    stepOutboxScheduler(state, event) {
      const step = machine.stepOutboxScheduler(state, event);
      if (state === machine.OUTBOX_SCHEDULER_IDLE || state === schedulerSteps.at(-1)?.next)
        schedulerSteps.push({ ...step, event: event.kind });
      return step;
    },
  };
}

export async function wakeAndSettle(): Promise<void> {
  const before = schedulerSteps.length;
  window.dispatchEvent(new Event('focus'));
  expect(schedulerSteps.slice(before).map((step) => step.event)).toContain('resumed');
  await waitFor(
    () => {
      const step = schedulerSteps.at(-1);
      expect(['idle', 'gated']).toContain(step?.next.kind);
      expect(step?.effect).not.toEqual({ kind: 'arm', delay: 0 });
    },
    { timeout: 3000 },
  );
}
