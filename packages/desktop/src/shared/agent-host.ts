import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { TerminalCli } from '@inkeep/openknowledge-core';
import type { OkAgentChat, UpdateBlockerReason } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseHomeKey } from '@inkeep/openknowledge-core/names';
import type { AppChat } from '@inkeep/openknowledge-core/server';
import type { BrainTrustAnswer } from '@inkeep/openknowledge-core/settings';
import type { BrainPin } from './brain-pin.ts';

export const UPDATE_STOP_GRACE_MS = 15_000;

export const UPDATE_STOP_SAVE_ALLOWANCE_MS = 15_000;

export interface AgentBrain {
  readonly key: string;
  readonly workDir: string;
  readonly stateDir: string;
  readonly note: string;
  readonly scratchNote: string;
  readonly mcpNote?: string;
  readonly mcpScratchNote?: string;
  readonly unpinnedMcp?: { readonly note: string; readonly scratchNote: string };
  readonly divergenceNote?: string;
  readonly scratchWorkbench: boolean;
  readonly displayName?: string;
  readonly trust?: BrainTrustAnswer;
  readonly cli: {
    readonly command: string;
    readonly commandName: string;
    readonly pin: BrainPin;
  };
  readonly mcp: {
    readonly command: string;
    readonly args: readonly string[];
    readonly env?: Record<string, string>;
  };
  readonly cloudMcpResource?: string;
  readonly cloudSignInResource?: string;
  readonly homeName?: string;
}

const CLOUD_AGENT_BRAIN_PREFIX = 'cloud:';

export function agentCliSignInResource(
  platform: NodeJS.Platform,
  brain: Pick<AgentBrain, 'cloudMcpResource' | 'cloudSignInResource'>,
): string | undefined {
  return platform === 'win32' ? undefined : (brain.cloudMcpResource ?? brain.cloudSignInResource);
}

export function cloudAgentBrainKey(brainId: string): string {
  return `${CLOUD_AGENT_BRAIN_PREFIX}${brainId}`;
}

export function cloudAgentBrainId(brain: Pick<AgentBrain, 'key'>): string | undefined {
  return isCloudAgentBrain(brain) ? brain.key.slice(CLOUD_AGENT_BRAIN_PREFIX.length) : undefined;
}

export function isCloudAgentBrain(brain: Pick<AgentBrain, 'key'>): boolean {
  return brain.key.startsWith(CLOUD_AGENT_BRAIN_PREFIX);
}

export function isHomeAgentBrain(brain: Pick<AgentBrain, 'key'>): boolean {
  return parseHomeKey(brain.key) !== undefined;
}

const FOLDER_AGENT_BRAIN_PREFIX = 'folder:';

export function folderAgentBrainKey(brainId: string): string {
  return `${FOLDER_AGENT_BRAIN_PREFIX}${brainId}`;
}

export function brainOfAgentKey(key: string, homeName?: string): AppChat['brain'] | undefined {
  if (key.startsWith(CLOUD_AGENT_BRAIN_PREFIX))
    return { kind: 'cloud', brainId: key.slice(CLOUD_AGENT_BRAIN_PREFIX.length) };
  if (key.startsWith(FOLDER_AGENT_BRAIN_PREFIX))
    return { kind: 'folder', projectId: key.slice(FOLDER_AGENT_BRAIN_PREFIX.length) };
  const place = parseHomeKey(key);
  if (place === undefined) return undefined;
  return homeName === undefined ? { kind: 'home', place } : { kind: 'home', place, name: homeName };
}

export function trustedBrainIdOf(brain: Pick<AgentBrain, 'key'>): string | undefined {
  const parsed = brainOfAgentKey(brain.key);
  if (parsed?.kind === 'cloud') return parsed.brainId;
  if (parsed?.kind === 'folder') return parsed.projectId;
  return undefined;
}

export const BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS = 10_000;

declare const terminalSessionIdBrand: unique symbol;
export type TerminalSessionId = string & { readonly [terminalSessionIdBrand]: true };

export function mintTerminalSessionId(): TerminalSessionId {
  return randomUUID() as TerminalSessionId;
}

// oxlint-disable-next-line ok/no-raw-uuid-validator -- a terminal session ID is a token main mints for one session folder, never a Cloud resource
const MINTED_TERMINAL_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isTerminalSessionId(name: string): name is TerminalSessionId {
  return MINTED_TERMINAL_SESSION_ID.test(name);
}

export interface AgentCliSession {
  readonly id: TerminalSessionId;
  readonly folder: string;
}

export const TERMINAL_SESSIONS_FOLDER_NAME = 'terminal-sessions';

export function terminalSessionsFolder(brain: Pick<AgentBrain, 'stateDir'>): string {
  return join(brain.stateDir, TERMINAL_SESSIONS_FOLDER_NAME);
}

export function terminalSessionFolder(
  brain: Pick<AgentBrain, 'stateDir'>,
  sessionId: TerminalSessionId,
): string {
  return join(terminalSessionsFolder(brain), sessionId);
}

export type AgentHostIncoming =
  | { readonly type: 'shutdown' }
  | { readonly type: 'register'; readonly requestId: number; readonly project: AgentBrain }
  | {
      readonly type: 'prepare-terminal-session';
      readonly requestId: number;
      readonly project: AgentBrain;
      readonly cli: TerminalCli;
      readonly sessionId: TerminalSessionId;
    }
  | {
      readonly type: 'update';
      readonly epoch: number;
      readonly request: 'wait' | 'stop' | 'release';
    };

export type AgentHostOutgoing =
  | { readonly type: 'registered'; readonly requestId: number }
  | { readonly type: 'ready'; readonly url: string; readonly token: string }
  | { readonly type: 'thread-started'; readonly key: string }
  | { readonly type: 'chats'; readonly chats: readonly AppChat[] }
  | { readonly type: 'chat-list'; readonly chats: readonly OkAgentChat[] }
  | { readonly type: 'terminal-folder'; readonly requestId: number; readonly folder: string }
  | {
      readonly type: 'terminal-folder-failed';
      readonly requestId: number;
      readonly reason: string;
    }
  | { readonly type: 'update-hold'; readonly epoch: number; readonly hold: UpdateHoldReport };

export type UpdateHoldReport =
  | { readonly kind: 'waiting'; readonly chats: readonly UpdateBlockingChat[] }
  | { readonly kind: 'stopping'; readonly stopBy: number }
  | { readonly kind: 'ready' }
  | { readonly kind: 'released' };

export interface UpdateBlockingChat {
  readonly threadId: string;
  readonly brain: AppChat['brain'];
  readonly title: string;
  readonly why: UpdateBlockerReason;
}

export interface AgentHostEndpoint {
  readonly threadUrl: string;
  readonly apiBase: string;
  readonly token: string;
}
