import { createContext } from 'react';
import type { CloudConvertStatus } from '@/lib/desktop-bridge-types';

export const MoveStartAcceptedContext = createContext<((attemptId: string) => void) | null>(null);

export type MoveFailureArrival = {
  readonly attemptId: string;
  readonly projectUrl: string;
  showMoved(): void;
};

// precedent #project-scope-as-one-unit app-wide: the window's feedback eligibility follows the mounted refusal page.
let currentArrival: MoveFailureArrival | null = null;
const listeners = new Set<(arrival: MoveFailureArrival | null) => void>();

function publishArrival(arrival: MoveFailureArrival | null): void {
  currentArrival = arrival;
  for (const listener of listeners) listener(arrival);
}

export function registerMoveFailureArrival(arrival: MoveFailureArrival): () => void {
  publishArrival(arrival);
  return () => {
    if (currentArrival === arrival) publishArrival(null);
  };
}

export function reportMoveToSource(status: CloudConvertStatus): MoveFailureArrival | null {
  const source = currentArrival;
  if (
    source === null ||
    source.attemptId !== status.attemptId ||
    source.projectUrl !== status.projectUrl
  )
    return null;
  if (status.stage === 'ready') source.showMoved();
  return source;
}

export function subscribeMoveFailureArrival(
  listener: (arrival: MoveFailureArrival | null) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
