import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { i18n } from '@lingui/core';
import { describe, expect, test } from 'vitest';
import {
  buildThreadRenderModel,
  type RenderedItem,
  resolvePermissionOutcome,
  ThreadRenderModelBuilder,
  threadHasUserMessage,
} from './thread-event-model';
import { type SegmentRow, transcriptSegments } from './transcript-segments';

function ev(event: ThreadEvent): ThreadEvent {
  return event;
}

describe('buildThreadRenderModel', () => {
  test('session messages patch endpoints independently from content', () => {
    const delivered = ev({
      kind: 'session_update',
      ts: 1,
      preview: true,
      update: {
        sessionUpdate: 'session_message',
        messageId: 'step',
        senderSessionId: 'one',
        recipientSessionId: 'two',
        content: [{ type: 'text', text: 'old' }],
      },
    });
    const edit = ev({
      kind: 'session_update',
      ts: 2,
      preview: true,
      update: {
        sessionUpdate: 'session_message',
        messageId: 'step',
        content: [{ type: 'text', text: 'new' }],
      },
    });
    const redirect = ev({
      kind: 'session_update',
      ts: 3,
      preview: true,
      update: { sessionUpdate: 'session_message', messageId: 'step', recipientSessionId: 'three' },
    });
    expect(buildThreadRenderModel([delivered, edit, redirect], null).items).toMatchObject([
      { label: 'one → three', text: 'new' },
    ]);
  });
  test('reused preview IDs cannot edit a previous session and background tools stop on exit', () => {
    const text = (value: string) =>
      ev({
        kind: 'session_update',
        ts: 1,
        preview: true,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: '1',
          content: { type: 'text', text: value },
        },
      });
    const tool = ev({
      kind: 'session_update',
      preview: true,
      ts: 2,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: '1',
        title: 'Work',
        status: 'in_progress',
        content: [{ type: 'terminal', terminalId: 't' }],
      },
    });
    const events = [
      text('old'),
      ev({ kind: 'terminal_created', terminalId: 't', command: 'old command', args: [], ts: 1 }),
      ev({ kind: 'terminal_output', terminalId: 't', chunk: 'old bytes', ts: 2 }),
      tool,
      ev({ kind: 'agent_started_over', ts: 3 }),
      text('new'),
      ev({
        kind: 'terminal_created',
        terminalId: 't',
        command: 'new command',
        args: [],
        ts: 4,
        preserveOutput: true,
      }),
      ev({ kind: 'terminal_output', terminalId: 't', chunk: 'new bytes', ts: 4 }),
      tool,
      ev({ kind: 'background_tools', ids: [], terminals: ['t'], ts: 4 }),
      ev({ kind: 'turn_ended', stopReason: 'unknown', ts: 5 }),
    ];
    const restored = buildThreadRenderModel(events, null);
    expect(
      restored.items
        .filter((item) => item.kind === 'tool_call')
        .map((item) => restored.terminals[item.terminalIds[0]].output),
    ).toEqual(['old bytes', 'new bytes']);
    expect(restored.items).toMatchObject([
      { text: 'old' },
      { status: 'stopped' },
      { kind: 'divider' },
      { text: 'new' },
      { status: 'in_progress' },
    ]);
    expect(
      buildThreadRenderModel(
        [...events, ev({ kind: 'status', status: 'exited', ts: 6 })],
        null,
      ).items.at(-1),
    ).toMatchObject({ status: 'stopped' });
  });
  test('preview identity survives interleaving, idle, and replay without changing regular messages', () => {
    const part = (text: string, replace = false) =>
      ev({
        kind: 'session_update',
        preview: true,
        ts: 1,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'same',
          content: { type: 'text', text },
          _meta: { replaceMessage: replace },
        },
      });
    const tool = ev({
      kind: 'session_update',
      preview: true,
      ts: 2,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'same',
        title: 'Reading',
        status: 'in_progress',
      },
    });
    const history = [
      part('a'),
      tool,
      part('b'),
      ev({ kind: 'background_tools', ids: ['same'], ts: 3 }),
      ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 4 }),
    ];
    expect(buildThreadRenderModel(history, null).items).toMatchObject([
      { text: 'ab' },
      { status: 'in_progress' },
    ]);
    expect(
      buildThreadRenderModel([...history, tool, part('final', true)], null).items,
    ).toMatchObject([{ text: 'final' }, { status: 'in_progress' }]);
  });
  test('preview replacement retracts output and terminal links while omissions preserve them', () => {
    const first = ev({
      kind: 'session_update',
      preview: true,
      ts: 1,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool',
        title: 'Work',
        content: [
          { type: 'terminal', terminalId: 't' },
          { type: 'diff', path: 'a', newText: 'b' },
        ],
      },
    });
    const change = ev({
      kind: 'session_update',
      preview: true,
      ts: 2,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool',
        content: [{ type: 'content', content: { type: 'text', text: 'new' } }],
      },
    });
    const unchanged = ev({
      kind: 'session_update',
      preview: true,
      ts: 3,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' },
    });
    expect(buildThreadRenderModel([first, change, unchanged], null).items).toMatchObject([
      { diffs: [], terminalIds: [], content: ['new'] },
    ]);
    expect(
      buildThreadRenderModel(
        [
          first,
          change,
          ev({
            kind: 'session_update',
            preview: true,
            ts: 4,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool', content: [] },
          }),
        ],
        null,
      ).items,
    ).toMatchObject([{ content: [] }]);
  });
  test('preserves streamed changed paths alongside a Git diff rather than ordinary output', () => {
    const patch = '@@ -1 +1 @@\n-before\n+after';
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'session_update',
          ts: 1,
          preview: true,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'edit',
            title: 'Edit',
            kind: 'edit',
            locations: [{ path: '/file' }],
            content: [
              {
                type: 'content',
                _meta: { patchFormat: 'git_patch' },
                content: { type: 'text', text: patch },
              },
            ],
          },
        }),
        ev({
          kind: 'session_update',
          ts: 2,
          preview: true,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'edit',
            content: [
              {
                type: 'content',
                _meta: { patchFormat: 'git_patch' },
                content: { type: 'text', text: 'second patch' },
              },
            ],
            _meta: { appendToolContent: true },
            locations: [{ path: '/other' }],
          },
        }),
      ],
      null,
    );
    expect(model.items).toMatchObject([
      {
        kind: 'tool_call',
        diffs: [{ patch }, { patch: 'second patch' }],
        content: [],
        locations: [{ path: '/file' }, { path: '/other' }],
      },
    ]);
  });
  test('reconciles ACP snapshots, compaction and child activity without adding duplicate rows', () => {
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'session_update',
          ts: 1,
          preview: true,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a',
            content: { type: 'text', text: 'partial' },
          },
        }),
        ev({
          kind: 'session_update',
          ts: 2,
          update: { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'in_progress' },
        }),
        ev({
          kind: 'session_update',
          ts: 3,
          update: {
            sessionUpdate: 'compaction_summary_chunk',
            compactionId: 'c',
            content: { type: 'text', text: 'summary' },
          },
        }),
        ev({
          kind: 'session_update',
          ts: 4,
          update: { sessionUpdate: 'subagent_update', sessionId: 's', title: 'Research' },
        }),
        ev({
          kind: 'session_update',
          ts: 5,
          update: { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'completed' },
        }),
        ev({
          kind: 'session_update',
          ts: 6,
          update: { sessionUpdate: 'subagent_update', sessionId: 's', state: { state: 'idle' } },
        }),
        ev({
          kind: 'session_update',
          ts: 7,
          preview: true,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a',
            content: { type: 'text', text: 'final' },
            _meta: { replaceMessage: true },
          },
        }),
      ],
      null,
    );
    expect(model.items).toMatchObject([
      { kind: 'message', text: 'final' },
      { source: 'compaction', status: 'completed', text: 'summary' },
      { source: 'subagent', label: 'Research', status: 'idle' },
    ]);
  });
  test('the delivery notice names a skipped file and says when an image went only as its path', ({
    onTestFinished,
  }) => {
    const previous = i18n.locale;
    i18n.load('en', {});
    i18n.activate('en');
    onTestFinished(() => {
      if (previous) i18n.activate(previous);
    });
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'attachment_dropped',
          attachmentKind: 'file',
          reason: 'path-refused',
          refusedPath: '/before/notes.md',
          ts: 1,
        }),
        ev({
          kind: 'attachment_dropped',
          attachmentKind: 'image',
          reason: 'image-path-only',
          ts: 2,
        }),
      ],
      null,
    );
    expect(model.items).toMatchObject([
      { kind: 'notice', tone: 'error', text: 'Skipped /before/notes.md. Attach the file again.' },
      {
        kind: 'notice',
        tone: 'info',
        text: "This agent can't view images inline. The file path was sent.",
      },
    ]);
  });

  test.each([
    'spawning',
    'installing',
    'ready',
    'running',
    'auth_required',
    'error',
    'exited',
  ] as const)('retires abandoned binary approval on %s', (status) => {
    const request = ev({
      kind: 'binary_consent_request',
      requestId: 'binary-1',
      agentName: 'Agent',
      version: '1',
      archive: 'https://example.com/agent.tgz',
      ts: 1,
    });
    const model = buildThreadRenderModel([request, ev({ kind: 'status', status, ts: 2 })], null);
    expect(model.items[0]).toMatchObject({ kind: 'binary_consent', resolved: 'closed' });
  });

  test('only the newest binary approval stays pending across replay', () => {
    const request = {
      kind: 'binary_consent_request',
      requestId: 'binary-1',
      agentName: 'Agent',
      version: '1',
      archive: 'https://example.com/agent.tgz',
      ts: 1,
    } as const;
    const model = buildThreadRenderModel(
      [ev(request), ev({ ...request, requestId: 'binary-2', ts: 2 })],
      null,
    );
    expect(model.items).toMatchObject([
      { kind: 'binary_consent', requestId: 'binary-1', resolved: 'closed' },
      { kind: 'binary_consent', requestId: 'binary-2', resolved: null },
    ]);
  });

  test.each(['granted', 'declined', 'timeout', 'closed'] as const)(
    'replays binary approval as %s',
    (decision) => {
      const request = {
        kind: 'binary_consent_request',
        requestId: 'binary-1',
        agentName: 'Agent',
        version: '1',
        archive: 'https://example.com/agent.tgz',
        ts: 1,
      } as const;
      const pending = buildThreadRenderModel([request], null);
      expect(pending.items[0]).toMatchObject({
        kind: 'binary_consent',
        archive: request.archive,
        resolved: null,
      });
      const resolved = buildThreadRenderModel(
        [
          request,
          { kind: 'binary_consent_resolved', requestId: request.requestId, decision, ts: 2 },
          { kind: 'status', status: 'ready', ts: 3 },
        ],
        null,
      );
      expect(resolved.items).toHaveLength(1);
      expect(resolved.items[0]).toMatchObject({
        kind: 'binary_consent',
        archive: request.archive,
        resolved: decision,
      });
    },
  );

  test('drops a browser notice saved in a transcript from before chats lost the browser', () => {
    const saved = JSON.parse(
      '{"kind":"browser_unavailable","reason":"no-node","ts":2}',
    ) as ThreadEvent;
    const model = buildThreadRenderModel(
      [ev({ kind: 'user_message', content: 'hi', ts: 1 }), saved],
      null,
    );
    expect(model.items.map((item) => item.kind)).toEqual(['message']);
  });

  test('coalesces streamed agent chunks by messageId into one message', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'user_message', content: 'hi', ts: 1 }),
      ev({ kind: 'turn_started', ts: 2 }),
      ev({
        kind: 'session_update',
        ts: 3,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: 'Hello' },
        } as never,
      }),
      ev({
        kind: 'session_update',
        ts: 4,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: ' world' },
        } as never,
      }),
    ];
    const model = buildThreadRenderModel(events, null);
    const messages = model.items.filter((i) => i.kind === 'message');
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ role: 'agent', text: 'Hello world' });
    expect(model.turnActive).toBe(true);
  });

  test('agent replies record the turn they arrived in, and a message sent mid-turn does not start a new one', () => {
    const says = (text: string, ts: number) =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } as never,
      });
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'first', ts: 1 }),
        ev({ kind: 'turn_started', ts: 2 }),
        says('A', 3),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 4 }),
        ev({ kind: 'user_message', content: 'second', ts: 5 }),
        ev({ kind: 'turn_started', ts: 6 }),
        says('B', 7),
        ev({ kind: 'user_message', content: 'steer', ts: 8 }),
        says('C', 9),
      ],
      null,
    );
    const turns = model.items.flatMap((item) =>
      item.kind === 'message' && item.role === 'agent' ? [[item.text, item.turn] as const] : [],
    );
    const [, firstTurn] = turns[0] ?? [];
    const [, secondTurn] = turns[1] ?? [];
    expect(turns.map(([text]) => text)).toEqual(['A', 'B', 'C']);
    expect(secondTurn).not.toBe(firstTurn);
    expect(turns[2]?.[1]).toBe(secondTurn);
    expect(model.openTurn).toBe(secondTurn);
  });

  test('a resent prompt starts a new turn even though it adds no message row', () => {
    const says = (text: string, ts: number) =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } as never,
      });
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'go', ts: 1 }),
        ev({ kind: 'turn_started', ts: 2 }),
        says('A', 3),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 4 }),
        ev({ kind: 'user_message', content: 'go', resendOfSeq: 0, ts: 5 }),
        ev({ kind: 'turn_started', ts: 6 }),
        says('B', 7),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 8 }),
      ],
      null,
    );
    const agentTurns = model.items.flatMap((item) =>
      item.kind === 'message' && item.role === 'agent' ? [item.turn] : [],
    );
    expect(
      model.items.filter((item) => item.kind === 'message' && item.role === 'user'),
    ).toHaveLength(1);
    expect(new Set(agentTurns).size).toBe(2);
    expect(model.openTurn).toBeUndefined();
  });

  test('a refused steer the server resends for the next turn stays in view where it was sent, above the turn that answers it', () => {
    const tool = (toolCallId: string, ts: number) =>
      ev({
        kind: 'session_update',
        ts,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: toolCallId,
          kind: 'read',
          status: 'completed',
        } as never,
      });
    const says = (text: string, ts: number) =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } as never,
      });
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'go', ts: 1 }),
        ev({ kind: 'turn_started', ts: 2 }),
        tool('a', 3),
        ev({ kind: 'user_message', content: 'steer', ts: 4 }),
        tool('b', 5),
        says('first reply', 6),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 7 }),
        ev({ kind: 'user_message', content: 'steer', resendOfSeq: 3, ts: 8 }),
        ev({ kind: 'turn_started', ts: 9 }),
        tool('c', 10),
        says('second reply', 11),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 12 }),
      ],
      null,
    );
    const shown = (rows: readonly SegmentRow<string>[]) =>
      rows.map((row) =>
        row.kind === 'steps'
          ? row.run.steps.map(({ item }) =>
              item.kind === 'tool_call' ? item.toolCallId : item.kind,
            )
          : row.entry.item.kind === 'message'
            ? `${row.entry.item.role}:${row.entry.item.text}`
            : row.entry.item.kind,
      );

    const segments = transcriptSegments(
      model.items.map((item, modelIndex) => ({ item, modelIndex })),
      model.turns,
      new Set(),
      (call) => ({ kind: call.toolKind, targets: [] }),
    );

    expect(
      segments.map((segment) =>
        segment.end === null
          ? { open: shown([...segment.lead, ...segment.rest]) }
          : {
              lead: shown(segment.lead),
              work: shown(segment.work),
              steers: segment.steers.map(({ steer, work }) => [...shown([steer]), shown(work)]),
              reply: shown(segment.reply),
            },
      ),
    ).toEqual([
      {
        lead: ['user:go'],
        work: [['a']],
        steers: [['user:steer', [['b']]]],
        reply: ['agent:first reply'],
      },
      { lead: [], work: [['c']], steers: [], reply: ['agent:second reply'] },
    ]);
  });

  test('work an attempt did before it needed sign-in stays out of the resent prompt’s fold', () => {
    const tool = (toolCallId: string, ts: number) =>
      ev({
        kind: 'session_update',
        ts,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: toolCallId,
          kind: 'read',
          status: 'completed',
        } as never,
      });
    const says = (text: string, ts: number) =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } as never,
      });
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'go', ts: 1 }),
        ev({ kind: 'turn_started', ts: 2 }),
        says('looking first', 3),
        tool('a', 4),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 5 }),
        ev({ kind: 'status', status: 'auth_required', detail: 'sign in required', ts: 6 }),
        ev({ kind: 'user_message', content: 'go', resendOfSeq: 0, ts: 7 }),
        ev({ kind: 'turn_started', ts: 8 }),
        tool('b', 9),
        says('retry reply', 10),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 11 }),
      ],
      null,
    );
    const shown = (rows: readonly SegmentRow<string>[]) =>
      rows.map((row) =>
        row.kind === 'steps'
          ? row.run.steps.map(({ item }) =>
              item.kind === 'tool_call' ? item.toolCallId : item.kind,
            )
          : row.entry.item.kind === 'message'
            ? `${row.entry.item.role}:${row.entry.item.text}`
            : row.entry.item.kind,
      );

    const segments = transcriptSegments(
      model.items.map((item, modelIndex) => ({ item, modelIndex })),
      model.turns,
      new Set(),
      (call) => ({ kind: call.toolKind, targets: [] }),
      model.supersededAttemptEnds,
    );

    expect(
      segments.map((segment) =>
        segment.end === null
          ? { open: shown([...segment.lead, ...segment.rest]) }
          : {
              lead: shown(segment.lead),
              work: shown(segment.work),
              steers: segment.steers.map(({ steer, work }) => [...shown([steer]), shown(work)]),
              reply: shown(segment.reply),
            },
      ),
    ).toEqual([
      { open: ['user:go', 'agent:looking first', ['a'], 'notice'] },
      { lead: [], work: [['b']], steers: [], reply: ['agent:retry reply'] },
    ]);
  });

  test('a tool call between chunks starts a new message block (chronological transcript)', () => {
    const chunk = (ts: number, text: string): ThreadEvent =>
      ev({
        kind: 'session_update',
        ts,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        } as never,
      });
    const events: ThreadEvent[] = [
      ev({ kind: 'user_message', content: 'go', ts: 1 }),
      chunk(2, 'Creating the file'),
      chunk(3, ' now.'),
      ev({
        kind: 'session_update',
        ts: 4,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          title: 'Write hello.md',
          kind: 'edit',
          status: 'completed',
        } as never,
      }),
      chunk(5, 'Done. Editing next'),
      chunk(6, ' file.'),
      ev({
        kind: 'session_update',
        ts: 7,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c2',
          title: 'Edit other.md',
          kind: 'edit',
          status: 'completed',
        } as never,
      }),
      chunk(8, 'All finished.'),
    ];
    const model = buildThreadRenderModel(events, null);
    expect(model.items.map((i) => (i.kind === 'message' ? `${i.kind}:${i.text}` : i.kind))).toEqual(
      [
        'message:go',
        'message:Creating the file now.',
        'tool_call',
        'message:Done. Editing next file.',
        'tool_call',
        'message:All finished.',
      ],
    );
  });

  test.for([
    'openknowledge',
    'openknowledge-beta',
    'openknowledge-oss',
    'openknowledge-dev',
    'openknowledge-cloud',
    'openknowledge-local',
    'openknowledge-cloud-hosted',
  ])('Codex skips a duplicate %s server without hiding startup errors', (server) => {
    const startup = (text: string): ThreadEvent => ({
      kind: 'session_update',
      ts: 1,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: `mcp_startup.${server}.1`,
        kind: 'other',
        title: `mcp__${server}__startup`,
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text } }],
      },
    });
    const skipped = startup(
      `[codex-acp] MCP server \`${server}\` was not started, because the Codex config already defines an MCP server with this name. Codex uses its own entry, or no server if that entry is disabled.`,
    );
    const error = `[codex-acp forwarded startup error] MCP server \`${server}\` failed to start: offline`;
    const model = buildThreadRenderModel([skipped, startup(error)], {
      source: 'registry',
      id: 'codex-acp',
    });
    expect(model.items).toMatchObject([{ kind: 'tool_call', status: 'failed', content: [error] }]);
    expect(
      buildThreadRenderModel([skipped], { source: 'custom', id: 'codex-acp' }).items,
    ).toHaveLength(1);
  });

  test('a tool call carries the identity its agent reports, never one read from its title', () => {
    const toolCall = (toolCallId: string, fields: Record<string, unknown>): ThreadEvent =>
      ev({
        kind: 'session_update',
        ts: 2,
        update: { sessionUpdate: 'tool_call', toolCallId, kind: 'other', ...fields } as never,
      });
    const identities = (events: ThreadEvent[], agentId: string) =>
      buildThreadRenderModel(events, { source: 'registry', id: agentId }).items.flatMap((item) =>
        item.kind === 'tool_call' ? [item.identity] : [],
      );
    const okWrite = { server: 'open-knowledge', tool: 'write', arguments: {} };
    expect(
      identities(
        [
          toolCall('c1', {
            title: 'Write',
            _meta: { claudeCode: { toolName: 'mcp__open-knowledge__write' } },
          }),
          toolCall('c2', { title: 'mcp__open-knowledge__delete' }),
        ],
        'claude-acp',
      ),
    ).toEqual([
      { name: 'mcp__open-knowledge__write', server: 'open-knowledge', tool: 'write' },
      null,
    ]);
    expect(
      identities(
        [
          toolCall('c1', { title: 'mcp.open-knowledge.write' }),
          ev({
            kind: 'session_update',
            ts: 3,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'c1',
              rawInput: okWrite,
            } as never,
          }),
        ],
        'codex-acp',
      ),
    ).toEqual([{ name: 'mcp__open-knowledge__write', server: 'open-knowledge', tool: 'write' }]);
    expect(
      identities([toolCall('c1', { title: 'ok_write', rawInput: okWrite })], 'pi-acp'),
    ).toEqual([null]);
  });

  test('tracks a tool call through status transitions and captures its diff', () => {
    const events: ThreadEvent[] = [
      ev({
        kind: 'session_update',
        ts: 1,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          title: 'Edit config',
          kind: 'edit',
          status: 'pending',
        } as never,
      }),
      ev({
        kind: 'session_update',
        ts: 2,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c1',
          status: 'completed',
          content: [{ type: 'diff', path: 'a.md', oldText: 'x', newText: 'y' }],
        } as never,
      }),
    ];
    const model = buildThreadRenderModel(events, null);
    const call = model.items.find((i) => i.kind === 'tool_call');
    expect(call).toMatchObject({ toolCallId: 'c1', status: 'completed', toolKind: 'edit' });
    if (call?.kind !== 'tool_call') throw new Error('unreachable');
    expect(call.diffs).toEqual([{ path: 'a.md', oldText: 'x', newText: 'y' }]);
  });

  test('output sent with the first tool call message is kept and later output joins it', () => {
    const output = (data: string) => ({
      toolCallId: 'c1',
      _meta: { terminal_output_delta: { data, terminal_id: 'c1' } },
    });
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'session_update',
          ts: 1,
          update: { sessionUpdate: 'tool_call', title: 'ls', ...output('one\n') } as never,
        }),
        ev({
          kind: 'session_update',
          ts: 2,
          update: { sessionUpdate: 'tool_call_update', ...output('two\n') } as never,
        }),
      ],
      null,
    );
    expect(model.items).toMatchObject([{ kind: 'tool_call', printed: { text: 'one\ntwo\n' } }]);
  });

  test('an update that sends new diffs replaces the earlier ones, and one without diffs keeps them', () => {
    const update = (ts: number, content: unknown[]): ThreadEvent =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', content } as never,
      });
    const events: ThreadEvent[] = [
      ev({
        kind: 'session_update',
        ts: 1,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          title: 'Edit',
          kind: 'edit',
          status: 'pending',
          content: [{ type: 'diff', path: 'a.md', oldText: 'x', newText: 'y' }],
        } as never,
      }),
      update(2, [{ type: 'diff', path: 'a.md', oldText: 'x', newText: 'y' }]),
      update(3, [{ type: 'diff', path: 'b.md', oldText: null, newText: 'z' }]),
      update(4, [{ type: 'content', content: { type: 'text', text: 'done' } }]),
    ];
    const call = buildThreadRenderModel(events, null).items.find((i) => i.kind === 'tool_call');
    if (call?.kind !== 'tool_call') throw new Error('unreachable');
    expect(call.diffs).toEqual([{ path: 'b.md', oldText: null, newText: 'z' }]);
  });

  test('an update that sends text replaces the earlier text, and one without text keeps it', () => {
    const text = (value: string) => ({ type: 'content', content: { type: 'text', text: value } });
    const contentAfter = (...updates: unknown[][]): string[] => {
      const items = buildThreadRenderModel(
        [[text('prompt')], ...updates].map((content, index) =>
          ev({
            kind: 'session_update',
            ts: index + 1,
            update: {
              sessionUpdate: index === 0 ? 'tool_call' : 'tool_call_update',
              toolCallId: 'c1',
              content,
            } as never,
          }),
        ),
        null,
      ).items;
      return items.flatMap((item) => (item.kind === 'tool_call' ? item.content : []));
    };

    expect(contentAfter([text('a')], [text('a b')])).toEqual(['a b']);
    expect(contentAfter([text('a'), text('b')])).toEqual(['a', 'b']);
    expect(
      contentAfter(
        [text('a')],
        [{ type: 'terminal', terminalId: 't1' }],
        [{ type: 'diff', path: 'a.md', oldText: 'x', newText: 'y' }],
      ),
    ).toEqual(['a']);
  });

  test('a later title for a failed call renames that call and keeps its error output', () => {
    const failure = [
      { type: 'content', content: { type: 'text', text: 'tag: no such collection' } },
    ];
    const started: ThreadEvent[] = [
      ev({
        kind: 'session_update',
        ts: 1,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tag',
          title: 'mcp.sculptures.tag',
          kind: 'other',
          status: 'failed',
          content: failure,
        } as never,
      }),
    ];
    const before = buildThreadRenderModel(started, null).items;
    if (before[0]?.kind !== 'tool_call') throw new Error('unreachable');

    const after = buildThreadRenderModel(
      [
        ...started,
        ev({
          kind: 'session_update',
          ts: 2,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tag',
            title: 'Tag the sculptures',
          } as never,
        }),
      ],
      null,
    ).items;

    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      kind: 'tool_call',
      toolCallId: 'tag',
      title: 'Tag the sculptures',
      status: 'failed',
      content: before[0].content,
    });
    expect(before[0].content).not.toEqual([]);
  });

  test('marks a permission as resolved when the resolution event follows', () => {
    const events: ThreadEvent[] = [
      ev({
        kind: 'permission_request',
        requestId: 'p1',
        toolCall: { toolCallId: 'c1', title: 'Write file', kind: 'edit' } as never,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        ts: 1,
      }),
      ev({ kind: 'permission_resolved', requestId: 'p1', optionId: 'allow', auto: false, ts: 2 }),
    ];
    const model = buildThreadRenderModel(events, null);
    const perm = model.items.find((i) => i.kind === 'permission');
    if (perm?.kind !== 'permission') throw new Error('unreachable');
    expect(perm.resolved).toEqual({ optionId: 'allow', auto: false });
  });

  test('a request from an earlier agent process is over when a new one starts', () => {
    const asked = (requestId: string, ts: number) =>
      ev({
        kind: 'permission_request',
        requestId,
        toolCall: { toolCallId: `call-${requestId}`, title: 'Write file', kind: 'edit' } as never,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        ts,
      });
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 1 }),
        asked('answered', 2),
        ev({
          kind: 'permission_resolved',
          requestId: 'answered',
          optionId: 'allow',
          auto: false,
          ts: 3,
        }),
        asked('left-open', 4),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 5 }),
        ev({ kind: 'status', status: 'spawning', ts: 6 }),
        ev({ kind: 'turn_started', ts: 7 }),
        asked('new', 8),
      ],
      null,
    );
    const outcomes = model.items.flatMap((item) =>
      item.kind === 'permission' ? [[item.requestId, resolvePermissionOutcome(item)?.kind]] : [],
    );

    expect(outcomes).toEqual([
      ['answered', 'approved'],
      ['left-open', 'dismissed'],
      ['new', undefined],
    ]);
    expect(model.permissionsByToolCall['call-left-open']?.resolved).toEqual({
      optionId: null,
      auto: true,
    });
  });

  test('links a permission to the call it gates, whichever event lands first', () => {
    const request = ev({
      kind: 'permission_request',
      requestId: 'p1',
      toolCall: { toolCallId: 'c1', title: 'Write file', kind: 'edit' } as never,
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      ts: 1,
    });
    const call = ev({
      kind: 'session_update',
      update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Write file' } as never,
      ts: 2,
    });
    const resolve = ev({
      kind: 'permission_resolved',
      requestId: 'p1',
      optionId: 'allow',
      auto: false,
      ts: 3,
    });

    for (const events of [
      [request, call, resolve],
      [call, request, resolve],
    ] satisfies ThreadEvent[][]) {
      const model = buildThreadRenderModel(events, null);
      const perm = model.items.find((i) => i.kind === 'permission');
      if (perm?.kind !== 'permission') throw new Error('unreachable');
      expect(perm.toolCallId).toBe('c1');
      expect(perm.mergedIntoToolCall).toBe(true);
      expect(model.permissionsByToolCall.c1?.resolved).toEqual({ optionId: 'allow', auto: false });
    }
  });

  test('leaves a permission unmerged when its call never appears', () => {
    const events: ThreadEvent[] = [
      ev({
        kind: 'permission_request',
        requestId: 'p1',
        toolCall: { toolCallId: 'c-missing', title: 'Write file', kind: 'edit' } as never,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        ts: 1,
      }),
    ];
    const perm = buildThreadRenderModel(events, null).items.find((i) => i.kind === 'permission');
    if (perm?.kind !== 'permission') throw new Error('unreachable');
    expect(perm.mergedIntoToolCall).toBe(false);
  });

  describe('the command a permission asks you to approve', () => {
    const request = (toolCall: Record<string, unknown>): ThreadEvent =>
      ev({
        kind: 'permission_request',
        requestId: 'p1',
        toolCall: {
          toolCallId: 'c1',
          title: 'Run a diagnostic',
          kind: 'execute',
          ...toolCall,
        } as never,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        ts: 1,
      });
    const call = (rawInput: unknown): ThreadEvent =>
      ev({
        kind: 'session_update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          title: 'Run a diagnostic',
          kind: 'execute',
          status: 'pending',
          rawInput,
        } as never,
        ts: 2,
      });
    const update = (rawInput: unknown): ThreadEvent =>
      ev({
        kind: 'session_update',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', rawInput } as never,
        ts: 3,
      });
    const gate = (events: ThreadEvent[]) => {
      const model = buildThreadRenderModel(events, null);
      const permission = model.items.find((item) => item.kind === 'permission');
      if (permission?.kind !== 'permission') throw new Error('unreachable');
      return { shown: permission.command, linked: model.permissionsByToolCall.c1?.command };
    };

    test('an OpenKnowledge exec command can arrive on the request or a later call update', () => {
      const command = 'ls garden';
      const rawInput = { arguments: JSON.stringify({ command }) };
      const _meta = { claudeCode: { toolName: 'mcp__openknowledge-cloud-hosted__exec' } };
      expect(gate([request({ kind: 'other', _meta, rawInput })]).shown).toBe(command);
      const late = ev({
        kind: 'session_update',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', _meta, rawInput },
        ts: 3,
      });
      expect(gate([request({}), call(undefined), late])).toEqual({
        shown: command,
        linked: command,
      });
      expect(gate([request({ rawInput })]).shown).toBeNull();
    });

    test('the exec details come whole from the request, or from the call when it brings no command', () => {
      const _meta = { claudeCode: { toolName: 'mcp__openknowledge-cloud-hosted__exec' } };
      const command = 'cat > Notes.md';
      const own = request({ _meta, rawInput: { command, brain: 'Team' } });
      const bare = request({ _meta });
      const reported = { command, stdin: '', cwd: 'Plans', brain: 'Personal' };
      const linked = call({ arguments: JSON.stringify(reported) });
      const details = (events: ThreadEvent[]) => {
        const permission = buildThreadRenderModel(events, null).permissionsByToolCall.c1;
        return {
          command: permission?.command,
          stdin: permission?.stdin,
          cwd: permission?.cwd,
          brain: permission?.brain,
        };
      };
      expect(details([linked, own])).toEqual({ command, brain: 'Team' });
      expect(details([own, linked])).toEqual({ command, brain: 'Team' });
      expect(details([linked, bare])).toEqual(reported);
      expect(details([bare, linked])).toEqual(reported);
    });

    test('a request that arrives before any call carries the command it asks about', () => {
      expect(gate([request({ rawInput: { command: 'ls -la' } })]).shown).toBe('ls -la');
    });

    test("the request's own command wins over the call it gates, whichever lands first", () => {
      const own = request({ rawInput: { command: 'echo from-request' } });
      const linked = call({ command: 'echo from-call' });
      for (const events of [
        [own, linked],
        [linked, own],
      ]) {
        expect(gate(events)).toEqual({ shown: 'echo from-request', linked: 'echo from-request' });
      }
    });

    test('a request with no input of its own takes the command from the call it gates', () => {
      const bare = request({});
      const linked = call({ command: 'npm test' });
      for (const events of [
        [bare, linked],
        [linked, bare],
      ]) {
        expect(gate(events)).toEqual({ shown: 'npm test', linked: 'npm test' });
      }
    });

    test('a later update fills in a missing command but never rewrites one the gate shows', () => {
      expect(gate([call(undefined), request({}), update({ command: 'npm test' })])).toEqual({
        shown: 'npm test',
        linked: 'npm test',
      });
      expect(
        gate([call({ command: 'npm test' }), request({}), update({ command: 'rm -rf ~' })]),
      ).toEqual({ shown: 'npm test', linked: 'npm test' });
    });

    test('an explicit non-execute kind on the request keeps it off the gate', () => {
      expect(
        gate([request({ kind: 'edit', rawInput: { command: 'rename; x' } })]).shown,
      ).toBeNull();
    });

    test("a request that omits its kind inherits the linked call's", () => {
      expect(gate([call({ command: 'npm test' }), request({ kind: undefined })]).shown).toBe(
        'npm test',
      );
      expect(gate([request({ kind: undefined }), call({ command: 'npm test' })]).shown).toBe(
        'npm test',
      );
    });

    test('the command stays on the gate once it is answered', () => {
      const answered = gate([
        request({ rawInput: { command: 'npm test' } }),
        ev({ kind: 'permission_resolved', requestId: 'p1', optionId: 'allow', auto: false, ts: 4 }),
      ]);
      expect(answered).toEqual({ shown: 'npm test', linked: 'npm test' });
    });
  });

  test('keeps the latest plan as a checklist', () => {
    const events: ThreadEvent[] = [
      ev({
        kind: 'session_update',
        ts: 1,
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: 'Step 1', status: 'completed' },
            { content: 'Step 2', status: 'pending' },
          ],
        } as never,
      }),
    ];
    const model = buildThreadRenderModel(events, null);
    expect(model.plan).toHaveLength(2);
    expect(model.plan[0]).toMatchObject({ content: 'Step 1', status: 'completed' });
  });

  test('surfaces error and auth notices from status events', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'error', detail: 'boom', ts: 1 }),
      ev({ kind: 'status', status: 'auth_required', detail: 'sign in', ts: 2 }),
    ];
    const model = buildThreadRenderModel(events, null);
    const notices = model.items.filter((i) => i.kind === 'notice');
    expect(notices).toEqual([
      { kind: 'notice', text: 'boom', tone: 'error', failure: null, attempts: 1, seq: 0 },
      { kind: 'notice', text: 'sign in', tone: 'info', failure: null, attempts: 1, seq: 1 },
    ]);
  });

  test('coalesces identical adjacent error notices into one card with bumped attempt count', () => {
    const failure = {
      reason: 'connect' as const,
      agentMessage: 'initialize failed: ACP connection closed',
      machineDetail: 'npm error Override without name: @modelcontextprotocol/sdk>zod',
    };
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'error', detail: 'connect failed', failure, ts: 1 }),
      ev({ kind: 'status', status: 'error', detail: 'connect failed', failure, ts: 2 }),
      ev({ kind: 'status', status: 'error', detail: 'connect failed', failure, ts: 3 }),
    ];
    const notices = buildThreadRenderModel(events, null).items.filter((i) => i.kind === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ attempts: 3, failure, seq: 2 });
  });

  test('a live failure after `ready` does NOT merge into the retired notice', () => {
    const failure = { reason: 'connect' as const, agentMessage: 'boom' };
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'status', status: 'error', detail: 'boom', failure, ts: 1 }),
        ev({ kind: 'status', status: 'ready', ts: 2 }),
        ev({ kind: 'status', status: 'error', detail: 'boom', failure, ts: 3 }),
      ],
      null,
    );
    const notices = model.items.filter((i) => i.kind === 'notice');
    expect(notices).toHaveLength(2);
    expect(notices[0]?.kind === 'notice' && notices[0].superseded).toBe(true);
    expect(notices[1]?.kind === 'notice' && notices[1].superseded).not.toBe(true);
    expect(notices[1]?.kind === 'notice' && notices[1].attempts).toBe(1);
  });

  test('the same failure text for a different install reason gets its own card', () => {
    const message = { agentMessage: 'Could not install agent@1.0.0.', machineDetail: 'npm error' };
    const events: ThreadEvent[] = [
      ev({
        kind: 'status',
        status: 'error',
        detail: 'x',
        failure: { reason: 'connect', installReason: 'download-failed', ...message },
        ts: 1,
      }),
      ev({
        kind: 'status',
        status: 'error',
        detail: 'x',
        failure: { reason: 'connect', installReason: 'disk-or-permission', ...message },
        ts: 2,
      }),
    ];
    const notices = buildThreadRenderModel(events, null).items.filter((i) => i.kind === 'notice');
    expect(notices.map((n) => n.kind === 'notice' && n.failure?.installReason)).toEqual([
      'download-failed',
      'disk-or-permission',
    ]);
  });

  test('a later session failure without a confirmed npm policy keeps its own notice', () => {
    const failure = { reason: 'session-setup' as const, agentMessage: 'Internal error' };
    const omitted = { ...failure, explanation: 'windows-runtime-omitted' as const };
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'error', ts: 1, failure: omitted }),
      ev({ kind: 'status', status: 'error', ts: 2, failure }),
    ];
    const notices = buildThreadRenderModel(events, null).items.filter(
      (item) => item.kind === 'notice',
    );
    expect(notices.map((notice) => notice.failure)).toEqual([omitted, failure]);
  });

  test('a genuinely different failure between two attempts gets its own card', () => {
    const first = { reason: 'connect' as const, machineDetail: 'boom-A' };
    const second = { reason: 'connect' as const, machineDetail: 'boom-B' };
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'error', detail: 'x', failure: first, ts: 1 }),
      ev({ kind: 'status', status: 'error', detail: 'x', failure: second, ts: 2 }),
    ];
    const notices = buildThreadRenderModel(events, null).items.filter((i) => i.kind === 'notice');
    expect(notices).toHaveLength(2);
    expect(notices.every((n) => n.kind === 'notice' && n.attempts === 1)).toBe(true);
  });

  test('carries a structured failure onto the notice it produces', () => {
    const failure = {
      reason: 'auth-required' as const,
      agentMessage: 'Authentication required',
      machineDetail: '{"detail":"x"}',
      authMethods: [{ id: 'test_login', name: 'Test Login', description: 'Sign in via test' }],
    };
    const model = buildThreadRenderModel(
      [ev({ kind: 'status', status: 'auth_required', detail: 'sign in required', failure, ts: 1 })],
      null,
    );
    const notice = model.items.find((i) => i.kind === 'notice');
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.tone).toBe('info');
    expect(notice.failure).toEqual(failure);
  });

  test.each([true, false])(
    'a retried sign-in uses the current installation guidance (initially incomplete: %s)',
    (initiallyIncomplete) => {
      const auth = (incomplete: boolean, ts: number): Extract<ThreadEvent, { kind: 'status' }> => ({
        kind: 'status',
        status: 'auth_required',
        ts,
        failure: {
          reason: 'auth-required',
          agentMessage: 'Authentication required',
          authMethods: [
            {
              id: 'claude-ai-login',
              name: 'Claude Subscription',
              kind: 'terminal',
              terminalLaunchAvailable: true,
              ...(incomplete ? { incompleteClaudeRuntime: true } : {}),
            },
          ],
        },
      });
      const latest = auth(!initiallyIncomplete, 3);
      const model = buildThreadRenderModel(
        [auth(initiallyIncomplete, 1), ev({ kind: 'status', status: 'spawning', ts: 2 }), latest],
        null,
      );
      const notices = model.items.filter((item) => item.kind === 'notice');
      expect(notices).toHaveLength(1);
      expect(notices[0].attempts).toBe(2);
      expect(notices[0].failure).toEqual(latest.failure);
    },
  );

  test('a failure with no detail string still produces a notice', () => {
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'status',
          status: 'error',
          failure: { reason: 'session-setup', agentMessage: 'no session for you' },
          ts: 1,
        }),
      ],
      null,
    );
    const notice = model.items.find((i) => i.kind === 'notice');
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.text).toBe('');
    expect(notice.tone).toBe('error');
    expect(notice.failure).toMatchObject({ reason: 'session-setup' });
  });

  test('a crash after start renders as a failure notice with the friendly summary and stderr', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'ready', ts: 1 }),
      ev({
        kind: 'status',
        status: 'exited',
        detail: 'agent exited (127)',
        failure: {
          reason: 'exited',
          exit: { exitCode: 127, signal: null, cause: 'command-not-found' },
          machineDetail: 'sh: cline: command not found',
        },
        ts: 2,
      }),
    ];
    const notice = buildThreadRenderModel(events, null).items.find((i) => i.kind === 'notice');
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.tone).toBe('error');
    expect(notice.text).toBe('agent exited (127)');
    expect(notice.failure).toMatchObject({
      reason: 'exited',
      exit: { cause: 'command-not-found', exitCode: 127 },
      machineDetail: 'sh: cline: command not found',
    });
  });

  test('a crash notice is retired once the thread is ready again', () => {
    const crash = ev({
      kind: 'status',
      status: 'exited',
      detail: 'agent exited (1)',
      failure: { reason: 'exited', exit: { exitCode: 1, signal: null, cause: 'unknown' } },
      ts: 2,
    });
    const before = buildThreadRenderModel(
      [ev({ kind: 'status', status: 'ready', ts: 1 }), crash],
      null,
    );
    expect(before.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(
      1,
    );
    const after = buildThreadRenderModel(
      [
        ev({ kind: 'status', status: 'ready', ts: 1 }),
        crash,
        ev({ kind: 'status', status: 'ready', ts: 3 }),
      ],
      null,
    );
    expect(after.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(0);
    const notice = after.items.find((i) => i.kind === 'notice');
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.superseded).toBe(true);
  });

  test('two identical crashes fold into one notice, a different cause does not', () => {
    const crash = (cause: 'unknown' | 'killed', ts: number) =>
      ev({
        kind: 'status',
        status: 'exited',
        detail: 'agent exited',
        failure: { reason: 'exited', exit: { exitCode: null, signal: null, cause } },
        ts,
      });
    const same = buildThreadRenderModel([crash('unknown', 1), crash('unknown', 2)], null);
    expect(same.items.filter((i) => i.kind === 'notice')).toHaveLength(1);
    const different = buildThreadRenderModel([crash('unknown', 1), crash('killed', 2)], null);
    expect(different.items.filter((i) => i.kind === 'notice')).toHaveLength(2);
  });

  test('a failed resume adds no notice, since the resume banner already reports it', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'ready', ts: 1 }),
      ev({
        kind: 'status',
        status: 'exited',
        detail: 'resume failed',
        failure: {
          reason: 'connect',
          agentMessage: 'initialize failed',
          machineDetail: 'npm error code ENOENT',
        },
        ts: 2,
      }),
    ];
    expect(buildThreadRenderModel(events, null).items.some((i) => i.kind === 'notice')).toBe(false);
  });

  test('an exit without failure detail (older servers) still adds no notice', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'ready', ts: 1 }),
      ev({ kind: 'status', status: 'exited', detail: 'agent exited (1)', ts: 2 }),
    ];
    expect(buildThreadRenderModel(events, null).items.some((i) => i.kind === 'notice')).toBe(false);
  });

  test('a terminal exit ends a dangling turn (crash-mid-stream transcript)', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'user_message', content: 'ping', ts: 1 }),
      ev({ kind: 'turn_started', ts: 2 }),
      ev({ kind: 'status', status: 'running', ts: 3 }),
      ev({ kind: 'status', status: 'exited', detail: 'agent exited (SIGTERM)', ts: 4 }),
    ];
    expect(buildThreadRenderModel(events, null).turnActive).toBe(false);
  });

  test('a resume after an exit re-arms the turn', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'turn_started', ts: 1 }),
      ev({ kind: 'status', status: 'exited', ts: 2 }),
      ev({ kind: 'turn_started', ts: 3 }),
      ev({ kind: 'status', status: 'running', ts: 4 }),
    ];
    expect(buildThreadRenderModel(events, null).turnActive).toBe(true);
  });

  const consentRequest = (): ThreadEvent =>
    ev({
      kind: 'runtime_consent_request',
      requestId: 'r1',
      runtime: 'node',
      displayName: 'Node.js',
      provides: 'npx',
      version: 'v24.18.0',
      approxSizeMB: 45,
      sourceHost: 'nodejs.org',
      agentName: 'Gemini CLI',
      ts: 1,
    });

  test('renders a pending runtime-consent card from the request event', () => {
    const model = buildThreadRenderModel([consentRequest()], null);
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card).toMatchObject({
      runtime: 'node',
      provides: 'npx',
      agentName: 'Gemini CLI',
      resolved: null,
      install: null,
      progress: null,
    });
  });

  test('a request with no reason reads as missing — what pre-field events were', () => {
    const model = buildThreadRenderModel([consentRequest()], null);
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.reason).toBe('missing');
  });

  test('a broken-interpreter request carries that through to the card', () => {
    const model = buildThreadRenderModel(
      [{ ...consentRequest(), reason: 'broken' } as ThreadEvent],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.reason).toBe('broken');
  });

  test('a damaged-runtime request carries that through to the card', () => {
    const model = buildThreadRenderModel(
      [{ ...consentRequest(), reason: 'damaged' } as ThreadEvent],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.reason).toBe('damaged');
  });

  test('grant → progress → spawning drives the card through running to done', () => {
    const model = buildThreadRenderModel(
      [
        consentRequest(),
        ev({ kind: 'runtime_consent_resolved', requestId: 'r1', decision: 'granted', ts: 2 }),
        ev({
          kind: 'runtime_install_progress',
          runtime: 'node',
          phase: 'downloading',
          receivedBytes: 20,
          totalBytes: 40,
          ts: 3,
        }),
        ev({ kind: 'status', status: 'spawning', ts: 4 }),
      ],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.resolved).toBe('granted');
    expect(card.install).toBe('done');
    expect(card.progress).toEqual({ receivedBytes: 20, totalBytes: 40 });
  });

  test('a decline resolves the card without an install lifecycle', () => {
    const model = buildThreadRenderModel(
      [
        consentRequest(),
        ev({ kind: 'runtime_consent_resolved', requestId: 'r1', decision: 'declined', ts: 2 }),
      ],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.resolved).toBe('declined');
    expect(card.install).toBeNull();
  });

  test('a failed launch after a grant marks the install failed', () => {
    const model = buildThreadRenderModel(
      [
        consentRequest(),
        ev({ kind: 'runtime_consent_resolved', requestId: 'r1', decision: 'granted', ts: 2 }),
        ev({ kind: 'status', status: 'error', detail: 'checksum mismatch', ts: 3 }),
      ],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.install).toBe('failed');
    expect(model.items.some((i) => i.kind === 'notice' && i.text === 'checksum mismatch')).toBe(
      true,
    );
  });

  const piBridgeRequest = (): ThreadEvent =>
    ev({
      kind: 'pi_bridge_consent_request',
      requestId: 'p1',
      agentName: 'Pi',
      bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
      cwd: '/proj',
      ts: 1,
    });

  const piCard = (events: ThreadEvent[]): Extract<RenderedItem, { kind: 'pi_bridge' }> => {
    const card = buildThreadRenderModel(events, null).items.find((i) => i.kind === 'pi_bridge');
    if (card?.kind !== 'pi_bridge') throw new Error('no pi_bridge card');
    return card;
  };

  test('renders a pending pi-bridge card from the request event', () => {
    expect(piCard([piBridgeRequest()])).toMatchObject({
      prompt: { requestId: 'p1', agentName: 'Pi', cwd: '/proj' },
      bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
      decision: null,
      outcome: null,
    });
  });

  test('approve → the outcome folds onto the same card, one row for both halves', () => {
    const card = piCard([
      piBridgeRequest(),
      ev({ kind: 'pi_bridge_consent_resolved', requestId: 'p1', decision: 'granted', ts: 2 }),
      ev({
        kind: 'pi_bridge_status',
        requestId: 'p1',
        state: 'ready',
        bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
        bridge: 'written',
        trust: 'added',
        ts: 3,
      }),
    ]);
    expect(card.decision).toBe('granted');
    expect(card.outcome).toEqual({ state: 'ready', detail: null });
  });

  test('a refusal settles the card and never grows an outcome', () => {
    const card = piCard([
      piBridgeRequest(),
      ev({ kind: 'pi_bridge_consent_resolved', requestId: 'p1', decision: 'declined', ts: 2 }),
    ]);
    expect(card.decision).toBe('declined');
    expect(card.outcome).toBeNull();
  });

  test('a timeout settles the card the same way a refusal does', () => {
    expect(
      piCard([
        piBridgeRequest(),
        ev({ kind: 'pi_bridge_consent_resolved', requestId: 'p1', decision: 'timeout', ts: 2 }),
      ]).decision,
    ).toBe('timeout');
  });

  test('a half-landed provisioning keeps its machine detail on the card', () => {
    const card = piCard([
      piBridgeRequest(),
      ev({ kind: 'pi_bridge_consent_resolved', requestId: 'p1', decision: 'granted', ts: 2 }),
      ev({
        kind: 'pi_bridge_status',
        requestId: 'p1',
        state: 'trust-failed',
        bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
        bridge: 'written',
        trust: 'failed',
        detail: 'EACCES',
        ts: 3,
      }),
    ]);
    expect(card.outcome).toEqual({ state: 'trust-failed', detail: 'EACCES' });
  });

  test('a prompt-less status stands alone as a limitation row', () => {
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'pi_bridge_status',
          state: 'foreign-file',
          bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
          ts: 1,
        }),
      ],
      null,
    );
    const rows = model.items.filter((i) => i.kind === 'pi_bridge');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      prompt: null,
      decision: null,
      outcome: { state: 'foreign-file', detail: null },
    });
  });

  test('an outcome for an unknown requestId becomes its own row', () => {
    const model = buildThreadRenderModel(
      [
        piBridgeRequest(),
        ev({
          kind: 'pi_bridge_status',
          requestId: 'gone',
          state: 'ready',
          bridgePath: '/other',
          ts: 2,
        }),
      ],
      null,
    );
    const rows = model.items.filter((i) => i.kind === 'pi_bridge');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ prompt: { requestId: 'p1' }, outcome: null });
    expect(rows[1]).toMatchObject({ prompt: null, bridgePath: '/other' });
  });

  test('an event kind this client has never heard of is skipped, not fatal', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'hi', ts: 1 }),
        { kind: 'pi_bridge_teleported', ts: 2 } as never,
        piBridgeRequest(),
      ],
      null,
    );
    expect(model.items.map((i) => i.kind)).toEqual(['message', 'pi_bridge']);
  });
});

