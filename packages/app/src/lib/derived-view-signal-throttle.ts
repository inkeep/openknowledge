import { CC1_MAX_SCOPED_DIRECTORIES } from '@inkeep/openknowledge-core/schemas/cc1';
import type { DerivedViewChannel } from '@/lib/cc1';
import type { DocumentsChangedScope } from '@/lib/documents-events';
import { subscribeToReturn } from '@/lib/return-refresh';

export const DERIVED_VIEW_SIGNAL_INTERVAL_MS = 2_000;
const FOLLOW_UP_SIGNAL_INTERVAL_MS = 300;

const READ_ONLY_WHEN_SHOWN: ReadonlySet<DerivedViewChannel> = new Set([
  'files',
  'backlinks',
  'graph',
  'tags',
]);

type SignalScope = ReadonlySet<string> | 'unscoped';

interface ChannelSlot {
  lastEmittedAt: number;
  followUpDue: boolean;
  pending: SignalScope | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface DerivedViewSignalThrottle {
  signal: (channel: DerivedViewChannel, dirs?: readonly string[], spreadMs?: number) => void;
  dispose: () => void;
}

function waitsUntilShown(channel: DerivedViewChannel): boolean {
  return READ_ONLY_WHEN_SHOWN.has(channel) && globalThis.document?.visibilityState === 'hidden';
}

function scopeOf(dirs: readonly string[] | undefined): SignalScope {
  return dirs === undefined || dirs.length === 0 ? 'unscoped' : new Set(dirs);
}

function mergeScopes(pending: SignalScope | null, incoming: SignalScope): SignalScope {
  if (pending === null) return incoming;
  if (pending === 'unscoped' || incoming === 'unscoped') return 'unscoped';
  const merged = new Set([...pending, ...incoming]);
  return merged.size > CC1_MAX_SCOPED_DIRECTORIES ? 'unscoped' : merged;
}

export function createDerivedViewSignalThrottle(
  emit: (channels: DerivedViewChannel[], scope?: DocumentsChangedScope) => void,
  intervalMs = DERIVED_VIEW_SIGNAL_INTERVAL_MS,
): DerivedViewSignalThrottle {
  const slots = new Map<DerivedViewChannel, ChannelSlot>();
  let disposed = false;

  const fire = (channel: DerivedViewChannel, slot: ChannelSlot, scope: SignalScope): void => {
    if (waitsUntilShown(channel)) {
      slot.pending = mergeScopes(slot.pending, scope);
      return;
    }
    slot.lastEmittedAt = Date.now();
    emit([channel], scope === 'unscoped' ? undefined : { dirs: [...scope] });
  };

  const stopWaiting = subscribeToReturn(() => {
    for (const [channel, slot] of slots) {
      const { pending } = slot;
      if (pending === null || slot.timer !== null) continue;
      slot.pending = null;
      fire(channel, slot, pending);
    }
  });

  return {
    signal(channel, dirs, spreadMs = 0) {
      if (disposed) return;
      let slot = slots.get(channel);
      if (slot === undefined) {
        slot = {
          lastEmittedAt: Number.NEGATIVE_INFINITY,
          followUpDue: false,
          pending: null,
          timer: null,
        };
        slots.set(channel, slot);
      }
      const quietFor = Date.now() - slot.lastEmittedAt;
      const pause = slot.followUpDue ? FOLLOW_UP_SIGNAL_INTERVAL_MS : intervalMs;
      const wait = Math.max(0, pause - quietFor) + Math.random() * spreadMs;
      if (slot.timer === null && wait <= 0) {
        slot.followUpDue = quietFor >= intervalMs;
        fire(channel, slot, scopeOf(dirs));
        return;
      }
      slot.pending = mergeScopes(slot.pending, scopeOf(dirs));
      if (slot.timer !== null) return;
      const scheduled = slot;
      scheduled.timer = setTimeout(() => {
        scheduled.timer = null;
        scheduled.followUpDue = false;
        const pending = scheduled.pending;
        scheduled.pending = null;
        if (pending !== null) fire(channel, scheduled, pending);
      }, wait);
    },
    dispose() {
      disposed = true;
      stopWaiting();
      for (const slot of slots.values()) {
        if (slot.timer !== null) clearTimeout(slot.timer);
      }
      slots.clear();
    },
  };
}
