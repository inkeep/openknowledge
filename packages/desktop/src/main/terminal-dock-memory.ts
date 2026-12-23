import type {
  OkAgentsSplit,
  OkTerminalRestartSnapshot,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type BrainIdentity,
  brainKey,
  homeKey,
  type PlaceRef,
} from '@inkeep/openknowledge-core/names';
import type * as z from 'zod';

export type DockSurface = 'terminal' | 'agents';

export type TerminalScope = string & z.$brand<'terminal-scope'>;

export interface DockOrder {
  readonly order: string[];
  readonly activeKey: string | null;
}

export interface AgentsDockOrder extends DockOrder {
  readonly split?: OkAgentsSplit;
}

export interface DockMemory {
  readonly terminalVisible?: boolean;
  readonly orders?: { readonly terminal?: DockOrder; readonly agents?: AgentsDockOrder };
  readonly terminalSnapshot?: OkTerminalRestartSnapshot;
}

export type HeldPlaceTabs = 'own' | 'picked';

export type DockMemoryUpdate = Omit<DockMemory, 'orders'>;

export interface DockMemories {
  of(windowId: number, shown: DockShown): DockMemory;
  orderOfPlace(windowId: number, place: string, tabs: HeldPlaceTabs): AgentsDockOrder | undefined;
  remember(windowId: number, shown: DockShown, update: DockMemoryUpdate): void;
  rememberOrder(
    windowId: number,
    shown: DockShown,
    surface: 'agents',
    order: AgentsDockOrder,
  ): void;
  rememberOrder(windowId: number, shown: DockShown, surface: 'terminal', order: DockOrder): void;
  rememberPlaceOrder(
    windowId: number,
    place: string,
    tabs: HeldPlaceTabs,
    order: AgentsDockOrder,
  ): void;
  forgetWindow(windowId: number): void;
  clear(): void;
}

export function createDockMemories(): DockMemories {
  const byWindow = new Map<number, Map<TerminalScope | null, DockMemory>>();

  const write = (windowId: number, shown: DockShown, next: (current: DockMemory) => DockMemory) => {
    const key = windowDockKeyFor(shown);
    const memories = byWindow.get(windowId) ?? new Map<TerminalScope | null, DockMemory>();
    memories.set(key, next(memories.get(key) ?? {}));
    byWindow.set(windowId, memories);
  };

  return {
    of: (windowId, shown) => byWindow.get(windowId)?.get(windowDockKeyFor(shown)) ?? {},
    orderOfPlace: (windowId, place, tabs) =>
      byWindow.get(windowId)?.get(heldPlaceKeyFor(place, tabs))?.orders?.agents,
    remember(windowId, shown, update) {
      write(windowId, shown, (current) => ({ ...current, ...update }));
    },
    rememberOrder(
      windowId: number,
      shown: DockShown,
      surface: DockSurface,
      order: AgentsDockOrder,
    ) {
      write(windowId, shown, (current) => ({
        ...current,
        orders:
          surface === 'agents'
            ? { ...current.orders, agents: order }
            : { ...current.orders, terminal: { order: order.order, activeKey: order.activeKey } },
      }));
    },
    rememberPlaceOrder(windowId, place, tabs, order) {
      const memories = byWindow.get(windowId) ?? new Map<TerminalScope | null, DockMemory>();
      const key = heldPlaceKeyFor(place, tabs);
      const current = memories.get(key) ?? {};
      memories.set(key, { ...current, orders: { ...current.orders, agents: order } });
      byWindow.set(windowId, memories);
    },
    forgetWindow(windowId) {
      byWindow.delete(windowId);
    },
    clear() {
      byWindow.clear();
    },
  };
}

function heldPlaceKeyFor(place: string, tabs: HeldPlaceTabs): TerminalScope {
  return (tabs === 'own' ? place : `picked:${place}`) as TerminalScope;
}

export type DockShown =
  | { readonly kind: 'brain'; readonly brain: BrainIdentity }
  | { readonly kind: 'lone-file'; readonly file: string }
  | { readonly kind: 'home'; readonly place: PlaceRef }
  | { readonly kind: 'nothing' };

export function persistedDockKeyFor(shown: DockShown): string | null {
  switch (shown.kind) {
    case 'brain':
      return brainKey(shown.brain);
    case 'lone-file':
      return shown.file;
    case 'home':
    case 'nothing':
      return null;
  }
}

export function windowDockKeyFor(shown: DockShown): TerminalScope | null {
  switch (shown.kind) {
    case 'brain':
    case 'lone-file':
      return persistedDockKeyFor(shown) as TerminalScope | null;
    case 'home':
      return homeKey(shown.place) as TerminalScope;
    case 'nothing':
      return null;
  }
}
