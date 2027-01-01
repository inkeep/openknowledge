import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { CodexLegacyAgentIdentity } from '@inkeep/openknowledge-core/acp/codex-legacy-notice';
import { isCodexLegacyWarningUpdate } from '@inkeep/openknowledge-core/acp/codex-legacy-notice';
import {
  TERMINAL_RENDER_CHAR_CAP,
  type ThreadEvent,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { asRecord, stringField } from '@inkeep/openknowledge-core/acp/tool-call-input';
import { TranscriptLimit } from './terminals.ts';

const EVENT_TEXT_CAP = 16_000;

function splitsSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const at = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff;
}

function truncateEventText(text: string): string {
  if (text.length <= EVENT_TEXT_CAP) return text;
  const end = splitsSurrogatePair(text, EVENT_TEXT_CAP) ? EVENT_TEXT_CAP - 1 : EVENT_TEXT_CAP;
  return `${text.slice(0, end)}\n… [truncated ${text.length - end} chars]`;
}

function boundOutput(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.length <= TERMINAL_RENDER_CHAR_CAP) return value;
    const cut = value.length - TERMINAL_RENDER_CHAR_CAP;
    const start = splitsSurrogatePair(value, cut) ? cut - 1 : cut;
    if (start === 0) return value;
    return `… [truncated ${start} chars]\n${value.slice(start)}`;
  }
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value);
  const bounded = entries.map(([key, inner]) => [key, boundOutput(inner)] as const);
  if (bounded.every(([, inner], index) => inner === entries[index]?.[1])) return value;
  return Array.isArray(value) ? bounded.map(([, inner]) => inner) : Object.fromEntries(bounded);
}

export function boundSessionUpdateForLog(update: SessionUpdate): SessionUpdate {
  const u = update as {
    sessionUpdate?: string;
    content?: unknown;
    rawOutput?: unknown;
    _meta?: unknown;
  };
  if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return update;
  const rawOutput = boundOutput(u.rawOutput);
  const _meta = boundOutput(u._meta);
  let changed = rawOutput !== u.rawOutput || _meta !== u._meta;
  const boundBlock = (block: unknown): unknown => {
    const b = block as Record<string, unknown>;
    if (b.type === 'diff') {
      const oldText = typeof b.oldText === 'string' ? truncateEventText(b.oldText) : b.oldText;
      const newText = typeof b.newText === 'string' ? truncateEventText(b.newText) : b.newText;
      if (oldText !== b.oldText || newText !== b.newText) {
        changed = true;
        return { ...b, oldText, newText };
      }
      return block;
    }
    if (b.type === 'content') {
      const inner = b.content as { type?: string; text?: string } | undefined;
      if (inner?.type === 'text' && typeof inner.text === 'string') {
        const text = truncateEventText(inner.text);
        if (text !== inner.text) {
          changed = true;
          return { ...b, content: { ...inner, text } };
        }
      }
      return block;
    }
    return block;
  };
  const content = Array.isArray(u.content) ? u.content.map(boundBlock) : u.content;
  if (!changed) return update;
  return { ...update, content, rawOutput, _meta } as SessionUpdate;
}

export function releaseHeldOutput(limits: Map<string, TranscriptLimit>): SessionUpdate[] {
  const held = [...limits].flatMap(([toolCallId, limit]): SessionUpdate[] => {
    const data = limit.ending();
    if (data === null) return [];
    const _meta = { terminal_output_delta: { data, terminal_id: toolCallId } };
    return [{ sessionUpdate: 'tool_call_update', toolCallId, _meta }];
  });
  limits.clear();
  return held;
}

export function limitStreamedOutput(
  update: SessionUpdate,
  limits: Map<string, TranscriptLimit>,
): SessionUpdate | null {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')
    return update;
  const { toolCallId, status } = update;
  const { terminal_output_delta: piece, ...meta } = asRecord(update._meta);
  const added = stringField(asRecord(piece), 'data');
  const limit = limits.get(toolCallId) ?? new TranscriptLimit();
  if (added !== null) limits.set(toolCallId, limit);
  const admitted = added === null || limit.admits(added);
  const ended = status === 'completed' || status === 'failed';
  const ending = ended ? limit.ending() : null;
  if (ended) limits.delete(toolCallId);
  if (ending !== null) {
    const delta = { ...asRecord(piece), data: ending, terminal_id: toolCallId };
    return { ...update, _meta: { ...meta, terminal_output_delta: delta } };
  }
  if (admitted) return update;
  const { _meta: _paused, ...rest } = update;
  if (Object.keys(meta).length > 0) return { ...rest, _meta: meta };
  return Object.keys(rest).length > 2 ? rest : null;
}

const COALESCIBLE_CHUNK_KINDS = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'user_message_chunk',
]);

const COALESCE_TEXT_CAP = 16_000;

interface ChunkUpdate {
  _meta?: unknown;
  sessionUpdate: string;
  messageId?: unknown;
  content?: { type?: string; text?: string } | unknown;
}

function chunkText(content: unknown): string | null {
  if (typeof content !== 'object' || content === null) return null;
  const c = content as { type?: string; text?: string };
  return c.type === 'text' && typeof c.text === 'string' ? c.text : null;
}

function chunkMessageId(u: ChunkUpdate): string {
  return typeof u.messageId === 'string' ? u.messageId : 'default';
}

export interface StreamedChunk {
  readonly stream: string;
  readonly text: string;
}

export function streamedChunkOf(
  event: unknown,
  agent: CodexLegacyAgentIdentity | null,
): StreamedChunk | null {
  if (typeof event !== 'object' || event === null) return null;
  const e = event as { kind?: unknown; terminalId?: unknown; chunk?: unknown; update?: unknown };
  if (e.kind === 'terminal_output') {
    return typeof e.terminalId === 'string' && typeof e.chunk === 'string'
      ? { stream: `terminal ${e.terminalId}`, text: e.chunk }
      : null;
  }
  if (e.kind !== 'session_update' || typeof e.update !== 'object' || e.update === null) {
    return null;
  }
  const update = e.update as ChunkUpdate;
  if (asRecord(update._meta)?.replaceMessage === true) return null;
  if (!COALESCIBLE_CHUNK_KINDS.has(update.sessionUpdate)) return null;
  if (isCodexLegacyWarningUpdate(update as SessionUpdate, agent)) return null;
  const text = chunkText(update.content);
  return text === null
    ? null
    : { stream: `${update.sessionUpdate} ${chunkMessageId(update)}`, text };
}

export function coalesceChunkInto(
  prev: ThreadEvent,
  next: ThreadEvent,
  agent: CodexLegacyAgentIdentity,
): boolean {
  const before = streamedChunkOf(prev, agent);
  const after = streamedChunkOf(next, agent);
  if (before === null || after === null || before.stream !== after.stream) return false;
  if (before.text.length >= COALESCE_TEXT_CAP) return false;
  if (prev.kind === 'terminal_output') {
    prev.chunk += after.text;
    return true;
  }
  if (prev.kind !== 'session_update') return false;
  (prev.update as ChunkUpdate).content = { type: 'text', text: before.text + after.text };
  return true;
}
