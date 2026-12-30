import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import type { Awareness } from 'y-protocols/awareness';
import { createResizeThrottle } from '@/components/terminal-resize-throttle';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { selectFollowConnection } from '@/presence/use-collaborator-follow';

type ActivityPublisher = () => void;

const REPEATED_ACTIVITY_INTERVAL_MS = 10_000;

const publishers = new Map<string, ActivityPublisher>();
const presenceHolders = new Map<Pick<HocuspocusProvider, 'awareness'>, Set<symbol>>();

registerBrainScopeReset(() => presenceHolders.clear());

export function registerHumanPresenceActivityPublisher(
  documentPath: string,
  publisher: ActivityPublisher,
): () => void {
  publishers.set(documentPath, publisher);
  return () => {
    if (publishers.get(documentPath) === publisher) publishers.delete(documentPath);
  };
}

export function markHumanPresenceActivity(documentPath: string): void {
  publishers.get(documentPath)?.();
}

function newestActivityElsewhere(brain: Awareness | null | undefined, user: AwarenessUser): number {
  if (!brain) return Number.NEGATIVE_INFINITY;
  const otherWindows = new Map(brain.getStates());
  otherWindows.delete(brain.clientID);
  const newest = selectFollowConnection(otherWindows, {
    clientId: brain.clientID,
    user,
    currentDoc: null,
  });
  return newest?.lastActiveAt ?? Number.NEGATIVE_INFINITY;
}

export function createActivityPublisher(
  brain: Awareness | null | undefined,
  user: AwarenessUser,
  publish: (lastActiveAt: number) => void,
): { readonly openedAt: number; readonly mark: ActivityPublisher; readonly stop: () => void } {
  const openedAt = Date.now();
  let lastActiveAt = openedAt;
  let published = openedAt;
  const repeat = createResizeThrottle(() => {
    published = lastActiveAt;
    publish(lastActiveAt);
  }, REPEATED_ACTIVITY_INTERVAL_MS);
  return {
    openedAt,
    mark() {
      lastActiveAt = Date.now();
      const elsewhere = newestActivityElsewhere(brain, user);
      const bringsFollowersHere = published <= elsewhere && elsewhere < lastActiveAt;
      if (bringsFollowersHere) repeat.cancel();
      repeat.request();
    },
    stop: repeat.cancel,
  };
}

export function retainBrainHumanPresence(
  systemProvider: Pick<HocuspocusProvider, 'awareness'>,
): () => void {
  const holders = presenceHolders.get(systemProvider) ?? new Set<symbol>();
  presenceHolders.set(systemProvider, holders);
  const holder = Symbol();
  holders.add(holder);

  return () => {
    holders.delete(holder);
    if (holders.size !== 0) return;
    const awareness = systemProvider.awareness;
    const releasedState = awareness?.getLocalState();
    queueMicrotask(() => {
      if (holders.size !== 0 || presenceHolders.get(systemProvider) !== holders) return;
      if (awareness?.getLocalState() !== releasedState) return;
      presenceHolders.delete(systemProvider);
      if (awareness && releasedState?.humanPresence !== undefined) {
        awareness.setLocalState(null);
      }
    });
  };
}

export function mayBeOpenElsewhere(documentPath: string): boolean {
  const providers = [...presenceHolders.keys()];
  return (
    providers.length === 0 ||
    providers.some(({ awareness }) =>
      [...(awareness?.getStates() ?? [])].some(
        ([id, state]) =>
          id !== awareness?.clientID && state.humanPresence?.currentDoc === documentPath,
      ),
    )
  );
}