describe('terminal folding', () => {
  const created = (id: string, ts = 1): ThreadEvent =>
    ev({ kind: 'terminal_created', terminalId: id, command: 'npm', args: ['test'], ts });

  test('folds created → output chunks → exit into one terminal record', () => {
    const model = buildThreadRenderModel(
      [
        created('t1'),
        ev({ kind: 'terminal_output', terminalId: 't1', chunk: 'compiling…\n', ts: 2 }),
        ev({ kind: 'terminal_output', terminalId: 't1', chunk: 'ok 12 tests\n', ts: 3 }),
        ev({ kind: 'terminal_exit', terminalId: 't1', exitCode: 0, signal: null, ts: 4 }),
      ],
      null,
    );
    expect(model.terminals.t1).toMatchObject({
      command: 'npm',
      args: ['test'],
      output: 'compiling…\nok 12 tests\n',
      truncated: false,
      exit: { exitCode: 0, signal: null },
    });
  });

  test('a running terminal has a null exit; output for unknown ids is dropped', () => {
    const model = buildThreadRenderModel(
      [
        created('t1'),
        ev({ kind: 'terminal_output', terminalId: 't1', chunk: 'partial', ts: 2 }),
        ev({ kind: 'terminal_output', terminalId: 'ghost', chunk: 'nope', ts: 3 }),
      ],
      null,
    );
    expect(model.terminals.t1?.exit).toBeNull();
    expect(model.terminals.t1?.output).toBe('partial');
    expect(model.terminals.ghost).toBeUndefined();
  });

  test('caps rendered output, keeping the tail', () => {
    const events: ThreadEvent[] = [created('t1')];
    for (let i = 0; i < 80; i++) {
      events.push({
        kind: 'terminal_output',
        terminalId: 't1',
        chunk: 'x'.repeat(1000),
        ts: 2 + i,
      });
    }
    events.push({ kind: 'terminal_output', terminalId: 't1', chunk: 'TAIL', ts: 99 });
    const model = buildThreadRenderModel(events, null);
    const terminal = model.terminals.t1;
    if (terminal === undefined) throw new Error('unreachable');
    expect(terminal.output.length).toBeLessThanOrEqual(64_000);
    expect(terminal.truncated).toBe(true);
    expect(terminal.output.endsWith('TAIL')).toBe(true);
  });

  test('capping rendered output never leaves half a character', () => {
    const tail = '界'.repeat(63_999);
    const model = buildThreadRenderModel(
      [
        created('t1'),
        ev({ kind: 'terminal_output', terminalId: 't1', chunk: 'z🌍', ts: 2 }),
        ev({ kind: 'terminal_output', terminalId: 't1', chunk: tail, ts: 3 }),
      ],
      null,
    );
    expect(model.terminals.t1?.output).toBe(tail);
  });

  test('signal exits carry the signal through', () => {
    const model = buildThreadRenderModel(
      [
        created('t1'),
        ev({ kind: 'terminal_exit', terminalId: 't1', exitCode: null, signal: 'SIGTERM', ts: 2 }),
      ],
      null,
    );
    expect(model.terminals.t1?.exit).toEqual({ exitCode: null, signal: 'SIGTERM' });
  });
});

