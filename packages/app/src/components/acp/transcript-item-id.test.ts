import { describe, expect, it } from 'vitest';
import type { RenderedItem } from '@/lib/acp/thread-event-model';
import { transcriptItemId } from './transcript-item-id';

const msg = (messageId: string, role: 'user' | 'agent' | 'thought' = 'agent'): RenderedItem =>
  ({ kind: 'message', role, text: '', messageId }) as RenderedItem;
const tool = (toolCallId: string): RenderedItem =>
  ({ kind: 'tool_call', toolCallId }) as RenderedItem;
const notice = (): RenderedItem => ({ kind: 'notice', text: '', tone: 'info' }) as RenderedItem;
const agentNotice = (text = 'Warning: something\n\n'): RenderedItem =>
  ({
    kind: 'agent_notice',
    source: 'codex_legacy',
    severity: 'warning',
    text,
    seq: 0,
  }) as RenderedItem;

describe('transcriptItemId', () => {
  it('is unique across a mixed append-only transcript', () => {
    const items: RenderedItem[] = [
      msg('default', 'user'),
      msg('default', 'agent'),
      tool('call-1'),
      msg('default', 'agent'),
      notice(),
      notice(),
    ];
    expect(new Set(items.map(transcriptItemId)).size).toBe(items.length);
  });

  it('keeps the same row ID as an agent message streams in', () => {
    const message: RenderedItem = {
      kind: 'message',
      role: 'agent',
      messageId: 'default',
      text: 'Hel',
      turn: 1,
      sentAt: 2,
    };
    const rowId = transcriptItemId(message, 3);
    expect(transcriptItemId({ ...message, text: 'Hello' }, 3)).toBe(rowId);
  });

  it('distinguishes two identical runtime warnings and a failure notice at the same positions', () => {
    const items: RenderedItem[] = [agentNotice(), agentNotice(), notice()];
    expect(new Set(items.map(transcriptItemId)).size).toBe(items.length);
  });
});
