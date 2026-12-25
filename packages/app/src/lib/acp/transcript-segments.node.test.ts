import { describe, expect, test } from 'vitest';
import type {
  RenderedItem,
  RenderedPermission,
  RenderedToolCall,
  RenderedTurn,
  TurnOutcome,
} from './thread-event-model';
import { type SegmentRow, type TurnSegment, transcriptSegments } from './transcript-segments';

function toolCall(
  toolCallId: string,
  toolKind: string,
  status: RenderedToolCall['status'] = 'completed',
): RenderedToolCall {
  return {
    kind: 'tool_call',
    toolCallId,
    title: `${toolKind} ${toolCallId}`,
    toolKind,
    status,
    diffs: [],
    terminalIds: [],
    content: [],
    locations: [],
    rawInput: null,
    identity: null,
  };
}

function thought(messageId: string): RenderedItem {
  return {
    kind: 'message',
    role: 'thought',
    text: 'Weighing it up',
    messageId,
    turn: 1,
    sentAt: 2,
  };
}

function agentMessage(messageId: string): RenderedItem {
  return {
    kind: 'message',
    role: 'agent',
    text: 'Here is what I found',
    messageId,
    turn: 1,
    sentAt: 2,
  };
}

function userMessage(messageId: string, sentAt?: number): RenderedItem {
  return sentAt === undefined
    ? { kind: 'message', role: 'user', text: 'Please look', messageId }
    : { kind: 'message', role: 'user', text: 'Please look', messageId, sentAt };
}

function permission(
  requestId: string,
  resolved: RenderedPermission['resolved'] = null,
  toolCallId: string | null = null,
): RenderedPermission {
  return {
    kind: 'permission',
    requestId,
    title: 'Run the tests',
    toolKind: 'execute',
    command: 'pnpm test',
    options: [],
    resolved,
    toolCallId,
    mergedIntoToolCall: toolCallId !== null,
    seq: 1,
  };
}

function errorNotice(): Extract<RenderedItem, { kind: 'notice' }> {
  return { kind: 'notice', text: 'The agent stopped', tone: 'error', failure: null, attempts: 1 };
}

function agentNotice(): RenderedItem {
  return {
    kind: 'agent_notice',
    source: 'codex_legacy',
    severity: 'warning',
    text: 'Update Codex',
    seq: 1,
  };
}

function binaryConsent(requestId: string): RenderedItem {
  return {
    kind: 'binary_consent',
    requestId,
    agentName: 'Codex',
    version: '1.0.0',
    archive: 'codex.tar.gz',
    resolved: null,
  };
}

function endedTurn(
  itemsBefore: number,
  outcome: TurnOutcome = 'completed',
  noticeIndex?: number,
): RenderedTurn {
  return noticeIndex === undefined
    ? { startedAt: 1_000, endedAt: 2_000, outcome, itemsBefore }
    : { startedAt: 1_000, endedAt: 2_000, outcome, itemsBefore, noticeIndex };
}

const runningTurn: RenderedTurn = { startedAt: 3_000 };

function allVisible(items: readonly RenderedItem[]) {
  return items.map((item, modelIndex) => ({ item, modelIndex }));
}

const byToolKind = (call: RenderedToolCall) => ({ kind: call.toolKind, targets: [] });

function label(item: RenderedItem): string {
  switch (item.kind) {
    case 'tool_call':
      return `tool:${item.toolCallId}`;
    case 'message':
      return `${item.role}:${item.messageId}`;
    case 'permission':
      return `permission:${item.requestId}`;
    case 'notice':
      return `notice:${item.superseded === true ? 'superseded' : item.tone}`;
    default:
      return item.kind;
  }
}

function rowsOf(segment: TurnSegment<string>) {
  return segment.end === null
    ? [...segment.lead, ...segment.rest]
    : [
        ...segment.lead,
        ...segment.work,
        ...segment.steers.flatMap(({ steer, work }) => [steer, ...work]),
        ...segment.waiting,
        ...segment.reply,
      ];
}