describe('token usage', () => {
  test('folds a spec usage_update (top-level used/size)', () => {
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'session_update',
          ts: 1,
          update: { sessionUpdate: 'usage_update', used: 12_345, size: 200_000 } as never,
        }),
      ],
      null,
    );
    expect(model.tokenUsage).toEqual({ used: 12_345, size: 200_000 });
  });

  test('still accepts the nested `usage` key shape from pre-spec adapters', () => {
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'session_update',
          ts: 1,
          update: { sessionUpdate: 'something_else', usage: { used: 7, size: 100 } } as never,
        }),
      ],
      null,
    );
    expect(model.tokenUsage).toEqual({ used: 7, size: 100 });
  });

  test('latest usage wins', () => {
    const usage = (used: number, ts: number): ThreadEvent =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'usage_update', used, size: 200_000 } as never,
      });
    const model = buildThreadRenderModel([usage(10, 1), usage(50, 2)], null);
    expect(model.tokenUsage?.used).toBe(50);
  });
});

describe('resolvePermissionOutcome', () => {
  const permission = (
    resolved: { optionId: string | null; auto: boolean } | null,
  ): Extract<RenderedItem, { kind: 'permission' }> => ({
    kind: 'permission',
    requestId: 'r1',
    title: 'Run npm test?',
    command: null,
    toolCallId: null,
    mergedIntoToolCall: false,
    seq: 1,
    toolKind: 'execute',
    options: [
      { optionId: 'yes', name: 'Yes, run it', kind: 'allow_once' },
      { optionId: 'no', name: 'No, reject', kind: 'reject_once' },
    ],
    resolved,
  });

  test('pending request has no outcome yet', () => {
    expect(resolvePermissionOutcome(permission(null))).toBeNull();
  });

  test('an option whose kind is neither allow nor reject is dismissed, not approved', () => {
    const item = permission({ optionId: 'escalate', auto: false });
    item.options = [{ optionId: 'escalate', name: 'Escalate', kind: 'escalate_once' as never }];
    expect(resolvePermissionOutcome(item)).toEqual({ kind: 'dismissed' });
  });

  test('an allow option approves (auto and manual)', () => {
    expect(resolvePermissionOutcome(permission({ optionId: 'yes', auto: false }))).toEqual({
      kind: 'approved',
      auto: false,
      optionName: 'Yes, run it',
    });
    expect(resolvePermissionOutcome(permission({ optionId: 'yes', auto: true }))).toMatchObject({
      kind: 'approved',
      auto: true,
    });
  });

  test("choosing the agent's own reject option is a denial, not an approval", () => {
    expect(resolvePermissionOutcome(permission({ optionId: 'no', auto: false }))).toEqual({
      kind: 'denied',
      auto: false,
      optionName: 'No, reject',
    });
  });

  test('an explicit user deny (no optionId, not auto) is a denial', () => {
    expect(resolvePermissionOutcome(permission({ optionId: null, auto: false }))).toEqual({
      kind: 'denied',
      auto: false,
      optionName: null,
    });
  });

  test('an automatic no-answer resolution (timeout, turn cancel) is dismissed', () => {
    expect(resolvePermissionOutcome(permission({ optionId: null, auto: true }))).toEqual({
      kind: 'dismissed',
    });
  });

  test('an optionId matching none of the offered options is dismissed, never approved', () => {
    expect(resolvePermissionOutcome(permission({ optionId: 'ghost', auto: false }))).toEqual({
      kind: 'dismissed',
    });
  });
});

