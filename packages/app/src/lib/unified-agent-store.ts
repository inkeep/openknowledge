import {
  type HandoffTarget,
  TERMINAL_CLI_IDS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import { useSyncExternalStore } from 'react';
import { localItem } from './browser-storage/web-storage';

export const UNIFIED_AGENT_KEY = 'ok-ask-ai-agent-v2';

const stickyAgentItem = localItem(UNIFIED_AGENT_KEY, {
  per: 'app',
  because: 'the agent asked last is one on this computer, whichever brain or account is open',
});

const MOVED_AGENT = {
  per: 'app',
  because: 'v0 kept the same choice under these names, one for each composer',
} as const;
const olderBottomAgentItem = localItem('ok-ask-ai-default-agent-v1', MOVED_AGENT);
const olderCreateAgentItem = localItem('ok-preferred-agent-v1', MOVED_AGENT);

export const TERMINAL_CLI_ID = 'terminal-cli';

export function terminalCliId(cli: TerminalCli): string {
  return `${TERMINAL_CLI_ID}:${cli}`;
}

export const IN_APP_THREAD_ID = 'in-app-thread';

export function threadAgentId(agent: { source: 'registry' | 'custom'; id: string }): string {
  return `${IN_APP_THREAD_ID}:${agent.source}:${agent.id}`;
}

export type StickyThreadAgent =
  | { readonly kind: 'concrete'; readonly source: 'registry' | 'custom'; readonly id: string }
  | { readonly kind: 'default' };

export function parseStickyThreadAgent(id: string | null): StickyThreadAgent | null {
  if (id === null) return null;
  if (id === IN_APP_THREAD_ID) return { kind: 'default' };
  const prefix = `${IN_APP_THREAD_ID}:`;
  if (!id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const source = rest.slice(0, sep);
  const agentId = rest.slice(sep + 1);
  if ((source !== 'registry' && source !== 'custom') || agentId === '') return null;
  return { kind: 'concrete', source, id: agentId };
}

export function parseStickyCliId(id: string | null): TerminalCli | null {
  if (id === null) return null;
  if (id === TERMINAL_CLI_ID) return 'claude';
  return TERMINAL_CLI_IDS.find((cli) => id === terminalCliId(cli)) ?? null;
}

export function loadStickyAgent(): string | null {
  return stickyAgentItem.read() ?? olderBottomAgentItem.read() ?? olderCreateAgentItem.read();
}

const stickyListeners = new Set<() => void>();

function notifyStickyListeners(): void {
  for (const listener of stickyListeners) listener();
}

export function saveStickyAgent(id: HandoffTarget | string): void {
  if (!stickyAgentItem.write(id)) console.warn('[ask-ai] Failed to persist default agent');
  notifyStickyListeners();
}

if (typeof globalThis.addEventListener === 'function') stickyAgentItem.watch(notifyStickyListeners);

function subscribeStickyAgent(listener: () => void): () => void {
  stickyListeners.add(listener);
  return () => stickyListeners.delete(listener);
}

export function useStickyAgent(): string | null {
  return useSyncExternalStore(subscribeStickyAgent, loadStickyAgent, loadStickyAgent);
}
