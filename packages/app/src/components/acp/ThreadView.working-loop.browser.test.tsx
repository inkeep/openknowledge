import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { i18n } from '@/lib/i18n';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

class Socket {
  static OPEN = 1;
  readyState = 1;
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

let query: QueryClient | null = null;

afterEach(() => {
  cleanup();
  query?.clear();
  query = null;
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
});

const THREAD_ID = 'working-loop-thread';

const RUNNING_TURN: readonly ThreadEvent[] = [
  { kind: 'user_message', content: 'Summarize the notes', ts: 1 },
  { kind: 'turn_started', ts: 2 },
  {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
    ts: 3,
  },
];

function threadInfo(): ThreadInfo {
  return {
    threadId: THREAD_ID,
    agent: { id: 'claude', name: 'Claude Agent', source: 'registry' },
    title: 'Test thread',
    status: 'running',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: RUNNING_TURN.length - 1,
    archived: false,
  };
}

function mountRunningTurn(): void {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  onTestFinished(() => random.mockRestore());
  vi.stubGlobal('WebSocket', Socket);
  const info = threadInfo();
  const client = getAgentThreadClient();
  client.setUrl('ws://working-loop/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  client.receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: THREAD_ID, fromSeq: 0, events: RUNNING_TURN }),
  );
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <div className="h-[40rem] w-[40rem]">
            <ThreadView info={info} />
          </div>
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('live-turn working row', () => {
  test('does not cascade as the idle line rotates', () => {
    mountRunningTurn();
    const lines = new Set([screen.getByTestId('agent-thread-working').textContent]);

    for (const ms of [11_000, 21_000, 61_000, 60_000, 120_000]) {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
      lines.add(screen.getByTestId('agent-thread-working').textContent);
    }
    expect(lines.size, 'the idle line rotated under the fake clock').toBeGreaterThan(1);
  });

  test('does not cascade when the turn ends mid-rotation', () => {
    mountRunningTurn();
    expect(screen.getByTestId('agent-thread-working')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(95_000);
    });

    act(() => {
      getAgentThreadClient().receiveServerFrame(
        JSON.stringify({
          op: 'events',
          threadId: THREAD_ID,
          fromSeq: RUNNING_TURN.length,
          events: [{ kind: 'turn_ended', stopReason: 'end_turn', ts: 4 }],
        }),
      );
    });
    expect(screen.queryByTestId('agent-thread-working')).toBeNull();
  });
});