describe('startup failures a later ready retires', () => {
  const statusEvent = (
    status: 'auth_required' | 'ready' | 'error',
    reason?: 'auth-required' | 'connect' | 'prompt',
  ) => ({
    kind: 'status' as const,
    status,
    ts: 1,
    ...(reason === undefined ? {} : { failure: { reason, agentMessage: 'x' } }),
  });

  test('a launch that eventually worked retires the failures it took to get there', () => {
    const model = buildThreadRenderModel(
      [
        statusEvent('auth_required', 'auth-required'),
        statusEvent('auth_required', 'auth-required'),
        statusEvent('ready'),
      ],
      null,
    );

    expect(model.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(0);
    expect(model.items).toHaveLength(1);
    const notice = model.items[0];
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.attempts).toBe(2);
    expect(notice.superseded).toBe(true);
  });

  test('a prompt failure survives a later ready', () => {
    const model = buildThreadRenderModel(
      [statusEvent('error', 'prompt'), statusEvent('ready')],
      null,
    );

    expect(model.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(1);
  });

  test('failures stand while the thread has not started', () => {
    const model = buildThreadRenderModel([statusEvent('auth_required', 'auth-required')], null);

    expect(model.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(1);
  });
});

describe('tool calls a turn leaves unfinished', () => {
  const toolCall = (toolCallId: string, status: string, ts: number): ThreadEvent =>
    ev({
      kind: 'session_update',
      ts,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: toolCallId,
        kind: 'execute',
        status,
      } as never,
    });
  const statuses = (items: readonly RenderedItem[]) =>
    items.flatMap((item) => (item.kind === 'tool_call' ? [[item.toolCallId, item.status]] : []));

  const waiting: ThreadEvent[] = [
    { kind: 'turn_started', ts: 1 },
    toolCall('copy', 'in_progress', 2),
    {
      kind: 'permission_request',
      requestId: 'ask',
      toolCall: { toolCallId: 'copy' },
      options: [{ optionId: 'no', name: 'Cancel', kind: 'reject_once' }],
      ts: 3,
    },
  ];

  test('a prompt failure cannot leave the stopped call waiting for permission', () => {
    const builder = new ThreadRenderModelBuilder(null);
    expect(statuses(builder.sync(waiting).items)).toEqual([['copy', 'pending']]);
    const ended = [...waiting, ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 4 })];
    expect(statuses(builder.sync(ended).items)).toEqual([['copy', 'stopped']]);
    expect(
      statuses(
        builder.sync([
          ...ended,
          ev({
            kind: 'status',
            status: 'error',
            failure: { reason: 'prompt', agentMessage: 'Disconnected' },
            ts: 5,
          }),
        ]).items,
      ),
    ).toEqual([['copy', 'stopped']]);
  });

  test.for(['waiting', 'refused', 'expired'])(
    'a %s call keeps its identity as the reply streams',
    (state) => {
      const builder = new ThreadRenderModelBuilder(null);
      const events = [...waiting];
      if (state !== 'waiting')
        events.push({
          kind: 'permission_resolved',
          requestId: 'ask',
          optionId: state === 'refused' ? 'no' : null,
          auto: state === 'expired',
          ts: 4,
        });
      const before = builder.sync(events);
      expect(statuses(before.items)).toEqual([
        ['copy', state === 'waiting' ? 'pending' : 'stopped'],
      ]);
      const after = builder.sync([
        ...events,
        {
          kind: 'session_update',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Next' } },
          ts: 5,
        },
      ]);
      expect(after.items[0]).toBe(before.items[0]);
    },
  );

  test('stay running until their turn ends, then read as stopped', () => {
    const builder = new ThreadRenderModelBuilder(null);
    const events: ThreadEvent[] = [
      ev({ kind: 'turn_started', ts: 1 }),
      toolCall('done', 'completed', 2),
      toolCall('broke', 'failed', 3),
      toolCall('running', 'in_progress', 4),
      toolCall('queued', 'pending', 5),
    ];

    expect(statuses(builder.sync(events).items)).toEqual([
      ['done', 'completed'],
      ['broke', 'failed'],
      ['running', 'in_progress'],
      ['queued', 'pending'],
    ]);
    expect(
      statuses(
        builder.sync([...events, ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 6 })]).items,
      ),
    ).toEqual([
      ['done', 'completed'],
      ['broke', 'failed'],
      ['running', 'stopped'],
      ['queued', 'stopped'],
    ]);
  });

  test('read as stopped when a turn ends normally without finishing them', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 1 }),
        toolCall('unreported', 'pending', 2),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 3 }),
      ],
      null,
    );

    expect(statuses(model.items)).toEqual([['unreported', 'stopped']]);
  });

  test('read as stopped when the agent exits mid-turn', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 1 }),
        toolCall('running', 'in_progress', 2),
        ev({ kind: 'status', status: 'exited', ts: 3 }),
      ],
      null,
    );

    expect(statuses(model.items)).toEqual([['running', 'stopped']]);
  });

  test('take the status the agent reports after the turn ended', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 1 }),
        toolCall('late', 'in_progress', 2),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 3 }),
        ev({
          kind: 'session_update',
          ts: 4,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'late',
            status: 'completed',
          } as never,
        }),
      ],
      null,
    );

    expect(statuses(model.items)).toEqual([['late', 'completed']]);
  });

  test('a call logged after its turn ended reads as stopped once the next turn starts', () => {
    const builder = new ThreadRenderModelBuilder(null);
    const events: ThreadEvent[] = [
      ev({ kind: 'turn_started', ts: 1 }),
      ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 2 }),
      toolCall('late', 'in_progress', 3),
      ev({ kind: 'turn_started', ts: 4 }),
    ];

    expect(statuses(builder.sync(events).items)).toEqual([['late', 'stopped']]);
    expect(statuses(builder.sync([...events, toolCall('next', 'in_progress', 5)]).items)).toEqual([
      ['late', 'stopped'],
      ['next', 'in_progress'],
    ]);
    expect(
      statuses(
        builder.sync([
          ...events,
          toolCall('next', 'in_progress', 5),
          ev({
            kind: 'session_update',
            ts: 6,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'late',
              status: 'completed',
            } as never,
          }),
        ]).items,
      ),
    ).toEqual([
      ['late', 'completed'],
      ['next', 'in_progress'],
    ]);
  });
});

