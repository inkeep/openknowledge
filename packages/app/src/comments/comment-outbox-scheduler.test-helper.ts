import { waitFor } from '@testing-library/react';
import { expect } from 'vitest';
import type {
  OutboxSchedulerEventKind,
  stepOutboxScheduler,
} from './machines/outbox-scheduler-machine';

type SchedulerMachine = typeof import('./machines/outbox-scheduler-machine');

export const schedulerSteps: (ReturnType<typeof stepOutboxScheduler> & {
  event: OutboxSchedulerEventKind;
})[] = [];
let endedPasses = 0;

export function resetSchedulerSteps(): void {
  schedulerSteps.length = 0;
  endedPasses = 0;
}

export function outboxPassesEnded(): number {
  return endedPasses;
}

export function recordSchedulerSteps(machine: SchedulerMachine): SchedulerMachine {
  return {
    ...machine,
    stepOutboxScheduler(state, event) {
      const step = machine.stepOutboxScheduler(state, event);
      if (event.kind === 'pass-ended') endedPasses += 1;
      if (state === machine.OUTBOX_SCHEDULER_IDLE || state === schedulerSteps.at(-1)?.next)
        schedulerSteps.push({ ...step, event: event.kind });
      return step;
    },
  };
}

export async function waitForOutboxToSettle(): Promise<void> {
  await waitFor(
    () => {
      const step = schedulerSteps.at(-1);
      expect(['idle', 'gated']).toContain(step?.next.kind);
      expect(step?.effect).not.toEqual({ kind: 'arm', delay: 0 });
    },
    { timeout: 3000 },
  );
}

export function wakeOutbox(event: 'focus' | 'online'): void {
  const before = schedulerSteps.length;
  window.dispatchEvent(new Event(event));
  expect(schedulerSteps.slice(before).map((step) => step.event)).toContain('resumed');
}

export async function wakeAndSettle(event: 'focus' | 'online' = 'focus'): Promise<void> {
  wakeOutbox(event);
  await waitForOutboxToSettle();
}
