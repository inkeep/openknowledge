import type {
  OkAgentPanelTabs,
  OkAgentsPlacement,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { PersistedTerminalDockState } from './state-store';
import { resolveRestoredAgentPanelVisible } from './terminal-dock-persistence.ts';

export interface AgentPanelWindowRecord {
  readonly level?: boolean;
  readonly placement?: OkAgentsPlacement;
  readonly tabs?: OkAgentPanelTabs;
}

const MAX_HELD_PLACES = 64;
const MAX_HOST_LENGTH = 2048;
const MAX_HELD_CHATS = 512;
const MAX_THREAD_ID_LENGTH = 256;
const MAX_TAB_RECORD_LENGTH = 256 * 1024;

export function parseAgentPanelTabs(value: unknown): OkAgentPanelTabs | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const held: unknown = Reflect.get(value, 'held');
  const chats: unknown = Reflect.get(value, 'chats');
  const record: unknown = Reflect.get(value, 'record');
  if (
    !Array.isArray(held) ||
    held.length > MAX_HELD_PLACES ||
    !held.every((host) => isBoundedString(host, MAX_HOST_LENGTH))
  )
    return undefined;
  if (!Array.isArray(chats) || chats.length > MAX_HELD_CHATS) return undefined;
  const parsedChats = chats.flatMap((chat: unknown) => {
    if (typeof chat !== 'object' || chat === null) return [];
    const host: unknown = Reflect.get(chat, 'host');
    const threadId: unknown = Reflect.get(chat, 'threadId');
    return isBoundedString(host, MAX_HOST_LENGTH) && isBoundedString(threadId, MAX_THREAD_ID_LENGTH)
      ? [{ host, threadId }]
      : [];
  });
  if (parsedChats.length !== chats.length) return undefined;
  const text = JSON.stringify(record ?? null);
  if (text.length > MAX_TAB_RECORD_LENGTH) return undefined;
  return { held: [...held], chats: parsedChats, record: JSON.parse(text) };
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength;
}

export interface AgentPanelWindowMemory {
  of(windowId: number): AgentPanelWindowRecord;
  rememberLevel(windowId: number, level: boolean): void;
  rememberPlacement(windowId: number, placement: OkAgentsPlacement): void;
  rememberTabs(windowId: number, tabs: OkAgentPanelTabs): void;
  forgetWindow(windowId: number): void;
  clear(): void;
}

export function createAgentPanelWindowMemory(): AgentPanelWindowMemory {
  const byWindow = new Map<number, AgentPanelWindowRecord>();
  const write = (windowId: number, update: AgentPanelWindowRecord) => {
    byWindow.set(windowId, { ...byWindow.get(windowId), ...update });
  };
  return {
    of: (windowId) => byWindow.get(windowId) ?? {},
    rememberLevel(windowId, level) {
      write(windowId, { level });
    },
    rememberPlacement(windowId, placement) {
      write(windowId, { placement: { edge: placement.edge, lengthPx: placement.lengthPx } });
    },
    rememberTabs(windowId, tabs) {
      write(windowId, { tabs });
    },
    forgetWindow(windowId) {
      byWindow.delete(windowId);
    },
    clear() {
      byWindow.clear();
    },
  };
}

export function agentPanelDockState({
  record,
  persisted,
}: {
  readonly record: AgentPanelWindowRecord;
  readonly persisted: PersistedTerminalDockState | null | undefined;
}): {
  readonly agentPanelVisible: boolean;
  readonly agentsPlacement?: OkAgentsPlacement;
  readonly agentTabs?: OkAgentPanelTabs;
} {
  return {
    agentPanelVisible: resolveRestoredAgentPanelVisible({ inMemory: record.level, persisted }),
    ...(record.placement === undefined ? {} : { agentsPlacement: record.placement }),
    ...(record.tabs === undefined ? {} : { agentTabs: record.tabs }),
  };
}