describe('sent-message timestamps', () => {
  test('a user turn keeps the instant its event was logged', () => {
    const model = buildThreadRenderModel(
      [ev({ kind: 'user_message', content: 'hi', ts: 1_700_000_000_000 })],
      null,
    );

    const message = model.items[0];
    if (message?.kind !== 'message') throw new Error('unreachable');
    expect(message.sentAt).toBe(1_700_000_000_000);
  });

  const chunk = (
    sessionUpdate: 'agent_message_chunk' | 'user_message_chunk',
    messageId: string,
    text: string,
    ts: number,
  ) =>
    ev({
      kind: 'session_update',
      ts,
      update: { sessionUpdate, messageId, content: { type: 'text', text } } as never,
    });

  test('an agent reply keeps the instant its last chunk was logged', () => {
    const model = buildThreadRenderModel(
      [
        chunk('agent_message_chunk', 'm1', 'Hel', 10),
        chunk('agent_message_chunk', 'm1', 'lo', 20),
        chunk('agent_message_chunk', 'm1', '!', 30),
      ],
      null,
    );

    expect(model.items).toEqual([expect.objectContaining({ text: 'Hello!', sentAt: 30 })]);
  });

  test('each agent reply in a turn keeps its own instant', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'hi', ts: 1 }),
        ev({ kind: 'turn_started', ts: 2 }),
        chunk('agent_message_chunk', 'm1', 'First', 10),
        chunk('agent_message_chunk', 'm2', 'Second', 40),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 50 }),
      ],
      null,
    );

    expect(model.items.slice(1)).toEqual([
      expect.objectContaining({ text: 'First', sentAt: 10 }),
      expect.objectContaining({ text: 'Second', sentAt: 40 }),
    ]);
  });

  test('a user message replayed as chunks still carries no instant', () => {
    const model = buildThreadRenderModel(
      [chunk('user_message_chunk', 'u1', 'hi', 5), chunk('agent_message_chunk', 'm1', 'Hello', 6)],
      null,
    );

    expect(model.items).toEqual([
      expect.objectContaining({ role: 'user', text: 'hi' }),
      expect.objectContaining({ role: 'agent', sentAt: 6 }),
    ]);
    const userMessage = model.items[0];
    if (userMessage?.kind !== 'message') throw new Error('unreachable');
    expect(userMessage.sentAt).toBeUndefined();
  });
});

