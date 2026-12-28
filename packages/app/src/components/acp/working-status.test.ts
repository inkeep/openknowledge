import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import {
  buildThreadRenderModel,
  type RenderedItem,
  type RenderedToolCall,
  type ThreadRenderModel,
} from '@/lib/acp/thread-event-model';
import { nextThinkingIndex, runningToolDisplay, thinkingStatusLines } from './working-status';

function toolCall(
  title: string,
  status: RenderedToolCall['status'],
  rawInput: unknown = null,
  identity: RenderedToolCall['identity'] = null,
): RenderedToolCall {
  return {
    kind: 'tool_call',
    toolCallId: `${title}-${status}`,
    title,
    toolKind: 'execute',
    status,
    diffs: [],
    terminalIds: [],
    content: [],
    locations: [],
    rawInput,
    identity,
  };
}

const message: RenderedItem = {
  kind: 'message',
  role: 'agent',
  text: 'hello',
  messageId: 'm1',
  turn: 1,
  sentAt: 2,
};

function oneTurn(items: RenderedItem[]): Pick<ThreadRenderModel, 'items' | 'turns'> {
  return { items, turns: [] };
}

function runningCall(toolCallId: string, title: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title,
      kind: 'execute',
      status: 'in_progress',
    },
    ts,
  };
}

describe('runningToolDisplay', () => {
  test('counts an accepted-but-not-started call as in flight', () => {
    expect(runningToolDisplay(oneTurn([toolCall('Search the docs', 'pending')]))).toEqual({
      text: 'Search the docs',
      verbatim: true,
    });
  });

  test('ignores calls that already settled', () => {
    expect(runningToolDisplay(oneTurn([toolCall('Read notes.md', 'completed')]))).toBeNull();
    expect(runningToolDisplay(oneTurn([toolCall('Edit notes.md', 'failed')]))).toBeNull();
  });

  test('names the most recent live call, not the first', () => {
    const items = [
      toolCall('Read notes.md', 'completed'),
      toolCall('pnpm build', 'in_progress'),
      toolCall('pnpm test', 'in_progress'),
    ];
    expect(runningToolDisplay(oneTurn(items))).toEqual({ text: 'pnpm test', verbatim: true });
  });

  test('looks past trailing messages to a still-running call', () => {
    expect(runningToolDisplay(oneTurn([toolCall('pnpm test', 'in_progress'), message]))).toEqual({
      text: 'pnpm test',
      verbatim: true,
    });
  });

  test.for<[string, ThreadEvent[], string | null]>([
    [
      'a call of an earlier turn that reports running again',
      [
        {
          kind: 'session_update',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'build',
            status: 'in_progress',
          },
          ts: 6,
        },
      ],
      null,
    ],
    [
      'a call the new turn started',
      [runningCall('grid', 'bash ./run-grid.sh', 6)],
      'bash ./run-grid.sh',
    ],
  ])('names only a call of the running turn: %s', ([, sinceTurnStart, named]) => {
    const model = buildThreadRenderModel(
      [
        { kind: 'turn_started', ts: 1 },
        runningCall('build', 'pnpm build', 2),
        { kind: 'turn_ended', stopReason: 'end_turn', ts: 3 },
        { kind: 'user_message', content: 'Use the small grid', ts: 4 },
        { kind: 'turn_started', ts: 5 },
        ...sinceTurnStart,
      ],
      null,
    );

    expect(runningToolDisplay(model)?.text ?? null).toBe(named);
  });

  test('names a running MCP call the way its transcript row does, not by the id the adapter sent', () => {
    const mcpCall = (server: string, tool: string, rawInput: unknown): RenderedItem => ({
      ...toolCall(`mcp__${server}__${tool}`, 'in_progress', rawInput, {
        name: `mcp__${server}__${tool}`,
        server,
        tool,
      }),
      toolKind: 'other',
    });

    expect(
      runningToolDisplay(
        oneTurn([
          mcpCall('open-knowledge', 'write', { document: { path: 'meetings/standup.md' } }),
        ]),
      ),
    ).toEqual({ text: 'OpenKnowledge · write', preview: 'meetings/standup', verbatim: true });
    expect(runningToolDisplay(oneTurn([mcpCall('linear-server', 'list_issues', {})]))).toEqual({
      text: 'linear-server · list_issues',
      verbatim: true,
    });
  });

  test('a Claude Code Bash call shows the command it runs beside its name', () => {
    expect(
      runningToolDisplay(
        oneTurn([
          toolCall(
            'Bash',
            'in_progress',
            { command: 'git log --oneline -5' },
            { name: 'Bash', server: null, tool: 'Bash' },
          ),
        ]),
      ),
    ).toEqual({ text: 'Bash', preview: 'git log --oneline -5', verbatim: true });
  });

  test('a call with a blank title still shows the command it runs', () => {
    expect(
      runningToolDisplay(oneTurn([toolCall('', 'in_progress', { command: 'pnpm test' })])),
    ).toEqual({
      text: '',
      preview: 'pnpm test',
      verbatim: true,
    });
  });

  test('a running call with a blank title has nothing to name', () => {
    expect(runningToolDisplay(oneTurn([toolCall('', 'in_progress')]))).toBeNull();
    expect(runningToolDisplay(oneTurn([toolCall('  \n ', 'in_progress')]))).toBeNull();
    expect(
      runningToolDisplay(oneTurn([toolCall('', 'in_progress', { command: '  ' })])),
    ).toBeNull();
  });
});

describe('thinking rotation', () => {
  test('moves to any other line, never to the one it shows', () => {
    const count = thinkingStatusLines().length;
    for (let current = 0; current < count; current++) {
      const reached = new Set<number>();
      for (let step = 0; step < 200; step++) {
        reached.add(nextThinkingIndex(current, count, step / 200));
      }
      const others = Array.from({ length: count }, (_, line) => line).filter(
        (line) => line !== current,
      );
      expect([...reached].toSorted((a, b) => a - b)).toEqual(others);
    }
  });
});
