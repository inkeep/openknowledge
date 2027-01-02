import type { AgentChatHost } from '@/comments/open-agent-chat';
import type { TabBrain, TerminalTabDescriptor } from './TerminalTabStrip';

export type TabKey = string & { readonly __windowAgentTab: true };

export function tabKey(host: AgentChatHost, sessionId: string): TabKey {
  return `${host}\n${sessionId}` as TabKey;
}

export function tabKeyParts(key: TabKey): { readonly host: AgentChatHost; readonly id: string } {
  const split = key.indexOf('\n');
  return { host: key.slice(0, split) as AgentChatHost, id: key.slice(split + 1) };
}

export function guestTabId(key: TabKey): string {
  const { host, id } = tabKeyParts(key);
  return `guest-${encodeURIComponent(host)}-${id}`;
}

export interface PlaceLabel {
  readonly brain: string;
  readonly place: string;
  readonly workspace: string | null;
}

export function mergeWindowOrder(
  previous: readonly TabKey[],
  groups: ReadonlyMap<AgentChatHost, readonly string[]>,
): readonly TabKey[] {
  const remaining = new Map<AgentChatHost, string[]>();
  for (const [host, ids] of groups) remaining.set(host, [...ids]);
  const slots: (AgentChatHost | TabKey)[] = [];
  for (const key of previous) {
    const { host, id } = tabKeyParts(key);
    if (groups.get(host)?.includes(id) === true) slots.push(host);
  }
  const filled = slots.map((host) => {
    const ids = remaining.get(host as AgentChatHost);
    const next = ids?.shift();
    return tabKey(host as AgentChatHost, next ?? '');
  });
  for (const [host, ids] of remaining) {
    for (const id of ids) {
      const lastOfHost = filled.findLastIndex((key) => tabKeyParts(key).host === host);
      filled.splice(lastOfHost === -1 ? filled.length : lastOfHost + 1, 0, tabKey(host, id));
    }
  }
  return filled;
}

export function sameOrder(a: readonly TabKey[], b: readonly TabKey[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

export function tabBrains(
  labels: ReadonlyMap<AgentChatHost, PlaceLabel>,
): ReadonlyMap<AgentChatHost, TabBrain> {
  if (labels.size < 2) return new Map();
  const places = new Set([...labels.values()].map((label) => label.place));
  return new Map(
    [...labels].map(([host, label]) => [
      host,
      {
        name: label.brain,
        fullName:
          places.size > 1 && label.workspace !== null
            ? `${label.workspace} · ${label.brain}`
            : label.brain,
      },
    ]),
  );
}

export function neighbourOf(order: readonly TabKey[], key: TabKey): TabKey | null {
  const index = order.indexOf(key);
  if (index === -1) return order.at(-1) ?? null;
  return order[index - 1] ?? order[index + 1] ?? null;
}

export interface PublishedTab {
  readonly id: string;
  readonly threadId: string;
  readonly label: string;
}

export interface GroupTabActions {
  readonly select: (id: string) => void;
  readonly close: (id: string) => void;
  readonly rename: (id: string, label: string) => void;
  readonly reorder: (ids: readonly string[]) => void;
  readonly focus: (id: string) => boolean;
}

export interface PublishedGroupTabs {
  readonly tabs: readonly PublishedTab[];
  readonly activeId: string;
  readonly actions: GroupTabActions;
  readonly restoring?: boolean;
  readonly hasDraft?: boolean;
}

export function samePublished(a: PublishedGroupTabs | undefined, b: PublishedGroupTabs): boolean {
  return (
    a !== undefined &&
    a.activeId === b.activeId &&
    a.actions === b.actions &&
    a.restoring === b.restoring &&
    a.hasDraft === b.hasDraft &&
    a.tabs.length === b.tabs.length &&
    a.tabs.every(
      (tab, index) =>
        tab.id === b.tabs[index]?.id &&
        tab.threadId === b.tabs[index]?.threadId &&
        tab.label === b.tabs[index]?.label,
    )
  );
}

export interface WindowTabsBinding {
  readonly publish: (tabs: PublishedGroupTabs) => void;
  readonly brain: TabBrain | undefined;
  readonly otherTabs: number;
  readonly restoringOtherTabs: boolean;
  readonly overlaid: boolean;
  readonly guestActiveId: string | null;
  readonly labelTabId: (sessionId: string) => string;
  readonly compose: (own: readonly TerminalTabDescriptor[]) => readonly TerminalTabDescriptor[];
  readonly isGuest: (id: string) => boolean;
  readonly selectGuest: (id: string) => void;
  readonly focusChat: (id: string) => void;
  readonly closeGuest: (id: string) => void;
  readonly renameGuest: (id: string, label: string) => void;
  readonly reorder: (ids: readonly string[]) => void;
  readonly selectOwn: (id: string) => void;
  readonly selectNeighbourOf: (id: string) => void;
  readonly setOutlet: (outlet: HTMLElement | null) => void;
  readonly pickedThreadIds: readonly string[] | null;
  readonly openThreadIds: ReadonlySet<string>;
  readonly guestThreadId: string | null;
  readonly openChat: (host: AgentChatHost, threadId: string, onOpened?: () => void) => void;
  readonly historyOpen: boolean;
  readonly setHistoryOpen: (open: boolean) => void;
}