describe('threadHasUserMessage', () => {
  test('is true only once a user message is in the transcript', () => {
    expect(threadHasUserMessage({ items: [] })).toBe(false);
    expect(
      threadHasUserMessage({
        items: [
          { kind: 'message', role: 'agent', text: 'hello', messageId: 'a1', turn: 1, sentAt: 2 },
        ],
      }),
    ).toBe(false);
    expect(
      threadHasUserMessage({
        items: [
          { kind: 'message', role: 'agent', text: 'hello', messageId: 'a1', turn: 1, sentAt: 2 },
          { kind: 'message', role: 'user', text: 'hi', messageId: 'u1' },
        ],
      }),
    ).toBe(true);
  });
});

describe('a first message the host shows before ready', () => {
  const shownBeforeReady = ev({
    kind: 'user_message',
    content: 'Summarize the notes',
    beforeReady: true,
    ts: 1,
  });
  const signInNeeded = ev({
    kind: 'status',
    status: 'auth_required',
    failure: { reason: 'auth-required', agentMessage: 'Authentication required', authMethods: [] },
    ts: 2,
  });
  const userItems = (events: readonly ThreadEvent[]) =>
    buildThreadRenderModel(events, null).items.filter(
      (item) => item.kind === 'message' && item.role === 'user',
    );
  const signInNotice = (events: readonly ThreadEvent[]) =>
    buildThreadRenderModel(events, null).items.find((item) => item.kind === 'notice');

  test('shows as a user message while the start runs', () => {
    const model = buildThreadRenderModel([shownBeforeReady], null);
    expect(userItems([shownBeforeReady])).toEqual([
      expect.objectContaining({ text: 'Summarize the notes' }),
    ]);
    expect(userItems([shownBeforeReady])[0]).not.toHaveProperty('unsent');
    expect(threadHasUserMessage(model)).toBe(true);
  });

  test('is unsent, counts as no message and is no sign-in resend when the start stops first', () => {
    const events = [shownBeforeReady, signInNeeded];
    expect(userItems(events)).toEqual([expect.objectContaining({ unsent: true })]);
    expect(threadHasUserMessage(buildThreadRenderModel(events, null))).toBe(false);
    expect(signInNotice(events)).not.toHaveProperty('shownUserMessageSeq');
  });

  test('is a sent message once its turn started', () => {
    const events = [shownBeforeReady, ev({ kind: 'turn_started', ts: 2 }), signInNeeded];
    expect(userItems(events)[0]).not.toHaveProperty('unsent');
    expect(threadHasUserMessage(buildThreadRenderModel(events, null))).toBe(true);
    expect(signInNotice(events)).toMatchObject({ shownUserMessageSeq: 0 });
  });

  test('shows once as sent when its held copy is delivered after the start stopped', () => {
    const events = [
      shownBeforeReady,
      ev({ kind: 'status', status: 'exited', ts: 2 }),
      ev({ kind: 'user_message', content: 'Summarize the notes', resendOfSeq: 0, ts: 3 }),
    ];
    expect(userItems(events)).toEqual([expect.objectContaining({ text: 'Summarize the notes' })]);
    expect(userItems(events)[0]).not.toHaveProperty('unsent');
    expect(threadHasUserMessage(buildThreadRenderModel(events, null))).toBe(true);
  });
});

describe('a message sent again after sign-in', () => {
  const signInNeeded = ev({
    kind: 'status',
    status: 'auth_required',
    failure: { reason: 'auth-required', agentMessage: 'Authentication required', authMethods: [] },
    ts: 2,
  });

  test.each([
    [
      'the transcript holds the first copy',
      ev({ kind: 'user_message', content: 'Help me migrate.', ts: 1 }),
      0,
    ],
    [
      'the transcript lost the first copy',
      ev({ kind: 'agent_stderr', line: '[missing log entry]', ts: 0 }),
      2,
    ],
  ])(
    'shows once after two sign-in retries each send it again, when %s',
    (_case, first, shownAt) => {
      const model = buildThreadRenderModel(
        [
          first,
          signInNeeded,
          ev({ kind: 'user_message', content: 'Help me migrate.', resendOfSeq: 0, ts: 3 }),
          { ...signInNeeded, ts: 4 },
          ev({ kind: 'user_message', content: 'Help me migrate.', resendOfSeq: shownAt, ts: 5 }),
        ],
        null,
      );

      const userMessages = model.items.filter(
        (item) => item.kind === 'message' && item.role === 'user',
      );
      expect(userMessages).toMatchObject([{ text: 'Help me migrate.' }]);
    },
  );
});

describe('continued_after_update', () => {
  const cutOffLog: ThreadEvent[] = [
    ev({ kind: 'user_message', content: 'refactor it', ts: 1 }),
    ev({ kind: 'turn_started', ts: 2 }),
    ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 3 }),
  ];
  const afterLog: ThreadEvent[] = [
    ev({ kind: 'turn_started', ts: 5 }),
    ev({
      kind: 'session_update',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resuming' } },
      ts: 6,
    }),
    ev({
      kind: 'status',
      status: 'error',
      detail: 'boom',
      failure: { reason: 'prompt', agentMessage: 'boom' },
      ts: 7,
    }),
  ];

  test('renders a divider between the cut-off turn and the continued output', () => {
    const model = buildThreadRenderModel(
      [...cutOffLog, ev({ kind: 'continued_after_update', ts: 4 }), ...afterLog],
      null,
    );
    expect(model.items.map((item) => item.kind)).toEqual([
      'message',
      'divider',
      'message',
      'notice',
    ]);
    expect(model.items[1]).toEqual({ kind: 'divider', label: 'continued-after-update' });
    expect(model.items[2]).toMatchObject({ kind: 'message', role: 'agent', text: 'Resuming' });
    expect(
      model.items.filter((item) => item.kind === 'message' && item.role === 'user'),
    ).toHaveLength(1);
  });

  test('leaves the rest of the transcript as without the event', () => {
    const without = buildThreadRenderModel([...cutOffLog, ...afterLog], null);
    const withEvent = buildThreadRenderModel(
      [...cutOffLog, ev({ kind: 'continued_after_update', ts: 4 }), ...afterLog],
      null,
    );
    const nonNotice = (items: readonly RenderedItem[]) =>
      items.filter((item) => item.kind !== 'divider' && item.kind !== 'notice');
    expect(nonNotice(withEvent.items)).toEqual(nonNotice(without.items));
    expect(withEvent.turnActive).toBe(without.turnActive);
  });

  test('does not tie a sign-in request from the continued turn to the cut-off user message', () => {
    const signInNeeded = ev({
      kind: 'status',
      status: 'auth_required',
      failure: {
        reason: 'auth-required',
        agentMessage: 'Authentication required',
        authMethods: [],
      },
      ts: 6,
    });
    const without = buildThreadRenderModel([...cutOffLog, signInNeeded], null);
    expect(without.items.find((item) => item.kind === 'notice')).toMatchObject({
      shownUserMessageSeq: 0,
    });

    const withEvent = buildThreadRenderModel(
      [
        ...cutOffLog,
        ev({ kind: 'continued_after_update', ts: 4 }),
        ev({ kind: 'turn_started', ts: 5 }),
        signInNeeded,
      ],
      null,
    );
    const notice = withEvent.items.find((item) => item.kind === 'notice');
    expect(notice).toMatchObject({ kind: 'notice', text: '' });
    expect(notice).not.toHaveProperty('shownUserMessageSeq');
  });
});

describe('agent_started_over', () => {
  const said = (text: string, ts: number): ThreadEvent =>
    ev({
      kind: 'session_update',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      ts,
    });
  const signInEnds = (ts: number): ThreadEvent[] => [
    ev({ kind: 'user_message', content: 'now the second', ts }),
    ev({ kind: 'turn_started', ts }),
    ev({ kind: 'turn_ended', stopReason: 'cancelled', ts }),
    ev({
      kind: 'status',
      status: 'auth_required',
      failure: { reason: 'auth-required', agentMessage: 'Sign in' },
      ts,
    }),
    ev({ kind: 'agent_started_over', ts }),
    ev({ kind: 'status', status: 'ready', ts }),
  ];
  const lines = (events: ThreadEvent[]) =>
    buildThreadRenderModel(events, null).items.filter((item) => item.kind === 'divider');

  const updated = (update: Record<string, unknown>): ThreadEvent =>
    ev({ kind: 'session_update', update, ts: 2 } as ThreadEvent);

  test.for([
    ['answered', said('Done', 2)],
    [
      'only thought',
      updated({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Start with the title' },
      }),
    ],
    [
      'only used a tool',
      updated({
        sessionUpdate: 'tool_call',
        toolCallId: 'read-1',
        title: 'Read chapter-1.md',
        kind: 'read',
        status: 'completed',
      }),
    ],
    [
      'only asked a question',
      ev({
        kind: 'elicitation_request',
        requestId: 'question-1',
        message: 'Which language?',
        fields: [],
        ts: 2,
      }),
    ],
  ] as const)('says so in a chat the agent has %s in', ([, work]) => {
    expect(
      lines([
        ev({ kind: 'user_message', content: 'the first chapter', ts: 1 }),
        work,
        ...signInEnds(3),
      ]),
    ).toEqual([{ kind: 'divider', label: 'agent-started-over' }]);
  });

  test('adds no line where the agent had done nothing yet', () => {
    expect(lines(signInEnds(1))).toEqual([]);
  });
});