function labels(rows: readonly SegmentRow<string>[]) {
  return rows.map((row) =>
    row.kind === 'entry' ? label(row.entry.item) : row.run.steps.map((step) => label(step.item)),
  );
}

function outline(segments: readonly TurnSegment<string>[]) {
  return segments.map((segment) =>
    segment.end === null
      ? { end: null, lead: labels(segment.lead), rest: labels(segment.rest) }
      : {
          end: segment.end.turnIndex,
          lead: labels(segment.lead),
          work: labels(segment.work),
          steers:
            segment.steers.length === 0
              ? undefined
              : segment.steers.map(({ steer, work }) => ({
                  steer: labels([steer])[0],
                  work: labels(work),
                })),
          waiting: labels(segment.waiting),
          reply: labels(segment.reply),
        },
  );
}

function flattened(segments: readonly TurnSegment<string>[]) {
  return segments.flatMap((segment) =>
    rowsOf(segment).flatMap((row) => (row.kind === 'entry' ? [row.entry] : row.run.steps)),
  );
}

describe('transcriptSegments', () => {
  test('a run of mixed tools in the running turn is one step run in one open segment', () => {
    const items = [
      userMessage('u1'),
      toolCall('a', 'execute'),
      toolCall('b', 'edit'),
      toolCall('c', 'read'),
    ];

    const segments = transcriptSegments(allVisible(items), [runningTurn], new Set(), byToolKind);

    expect(outline(segments)).toEqual([
      { end: null, lead: ['user:u1'], rest: [['tool:a', 'tool:b', 'tool:c']] },
    ]);
  });

  test('flattening the segments gives back every visible entry once, in order, with both indices', () => {
    const items = [
      userMessage('u1'),
      toolCall('a', 'read'),
      thought('t1'),
      errorNotice(),
      agentMessage('m1'),
      userMessage('u2'),
      toolCall('b', 'execute'),
      permission('p1'),
      toolCall('c', 'edit'),
    ];
    const entries = allVisible(items).filter(({ modelIndex }) => modelIndex !== 3);

    const segments = transcriptSegments(
      entries,
      [endedTurn(5), runningTurn],
      new Set(),
      byToolKind,
    );

    expect(flattened(segments)).toEqual(entries.map((entry, index) => ({ ...entry, index })));
    expect(flattened(segments).map((entry) => entry.item)).toEqual(
      entries.map((entry) => entry.item),
    );
  });

  test('an ended turn closes its segment before the first visible entry at or past where it ended', () => {
    const items = [
      userMessage('u1'),
      toolCall('a', 'read'),
      agentMessage('m1'),
      errorNotice(),
      userMessage('u2'),
      toolCall('b', 'execute'),
    ];
    const hiddenNotice = 3;
    const entries = allVisible(items).filter(({ modelIndex }) => modelIndex !== hiddenNotice);

    const segments = transcriptSegments(
      entries,
      [endedTurn(3), runningTurn],
      new Set(),
      byToolKind,
    );

    expect(outline(segments)).toEqual([
      { end: 0, lead: ['user:u1'], work: [['tool:a']], waiting: [], reply: ['agent:m1'] },
      { end: null, lead: ['user:u2'], rest: [['tool:b']] },
    ]);
    expect(segments[0]?.end?.turn).toEqual(endedTurn(3));
  });

  test('completed, interrupted and failed turns each close their own segment', () => {
    const items = [
      userMessage('u1'),
      toolCall('a', 'read'),
      userMessage('u2'),
      toolCall('b', 'execute'),
      userMessage('u3'),
      toolCall('c', 'edit'),
    ];

    const segments = transcriptSegments(
      allVisible(items),
      [endedTurn(2, 'completed'), endedTurn(4, 'stopped'), endedTurn(6, 'failed')],
      new Set(),
      byToolKind,
    );

    expect(outline(segments)).toEqual([
      { end: 0, lead: ['user:u1'], work: [['tool:a']], waiting: [], reply: [] },
      { end: 1, lead: ['user:u2'], work: [['tool:b']], waiting: [], reply: [] },
      { end: 2, lead: ['user:u3'], work: [['tool:c']], waiting: [], reply: [] },
    ]);
    expect(segments.map((segment) => segment.end?.turn.outcome)).toEqual([
      'completed',
      'stopped',
      'failed',
    ]);
  });

  test('a turn whose failure notice was reverted gets no end marker and its neighbours share a segment', () => {
    const items = [userMessage('u1'), errorNotice(), userMessage('u2'), toolCall('a', 'read')];
    const reverted = new Set([0, 1]);
    const entries = allVisible(items).filter(({ modelIndex }) => !reverted.has(modelIndex));

    const segments = transcriptSegments(
      entries,
      [endedTurn(1, 'failed', 1), runningTurn],
      reverted,
      byToolKind,
    );

    expect(outline(segments)).toEqual([{ end: null, lead: ['user:u2'], rest: [['tool:a']] }]);
  });

  test('a transcript with no turns at all is one open segment', () => {
    const items = [agentMessage('m1'), toolCall('a', 'read'), thought('t1')];

    expect(outline(transcriptSegments(allVisible(items), [], new Set(), byToolKind))).toEqual([
      { end: null, lead: [], rest: ['agent:m1', ['tool:a', 'thought:t1']] },
    ]);
    expect(transcriptSegments([], [], new Set(), byToolKind)).toEqual([]);
  });

  test('an ended turn with no steps folds nothing and ended turns past the last entry still close', () => {
    const items = [userMessage('u1'), agentMessage('m1')];

    const segments = transcriptSegments(
      allVisible(items),
      [endedTurn(2), endedTurn(2, 'stopped')],
      new Set(),
      byToolKind,
    );

    expect(outline(segments)).toEqual([
      { end: 0, lead: ['user:u1'], work: [], waiting: [], reply: ['agent:m1'] },
      { end: 1, lead: [], work: [], waiting: [], reply: [] },
    ]);
  });

  test('only tool calls and thoughts are steps; every other row stands alone and ends the run before it, and a user message sent before the running turn started after output starts a segment', () => {
    const items = [
      toolCall('a', 'read'),
      thought('t1'),
      userMessage('u1', 2_000),
      toolCall('b', 'read'),
      agentMessage('m1'),
      toolCall('c', 'read'),
      permission('p1', { optionId: 'allow', auto: false }),
      toolCall('d', 'read'),
      errorNotice(),
      toolCall('e', 'read'),
      agentNotice(),
      toolCall('f', 'read'),
      binaryConsent('consent-1'),
      toolCall('g', 'read'),
    ];

    expect(
      outline(transcriptSegments(allVisible(items), [runningTurn], new Set(), byToolKind)),
    ).toEqual([
      { end: null, lead: [], rest: [['tool:a', 'thought:t1']] },
      {
        end: null,
        lead: ['user:u1'],
        rest: [
          ['tool:b'],
          'agent:m1',
          ['tool:c'],
          'permission:p1',
          ['tool:d'],
          'notice:error',
          ['tool:e'],
          'agent_notice',
          ['tool:f'],
          'binary_consent',
          ['tool:g'],
        ],
      },
    ]);
  });

  test('an unanswered permission between tool calls stays its own row, splits the calls around it, and waits outside the fold', () => {
    const items = [
      toolCall('a', 'execute'),
      toolCall('b', 'execute', 'pending'),
      permission('p1'),
      toolCall('c', 'execute'),
    ];

    const segments = transcriptSegments(allVisible(items), [endedTurn(4)], new Set(), byToolKind);

    expect(outline(segments)).toEqual([
      {
        end: 0,
        lead: [],
        work: [['tool:a', 'tool:b'], ['tool:c']],
        waiting: ['permission:p1'],
        reply: [],
      },
    ]);
  });

  test('in an ended turn a call waiting on an unanswered permission waits outside the fold with its prompt', () => {
    const items = [
      userMessage('u1'),
      toolCall('a', 'execute'),
      toolCall('b', 'execute', 'pending'),
      permission('p1', null, 'b'),
      toolCall('c', 'read'),
    ];

    expect(
      outline(transcriptSegments(allVisible(items), [endedTurn(5)], new Set(), byToolKind)),
    ).toEqual([
      {
        end: 0,
        lead: ['user:u1'],
        work: [['tool:a'], ['tool:c']],
        waiting: ['tool:b', 'permission:p1'],
        reply: [],
      },
    ]);
  });

  test('a call waiting on an unanswered permission stands alone beside its prompt, and rejoins the calls before it once answered', () => {
    const items = (resolved: RenderedPermission['resolved']) => [
      toolCall('a', 'execute'),
      toolCall('b', 'read'),
      toolCall('c', 'edit', 'pending'),
      permission('p1', resolved, 'c'),
    ];
    const rowsOf = (resolved: RenderedPermission['resolved']) =>
      outline(
        transcriptSegments(allVisible(items(resolved)), [runningTurn], new Set(), byToolKind),
      );

    expect(rowsOf(null)).toEqual([
      { end: null, lead: [], rest: [['tool:a', 'tool:b'], 'tool:c', 'permission:p1'] },
    ]);
    expect(rowsOf({ optionId: 'allow', auto: false })).toEqual([
      { end: null, lead: [], rest: [['tool:a', 'tool:b', 'tool:c'], 'permission:p1'] },
    ]);
  });

  test('an agent message between calls splits them into two runs', () => {
    const items = [
      toolCall('a', 'read'),
      toolCall('b', 'search'),
      agentMessage('m1'),
      toolCall('c', 'edit'),
      toolCall('d', 'execute'),
    ];

    expect(
      outline(transcriptSegments(allVisible(items), [runningTurn], new Set(), byToolKind)),
    ).toEqual([
      { end: null, lead: [], rest: [['tool:a', 'tool:b'], 'agent:m1', ['tool:c', 'tool:d']] },
    ]);
  });

  test('a turn end between calls splits them into two runs in two segments', () => {
    const items = [
      toolCall('a', 'read'),
      toolCall('b', 'read'),
      toolCall('c', 'read'),
      toolCall('d', 'read'),
    ];

    expect(
      outline(
        transcriptSegments(allVisible(items), [endedTurn(2), runningTurn], new Set(), byToolKind),
      ),
    ).toEqual([
      { end: 0, lead: [], work: [['tool:a', 'tool:b']], waiting: [], reply: [] },
      { end: null, lead: [], rest: [['tool:c', 'tool:d']] },
    ]);
  });

  test('an ended turn counts the failed calls across every run in it', () => {
    const items = [
      userMessage('u1'),
      toolCall('a', 'execute', 'failed'),
      agentMessage('m1'),
      toolCall('b', 'read'),
      toolCall('c', 'edit', 'failed'),
      agentMessage('m2'),
    ];

    const [ended] = transcriptSegments(allVisible(items), [endedTurn(6)], new Set(), byToolKind);

    expect(ended?.end === null ? null : ended?.failed).toBe(2);
  });

  test('an ended turn folds everything from the agent first output through its last step and keeps the reply after it', () => {
    const items = [
      userMessage('u1'),
      thought('t1'),
      toolCall('a', 'read'),
      agentMessage('m1'),
      toolCall('b', 'edit'),
      toolCall('c', 'execute'),
      agentMessage('m2'),
    ];

    expect(
      outline(transcriptSegments(allVisible(items), [endedTurn(7)], new Set(), byToolKind)),
    ).toEqual([
      {
        end: 0,
        lead: ['user:u1'],
        work: [['thought:t1', 'tool:a'], 'agent:m1', ['tool:b', 'tool:c']],
        waiting: [],
        reply: ['agent:m2'],
      },
    ]);
  });

  test('a message sent into a running turn stays in that turn as a boundary outside the fold, with the work on each side folded, while one sent before a turn starts its own segment', () => {
    const sentAt = (item: RenderedItem, at: number): RenderedItem =>
      item.kind === 'message' && item.role === 'user' ? { ...item, sentAt: at } : item;
    const items = [
      sentAt(userMessage('prompt'), 900),
      toolCall('a', 'read'),
      sentAt(userMessage('steer'), 1_500),
      toolCall('b', 'edit'),
      agentMessage('m1'),
      agentMessage('late'),
      sentAt(userMessage('next'), 2_900),
      toolCall('c', 'read'),
    ];

    expect(
      outline(
        transcriptSegments(
          allVisible(items),
          [endedTurn(5), { startedAt: 3_000 }],
          new Set(),
          byToolKind,
        ),
      ),
    ).toEqual([
      {
        end: 0,
        lead: ['user:prompt'],
        work: [['tool:a']],
        steers: [{ steer: 'user:steer', work: [['tool:b']] }],
        waiting: [],
        reply: ['agent:m1'],
      },
      { end: null, lead: [], rest: ['agent:late'] },
      { end: null, lead: ['user:next'], rest: [['tool:c']] },
    ]);
  });

  test('a message sent into the running turn between its calls keeps one open segment for that turn', () => {
    const items = [
      userMessage('prompt', 2_900),
      toolCall('a', 'read'),
      userMessage('steer', 3_500),
      toolCall('b', 'edit'),
    ];

    expect(
      outline(transcriptSegments(allVisible(items), [runningTurn], new Set(), byToolKind)),
    ).toEqual([{ end: null, lead: ['user:prompt'], rest: [['tool:a'], 'user:steer', ['tool:b']] }]);
  });

  test('a user message with no sent time between the steps of a turn stays in that turn as a boundary, and the failures on each side count toward its end', () => {
    const items = [
      userMessage('prompt'),
      toolCall('a', 'read', 'failed'),
      userMessage('relayed'),
      toolCall('b', 'edit', 'failed'),
      agentMessage('m1'),
    ];

    const segments = transcriptSegments(allVisible(items), [endedTurn(5)], new Set(), byToolKind);

    expect(outline(segments)).toEqual([
      {
        end: 0,
        lead: ['user:prompt'],
        work: [['tool:a']],
        steers: [{ steer: 'user:relayed', work: [['tool:b']] }],
        waiting: [],
        reply: ['agent:m1'],
      },
    ]);
    expect(segments[0]?.end === null ? null : segments[0]?.failed).toBe(2);
  });

  test('an ended turn whose last step came after its reply keeps the whole reply in view, with the late step below it', () => {
    const items = [
      userMessage('u1'),
      agentMessage('m1'),
      toolCall('after', 'read'),
      userMessage('u2'),
      toolCall('a', 'read'),
      agentMessage('m2'),
      toolCall('late', 'read'),
    ];

    expect(
      outline(
        transcriptSegments(allVisible(items), [endedTurn(3), endedTurn(7)], new Set(), byToolKind),
      ),
    ).toEqual([
      { end: 0, lead: ['user:u1'], work: [], waiting: [], reply: ['agent:m1', ['tool:after']] },
      {
        end: 1,
        lead: ['user:u2'],
        work: [['tool:a']],
        waiting: [],
        reply: ['agent:m2', ['tool:late']],
      },
    ]);
  });

  test('a failure notice between the steps of an ended turn stays in view outside the fold, while an informational or superseded one folds', () => {
    const items = [
      userMessage('u1'),
      toolCall('a', 'read'),
      errorNotice(),
      toolCall('b', 'read'),
      { ...errorNotice(), tone: 'info' as const },
      toolCall('c', 'read'),
      { ...errorNotice(), superseded: true },
      toolCall('d', 'read'),
      agentMessage('m1'),
    ];

    expect(
      outline(transcriptSegments(allVisible(items), [endedTurn(9)], new Set(), byToolKind)),
    ).toEqual([
      {
        end: 0,
        lead: ['user:u1'],
        work: [['tool:a'], ['tool:b'], 'notice:info', ['tool:c'], 'notice:superseded', ['tool:d']],
        waiting: ['notice:error'],
        reply: ['agent:m1'],
      },
    ]);
  });

  test('rows before the agent first output lead the segment and stay out of the fold', () => {
    const items = [
      binaryConsent('consent-1'),
      userMessage('u1'),
      toolCall('a', 'read'),
      agentMessage('m1'),
    ];

    expect(
      outline(transcriptSegments(allVisible(items), [endedTurn(4)], new Set(), byToolKind)),
    ).toEqual([
      {
        end: 0,
        lead: ['binary_consent', 'user:u1'],
        work: [['tool:a']],
        waiting: [],
        reply: ['agent:m1'],
      },
    ]);
  });

  describe('step run summary', () => {
    function onlyRun(items: readonly RenderedItem[]) {
      const [segment] = transcriptSegments(allVisible(items), [runningTurn], new Set(), byToolKind);
      const [row] = segment === undefined ? [] : rowsOf(segment);
      if (row?.kind !== 'steps') throw new Error('expected the transcript to be one step run');
      return row.run;
    }

    test('a run of mixed tools counts its calls, completed calls and failed calls per kind in the order each kind first ran', () => {
      const run = onlyRun([
        toolCall('a', 'execute'),
        toolCall('b', 'edit', 'failed'),
        toolCall('c', 'execute', 'failed'),
        toolCall('d', 'read'),
        toolCall('e', 'execute'),
        toolCall('f', 'edit', 'stopped'),
      ]);

      expect(run.summary).toEqual({
        toolCalls: 6,
        kinds: [
          { kind: 'execute', count: 3, completed: 2, failed: 1 },
          { kind: 'edit', count: 2, completed: 0, failed: 1 },
          { kind: 'read', count: 1, completed: 1, failed: 0 },
        ],
        failed: 2,
        unfinished: 0,
      });
    });

    test('a run holding a running call reports how many calls are unfinished; stopped calls are not', () => {
      const run = onlyRun([
        toolCall('a', 'execute'),
        toolCall('b', 'execute', 'in_progress'),
        toolCall('c', 'read', 'pending'),
        toolCall('d', 'edit', 'stopped'),
      ]);

      expect(run.summary.unfinished).toBe(2);
      expect(run.summary.failed).toBe(0);
    });

    test('a thought between two tool calls joins their run without counting as a call', () => {
      const run = onlyRun([toolCall('a', 'read'), thought('t1'), toolCall('b', 'edit')]);

      expect(run.steps.map((step) => label(step.item))).toEqual(['tool:a', 'thought:t1', 'tool:b']);
      expect(run.summary).toEqual({
        toolCalls: 2,
        kinds: [
          { kind: 'read', count: 1, completed: 1, failed: 0 },
          { kind: 'edit', count: 1, completed: 1, failed: 0 },
        ],
        failed: 0,
        unfinished: 0,
      });
    });

    test('two consecutive thoughts form one run with no tool calls', () => {
      const run = onlyRun([thought('t1'), thought('t2')]);

      expect(run.steps.map((step) => label(step.item))).toEqual(['thought:t1', 'thought:t2']);
      expect(run.summary).toEqual({
        toolCalls: 0,
        kinds: [],
        failed: 0,
        unfinished: 0,
      });
    });
  });

  test('a run keeps its id as further steps join its end, and separate runs have separate ids', () => {
    const before = [userMessage('u1'), toolCall('a', 'read')];
    const after = [
      ...before,
      thought('t1'),
      toolCall('b', 'edit'),
      agentMessage('m1'),
      thought('t2'),
    ];
    const runIds = (items: readonly RenderedItem[]) =>
      transcriptSegments(allVisible(items), [runningTurn], new Set(), byToolKind).flatMap(
        (segment) => rowsOf(segment).flatMap((row) => (row.kind === 'steps' ? [row.run.id] : [])),
      );

    const [first] = runIds(before);
    const [grown, second] = runIds(after);

    expect(first).toBeDefined();
    expect(grown).toBe(first);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });
});
