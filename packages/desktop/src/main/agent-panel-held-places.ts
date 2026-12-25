import type { OkHeldChat } from '@inkeep/openknowledge-core/desktop-bridge';

export interface HeldChatHolder {
  readonly windowId: number;
  readonly host: string;
}

export interface AgentPanelHeldPlaces<Place> {
  shown(windowId: number, host: string, place: Place): void;
  hold(windowId: number, hosts: readonly string[], chats: readonly OkHeldChat[]): void;
  held(windowId: number, host: string): Place | null;
  reached(windowId: number, host: string): boolean;
  heldByAnyWindow(host: string, prefers: (place: Place) => boolean): Place | null;
  holdersOf(threadId: string): readonly HeldChatHolder[];
  forgetWindow(windowId: number): void;
}

interface WindowPlaces<Place> {
  readonly seen: Map<string, Place>;
  held: ReadonlySet<string>;
  chats: readonly OkHeldChat[];
}

export function createAgentPanelHeldPlaces<Place>(): AgentPanelHeldPlaces<Place> {
  const byWindow = new Map<number, WindowPlaces<Place>>();
  const placesOf = (windowId: number): WindowPlaces<Place> => {
    const existing = byWindow.get(windowId);
    if (existing !== undefined) return existing;
    const created: WindowPlaces<Place> = { seen: new Map(), held: new Set(), chats: [] };
    byWindow.set(windowId, created);
    return created;
  };
  const holds = (places: WindowPlaces<Place>, host: string) =>
    places.held.has(host) && places.seen.has(host);
  return {
    shown(windowId, host, place) {
      placesOf(windowId).seen.set(host, place);
    },
    hold(windowId, hosts, chats) {
      const places = placesOf(windowId);
      const held = new Set(hosts);
      for (const host of places.held) if (!held.has(host)) places.seen.delete(host);
      places.held = held;
      places.chats = chats.filter((chat) => held.has(chat.host));
    },
    held(windowId, host) {
      const places = byWindow.get(windowId);
      if (places === undefined || !places.held.has(host)) return null;
      return places.seen.get(host) ?? null;
    },
    reached(windowId, host) {
      return byWindow.get(windowId)?.seen.has(host) === true;
    },
    heldByAnyWindow(host, prefers) {
      const held = [...byWindow.values()].flatMap((places) => {
        const place = places.held.has(host) ? places.seen.get(host) : undefined;
        return place === undefined ? [] : [place];
      });
      return held.find(prefers) ?? held[0] ?? null;
    },
    holdersOf(threadId) {
      return [...byWindow].flatMap(([windowId, places]) =>
        places.chats.flatMap((chat) =>
          chat.threadId === threadId && holds(places, chat.host)
            ? [{ windowId, host: chat.host }]
            : [],
        ),
      );
    },
    forgetWindow(windowId) {
      byWindow.delete(windowId);
    },
  };
}