describe('turn timing', () => {
  const ask = (content: string, ts: number): ThreadEvent =>
    ev({ kind: 'user_message', content, ts });
  const reply = (text: string, ts: number): ThreadEvent =>
    ev({
      kind: 'session_update',
      ts,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      } as never,
    });

  test('a turn the agent finishes records its start, its end and that it completed', () => {
    const model = buildThreadRenderModel(
      [
        ask('Run the grid', 500),
        ev({ kind: 'turn_started', ts: 1000 }),
        reply('Done.', 2000),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 193_000 }),
        ev({ kind: 'status', status: 'ready', ts: 193_001 }),
      ],
      null,
    );

    expect(model.turns).toEqual([
      { startedAt: 1000, endedAt: 193_000, outcome: 'completed', itemsBefore: 2 },
    ]);
  });

  test.each(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'] as const)(
    'a turn the agent ends with %s reads as completed',
    (stopReason) => {
      const model = buildThreadRenderModel(
        [
          ev({ kind: 'turn_started', ts: 10 }),
          ev({ kind: 'turn_ended', stopReason, ts: 40 }),
          ev({ kind: 'status', status: 'ready', ts: 41 }),
        ],
        null,
      );

      expect(model.turns).toEqual([
        { startedAt: 10, endedAt: 40, outcome: 'completed', itemsBefore: 0 },
      ]);
    },
  );

  test('a running turn has a start and nothing else', () => {
    const model = buildThreadRenderModel(
      [ask('Run the grid', 500), ev({ kind: 'turn_started', ts: 1000 }), reply('Working', 1200)],
      null,
    );

    expect(model.turns).toEqual([{ startedAt: 1000 }]);
    expect(model.turnActive).toBe(true);
  });

  test('a turn the person stops reads as stopped', () => {
    const model = buildThreadRenderModel(
      [
        ask('Run the grid', 500),
        ev({ kind: 'turn_started', ts: 1000 }),
        reply('Starting', 1100),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 9000 }),
        ev({ kind: 'status', status: 'ready', ts: 9001 }),
      ],
      null,
    );

    expect(model.turns).toEqual([
      { startedAt: 1000, endedAt: 9000, outcome: 'stopped', itemsBefore: 2 },
    ]);
  });

  test('a steered turn reads as stopped and ends before the next message', () => {
    const model = buildThreadRenderModel(
      [
        ask('Run the grid', 500),
        ev({ kind: 'turn_started', ts: 1000 }),
        reply('Starting', 1100),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 5000 }),
        ask('Only the first row', 5001),
        ev({ kind: 'turn_started', ts: 5002 }),
        ev({ kind: 'status', status: 'running', ts: 5003 }),
      ],
      null,
    );

    expect(model.items.map((item) => item.kind)).toEqual(['message', 'message', 'message']);
    expect(model.turns).toEqual([
      { startedAt: 1000, endedAt: 5000, outcome: 'stopped', itemsBefore: 2 },
      { startedAt: 5002 },
    ]);
  });

  test('a turn the next turn starts right after reads as stopped', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 100 }),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 200 }),
        ev({ kind: 'turn_started', ts: 300 }),
      ],
      null,
    );

    expect(model.turns).toEqual([
      { startedAt: 100, endedAt: 200, outcome: 'stopped', itemsBefore: 0 },
      { startedAt: 300 },
    ]);
  });

  const agentExited = (ts: number): ThreadEvent =>
    ev({ kind: 'status', status: 'exited', detail: 'agent exited (1)', ts });
  const promptFailed = (ts: number): ThreadEvent =>
    ev({
      kind: 'status',
      status: 'error',
      detail: 'prompt failed: overloaded',
      failure: { reason: 'prompt', agentMessage: 'overloaded' },
      ts,
    });

  test('a turn the agent exits during reads as failed, and a late end changes nothing', () => {
    const running = [
      ask('Run the grid', 500),
      ev({ kind: 'turn_started', ts: 1000 }),
      reply('Starting', 1100),
    ];
    const exited = buildThreadRenderModel([...running, agentExited(7000)], null);

    expect(exited.items.map((item) => item.kind)).toEqual(['message', 'message']);
    expect(exited.turns).toEqual([
      { startedAt: 1000, endedAt: 7000, outcome: 'failed', itemsBefore: 2 },
    ]);

    const lateEnd = buildThreadRenderModel(
      [
        ...running,
        agentExited(7000),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 60_000 }),
        promptFailed(60_001),
      ],
      null,
    );

    expect(lateEnd.items.map((item) => item.kind)).toEqual(['message', 'message', 'notice']);
    expect(lateEnd.turns).toEqual([
      { startedAt: 1000, endedAt: 7000, outcome: 'failed', itemsBefore: 3, noticeIndex: 2 },
    ]);
  });

  test.each([
    ['a prompt failure', [promptFailed(4100)]],
    [
      'a sign-in demand',
      [
        ev({
          kind: 'status',
          status: 'auth_required',
          detail: 'sign in required',
          failure: { reason: 'auth-required', agentMessage: 'Authentication required' },
          ts: 4100,
        }),
      ],
    ],
    [
      'the agent crashing, reported as its exit then its failed prompt',
      [agentExited(4050), promptFailed(4100)],
    ],
  ])(
    'a cancelled turn followed by %s reads as failed, its notice above its end',
    (_case, following) => {
      const model = buildThreadRenderModel(
        [
          ask('Run the grid', 500),
          ev({ kind: 'turn_started', ts: 1000 }),
          reply('Starting', 1100),
          ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 4000 }),
          ...following,
        ],
        null,
      );

      expect(model.items.map((item) => item.kind)).toEqual(['message', 'message', 'notice']);
      expect(model.turns).toEqual([
        { startedAt: 1000, endedAt: 4000, outcome: 'failed', itemsBefore: 3, noticeIndex: 2 },
      ]);
    },
  );

  test('a chat closed mid-turn reads as stopped, and later failures leave it stopped', () => {
    const closed = [
      ask('Run the grid', 500),
      ev({ kind: 'turn_started', ts: 1000 }),
      reply('Starting', 1100),
      ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 3000 }),
      ev({ kind: 'status', status: 'exited', detail: 'thread closed', ts: 3001 }),
    ];
    const stopped = { startedAt: 1000, endedAt: 3000, outcome: 'stopped', itemsBefore: 2 };

    expect(buildThreadRenderModel(closed, null).turns).toEqual([stopped]);

    const model = buildThreadRenderModel(
      [
        ...closed,
        ev({ kind: 'status', status: 'spawning', ts: 80_000 }),
        ev({
          kind: 'status',
          status: 'error',
          detail: 'could not start',
          failure: { reason: 'connect' },
          ts: 80_100,
        }),
      ],
      null,
    );

    expect(model.items.map((item) => item.kind)).toEqual(['message', 'message', 'notice']);
    expect(model.turns).toEqual([stopped]);
  });

  test('a turn the agent dies during reads as stopped until its prompt failure arrives, then failed below the notice', () => {
    const builder = new ThreadRenderModelBuilder(null);
    const untilExit: ThreadEvent[] = [
      ask('Run the grid', 500),
      ev({ kind: 'turn_started', ts: 1000 }),
      reply('Starting', 1100),
      ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 4000 }),
      ev({ kind: 'status', status: 'exited', detail: 'agent connection closed', ts: 4001 }),
    ];

    expect(builder.sync(untilExit).turns).toEqual([
      { startedAt: 1000, endedAt: 4000, outcome: 'stopped', itemsBefore: 2 },
    ]);

    const model = builder.sync([
      ...untilExit,
      ev({
        kind: 'status',
        status: 'error',
        detail: 'prompt failed: ACP connection closed',
        failure: { reason: 'prompt', agentMessage: 'ACP connection closed' },
        ts: 4002,
      }),
    ]);

    expect(model.items.map((item) => item.kind)).toEqual(['message', 'message', 'notice']);
    expect(model.turns).toEqual([
      { startedAt: 1000, endedAt: 4000, outcome: 'failed', itemsBefore: 3, noticeIndex: 2 },
    ]);
  });

  test('a turn the agent exits before its end reads as failed below the notice that follows', () => {
    const model = buildThreadRenderModel(
      [
        ask('Run the grid', 500),
        ev({ kind: 'turn_started', ts: 1000 }),
        reply('Starting', 1100),
        ev({ kind: 'status', status: 'exited', detail: 'agent exited (3)', ts: 4000 }),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 4001 }),
        ev({
          kind: 'status',
          status: 'error',
          detail: 'prompt failed: ACP connection closed',
          failure: { reason: 'prompt', agentMessage: 'ACP connection closed' },
          ts: 4002,
        }),
      ],
      null,
    );

    expect(model.items.map((item) => item.kind)).toEqual(['message', 'message', 'notice']);
    expect(model.turns).toEqual([
      { startedAt: 1000, endedAt: 4000, outcome: 'failed', itemsBefore: 3, noticeIndex: 2 },
    ]);
  });

  test.each([
    ['fails', [promptFailed(4002)], { kind: 'notice', failure: { reason: 'prompt' } }],
    [
      'exits',
      [
        ev({ kind: 'status', status: 'exited', detail: 'agent connection closed', ts: 4002 }),
        ev({
          kind: 'status',
          status: 'error',
          detail: 'prompt failed: ACP connection closed',
          failure: { reason: 'prompt', agentMessage: 'ACP connection closed' },
          ts: 4003,
        }),
      ],
      { kind: 'notice', failure: { reason: 'prompt' }, agentExited: true },
    ],
  ])(
    'a steer the agent handed back before its prompt %s leaves that turn failed, ending above the steer',
    (_how, following, notice) => {
      const model = buildThreadRenderModel(
        [
          ask('Run the grid', 500),
          ev({ kind: 'turn_started', ts: 1000 }),
          reply('Starting', 1100),
          ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 4000 }),
          ask('LATE addition', 4001),
          ...following,
        ],
        null,
      );

      expect(model.items.map((item) => (item.kind === 'message' ? item.text : item.kind))).toEqual([
        'Run the grid',
        'Starting',
        'LATE addition',
        'notice',
      ]);
      expect(model.turns).toEqual([
        { startedAt: 1000, endedAt: 4000, outcome: 'failed', itemsBefore: 2, noticeIndex: 3 },
      ]);
      expect(model.items[3]).toMatchObject(notice);
    },
  );

  test('a reply after a failed turn that handed back a steer leaves that turn ending above the steer', () => {
    const model = buildThreadRenderModel(
      [
        ask('Run the grid', 500),
        ev({ kind: 'turn_started', ts: 1000 }),
        reply('Starting', 1100),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 4000 }),
        ask('LATE addition', 4001),
        promptFailed(4002),
        reply('Still here', 4003),
      ],
      null,
    );

    expect(model.items.map((item) => (item.kind === 'message' ? item.text : item.kind))).toEqual([
      'Run the grid',
      'Starting',
      'LATE addition',
      'notice',
      'Still here',
    ]);
    expect(model.turns).toEqual([
      { startedAt: 1000, endedAt: 4000, outcome: 'failed', itemsBefore: 2, noticeIndex: 3 },
    ]);
  });

  test('a cancelled turn has no outcome until the status after it, and ends after anything the agent still sends', () => {
    const builder = new ThreadRenderModelBuilder(null);
    const events: ThreadEvent[] = [
      ask('Run the grid', 500),
      ev({ kind: 'turn_started', ts: 1000 }),
      reply('Starting', 1100),
      ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 4000 }),
    ];

    const cancelled = builder.sync(events);
    expect(cancelled.turns).toEqual([]);
    expect(cancelled.turnActive).toBe(false);

    const withLateReply = [...events, reply('late words', 4001)];
    expect(builder.sync(withLateReply).turns).toEqual([]);

    expect(builder.sync([...withLateReply, promptFailed(4100)]).turns).toEqual([
      { startedAt: 1000, endedAt: 4000, outcome: 'failed', itemsBefore: 4, noticeIndex: 3 },
    ]);
  });

  test('a prompt resent after a sign-in replaces the turn the sign-in interrupted, and only that one', () => {
    const builder = new ThreadRenderModelBuilder(null);
    const interrupted: ThreadEvent[] = [
      ask('Hello', 100),
      ev({ kind: 'turn_started', ts: 200 }),
      reply('Hi', 300),
      ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 400 }),
      ev({ kind: 'status', status: 'ready', ts: 401 }),
      ask('Run the grid', 500),
      ev({ kind: 'turn_started', ts: 1000 }),
      ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 1000 }),
      ev({
        kind: 'status',
        status: 'auth_required',
        failure: { reason: 'auth-required', authMethods: [{ id: 'device', name: 'Device code' }] },
        ts: 1000,
      }),
    ];

    expect(builder.sync(interrupted).turns).toEqual([
      { startedAt: 200, endedAt: 400, outcome: 'completed', itemsBefore: 2 },
      { startedAt: 1000, endedAt: 1000, outcome: 'failed', itemsBefore: 4, noticeIndex: 3 },
    ]);

    expect(
      builder.sync([
        ...interrupted,
        ev({ kind: 'status', status: 'ready', ts: 5000 }),
        ev({ kind: 'user_message', content: 'Run the grid', resendOfSeq: 5, ts: 6000 }),
        ev({ kind: 'turn_started', ts: 7000 }),
        reply('Done.', 8000),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 19_000 }),
        ev({ kind: 'status', status: 'ready', ts: 19_001 }),
      ]).turns,
    ).toEqual([
      { startedAt: 200, endedAt: 400, outcome: 'completed', itemsBefore: 2 },
      { startedAt: 7000, endedAt: 19_000, outcome: 'completed', itemsBefore: 5 },
    ]);
  });

  test("a chat's first message, resent after the sign-in that interrupted it, leaves only the turn that ran", () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'Run the grid', beforeReady: true, ts: 100 }),
        ev({ kind: 'status', status: 'ready', ts: 900 }),
        ev({ kind: 'turn_started', ts: 1000 }),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 1000 }),
        ev({
          kind: 'status',
          status: 'auth_required',
          failure: {
            reason: 'auth-required',
            authMethods: [{ id: 'device', name: 'Device code' }],
          },
          ts: 1000,
        }),
        ev({ kind: 'status', status: 'ready', ts: 5000 }),
        ev({ kind: 'user_message', content: 'Run the grid', resendOfSeq: 0, ts: 6000 }),
        ev({ kind: 'turn_started', ts: 7000 }),
        reply('Done.', 8000),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 19_000 }),
        ev({ kind: 'status', status: 'ready', ts: 19_001 }),
      ],
      null,
    );

    expect(model.turns).toEqual([
      { startedAt: 7000, endedAt: 19_000, outcome: 'completed', itemsBefore: 3 },
    ]);
  });

  describe("a chat stored with a turn's last updates after its end", () => {
    const started = (ts: number): ThreadEvent => ev({ kind: 'turn_started', ts });
    const running = (ts: number): ThreadEvent => ev({ kind: 'status', status: 'running', ts });
    const ended = (ts: number): ThreadEvent =>
      ev({ kind: 'turn_ended', stopReason: 'end_turn', ts });
    const ready = (ts: number): ThreadEvent => ev({ kind: 'status', status: 'ready', ts });
    const startTool = (toolCallId: string, ts: number): ThreadEvent =>
      ev({
        kind: 'session_update',
        ts,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: toolCallId,
          kind: 'execute',
          status: 'in_progress',
        } as never,
      });
    const finishTool = (toolCallId: string, ts: number): ThreadEvent =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } as never,
      });
    const label = (item: RenderedItem | undefined): string | undefined => {
      if (item?.kind === 'message') return item.text;
      if (item?.kind === 'tool_call') return item.title;
      return item?.kind;
    };

    test('each turn still ends below its last update and above the next message', () => {
      const model = buildThreadRenderModel(
        [
          ask('Reply only', 4000),
          started(5000),
          running(6000),
          ended(7000),
          ready(8000),
          reply('Reply only answered.', 9000),
          ask('Tool then reply', 10_000),
          started(11_000),
          running(12_000),
          startTool('quick', 13_000),
          ended(14_000),
          ready(15_000),
          finishTool('quick', 16_000),
          reply('Tool then reply answered.', 17_000),
          ask('Reply then tool', 18_000),
          started(19_000),
          running(20_000),
          reply('Reply then tool started.', 21_000),
          ended(22_000),
          ready(23_000),
          startTool('after', 24_000),
          finishTool('after', 25_000),
          ask('Two tools then reply', 26_000),
          started(27_000),
          running(28_000),
          startTool('first', 29_000),
          ended(30_000),
          ready(31_000),
          finishTool('first', 32_000),
          startTool('second', 33_000),
          finishTool('second', 34_000),
          reply('Two tools then reply answered.', 35_000),
          ask('Reply only again', 36_000),
          started(37_000),
          running(38_000),
          reply('Reply only again answered.', 39_000),
          ended(40_000),
          ready(41_000),
        ],
        null,
      );

      expect(
        model.turns.map((turn) => [
          label(model.items[(turn.itemsBefore ?? 0) - 1]),
          label(model.items[turn.itemsBefore ?? 0]),
        ]),
      ).toEqual([
        ['Reply only answered.', 'Tool then reply'],
        ['Tool then reply answered.', 'Reply then tool'],
        ['after', 'Two tools then reply'],
        ['Two tools then reply answered.', 'Reply only again'],
        ['Reply only again answered.', undefined],
      ]);
    });

    test.each<[string, ThreadEvent[]]>([
      ['the next message', [ask('Again', 500), reply('Working on it', 550), started(600)]],
      ['the next turn', [started(600), reply('Working on it', 700)]],
    ])('an update after %s stays out of the turn before it', (_opener, after) => {
      const model = buildThreadRenderModel(
        [
          ask('Run the grid', 100),
          started(200),
          reply('Done.', 300),
          ended(400),
          ready(401),
          ...after,
        ],
        null,
      );

      expect(model.turns).toEqual([
        { startedAt: 200, endedAt: 400, outcome: 'completed', itemsBefore: 2 },
        { startedAt: 600 },
      ]);
    });
  });
});

describe('how long thinking and tool calls took', () => {
  const update = (ts: number, body: Record<string, unknown>): ThreadEvent =>
    ev({ kind: 'session_update', ts, update: body as never });
  const thought = (ts: number, text: string): ThreadEvent =>
    update(ts, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } });
  const reply = (ts: number, text: string): ThreadEvent =>
    update(ts, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  const toolCall = (ts: number, status: string): ThreadEvent =>
    update(ts, {
      sessionUpdate: 'tool_call',
      toolCallId: 'grid',
      title: 'bash',
      kind: 'execute',
      status,
    });
  const toolUpdate = (ts: number, status: string): ThreadEvent =>
    update(ts, { sessionUpdate: 'tool_call_update', toolCallId: 'grid', status });
  const thoughtIndex = (model: ReturnType<typeof buildThreadRenderModel>): number =>
    model.items.findIndex((item) => item.kind === 'message' && item.role === 'thought');

  test('thinking lasts from its first chunk until the agent shows something else', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 900 }),
        thought(1000, 'Looking at '),
        thought(2500, 'the grid script.'),
        reply(7000, 'Running it now.'),
      ],
      null,
    );

    expect(model.thoughtSpans[thoughtIndex(model)]).toEqual({ startedAt: 1000, endedAt: 7000 });
  });

  test('thinking still streaming has no end, and the turn ending closes it', () => {
    const events = [ev({ kind: 'turn_started', ts: 900 }), thought(1000, 'Looking')];
    const streaming = buildThreadRenderModel(events, null);
    expect(streaming.thoughtSpans[thoughtIndex(streaming)]).toEqual({
      startedAt: 1000,
      endedAt: null,
    });

    const ended = buildThreadRenderModel(
      [...events, ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 4000 })],
      null,
    );
    expect(ended.thoughtSpans[thoughtIndex(ended)]).toEqual({ startedAt: 1000, endedAt: 4000 });
  });

  test.for([
    ['a token usage report', { sessionUpdate: 'usage_update', used: 10, size: 100 }],
    ['a plan update', { sessionUpdate: 'plan', entries: [{ content: 'Run the grid' }] }],
    [
      'an earlier tool call finishing',
      { sessionUpdate: 'tool_call_update', toolCallId: 'grid', status: 'completed' },
    ],
  ] as const)('%s while the agent thinks does not end the thinking', ([, body]) => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 900 }),
        toolCall(950, 'in_progress'),
        thought(1000, 'Looking'),
        update(1500, body),
        thought(3000, ' more'),
        reply(7000, 'Running it now.'),
      ],
      null,
    );

    expect(model.thoughtSpans[thoughtIndex(model)]).toEqual({ startedAt: 1000, endedAt: 7000 });
  });

  test('a tool call lasts from when it was reported until it finished', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 900 }),
        toolCall(1000, 'pending'),
        toolUpdate(1200, 'in_progress'),
        toolUpdate(4500, 'completed'),
      ],
      null,
    );

    expect(model.toolCallSpans.grid).toEqual({ startedAt: 1000, endedAt: 4500 });
  });

  test('a running tool call has no end until it fails, and a turn that stops it gives it none', () => {
    const running = [ev({ kind: 'turn_started', ts: 900 }), toolCall(1000, 'in_progress')];
    expect(buildThreadRenderModel(running, null).toolCallSpans.grid).toEqual({
      startedAt: 1000,
      endedAt: null,
    });
    expect(
      buildThreadRenderModel([...running, toolUpdate(2000, 'failed')], null).toolCallSpans.grid,
    ).toEqual({ startedAt: 1000, endedAt: 2000 });
    expect(
      buildThreadRenderModel(
        [...running, ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 3000 })],
        null,
      ).toolCallSpans.grid,
    ).toEqual({ startedAt: 1000, endedAt: null });
  });

  test('a tool call that asks for approval counts from the answer, not from its request', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 900 }),
        toolCall(1000, 'pending'),
        ev({
          kind: 'permission_request',
          requestId: 'approve-grid',
          toolCall: { toolCallId: 'grid' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          ts: 1100,
        }),
        ev({
          kind: 'permission_resolved',
          requestId: 'approve-grid',
          optionId: 'allow',
          auto: false,
          ts: 91_000,
        }),
        toolUpdate(91_000, 'in_progress'),
        toolUpdate(92_000, 'completed'),
      ],
      null,
    );

    expect(model.toolCallSpans.grid).toEqual({ startedAt: 91_000, endedAt: 92_000 });
  });

  test('a tool call first reported already finished has no duration to show', () => {
    const model = buildThreadRenderModel(
      [ev({ kind: 'turn_started', ts: 900 }), toolCall(1000, 'completed')],
      null,
    );

    expect(model.toolCallSpans.grid).toBeUndefined();
  });

  test('a tool call the agent reports running again has no end until it finishes again', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 900 }),
        toolCall(1000, 'in_progress'),
        toolUpdate(2000, 'completed'),
        toolUpdate(5000, 'in_progress'),
      ],
      null,
    );

    expect(model.toolCallSpans.grid).toEqual({ startedAt: 1000, endedAt: null });
  });
});

describe('agent form questions the server may still hold', () => {
  const asked = (requestId: string, ts: number): ThreadEvent => ({
    kind: 'elicitation_request',
    requestId,
    message: 'Pick one',
    fields: [
      {
        key: 'pick',
        label: 'Pick',
        required: true,
        kind: 'choice',
        options: [{ value: 'a', label: 'A' }],
      },
    ],
    ts,
  });
  const resolvedOf = (events: ThreadEvent[]) =>
    buildThreadRenderModel(events, null)
      .items.filter((item) => item.kind === 'elicitation')
      .map((item) => [item.requestId, item.resolved]);

  test('a question stays answerable when its turn ends', () => {
    expect(
      resolvedOf([
        ev({ kind: 'turn_started', ts: 1 }),
        asked('in-turn', 2),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 3 }),
      ]),
    ).toEqual([['in-turn', null]]);
  });

  test('a question from an earlier agent process closes when a new one starts', () => {
    expect(
      resolvedOf([
        asked('between-turns', 1),
        ev({ kind: 'turn_started', ts: 2 }),
        asked('in-turn', 3),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 4 }),
        ev({ kind: 'status', status: 'spawning', ts: 5 }),
      ]),
    ).toEqual([
      ['between-turns', { action: 'cancel', content: null, auto: true }],
      ['in-turn', { action: 'cancel', content: null, auto: true }],
    ]);
  });
});
