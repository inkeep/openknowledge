import type {
  AvailableCommand,
  ContentBlock,
  SessionConfigOption,
  SessionUpdate,
  ToolCallContent,
  ToolCallUpdate,
  ToolKind,
} from '@agentclientprotocol/sdk';
import * as v2 from '@agentclientprotocol/sdk/experimental/v2';

export function previewSettings(
  options: readonly v2.SessionConfigOption[] = [],
): SessionConfigOption[] {
  const result: SessionConfigOption[] = [];
  for (const o of options) {
    if (v2.SessionConfigOption.isBoolean(o)) result.push({ ...o, id: o.configId });
    if (v2.SessionConfigOption.isSelect(o)) {
      const groups = o.options.filter((item) => 'groupId' in item);
      const values = o.options.filter((item) => 'value' in item);
      result.push({
        ...o,
        id: o.configId,
        options: groups.length ? groups.map((g) => ({ ...g, group: g.groupId })) : values,
      });
    }
  }
  return result;
}

export function previewCommands(commands: readonly v2.AvailableCommand[] = []): AvailableCommand[] {
  return commands
    .filter(v2.AvailableCommand.isCommand)
    .map(({ name, description, input, _meta }) => ({
      name,
      description,
      _meta,
      input: input && v2.AvailableCommandInput.isText(input) ? { hint: input.hint } : null,
    }));
}

function content(block: v2.ContentBlock): ContentBlock[] {
  if (
    v2.ContentBlock.isText(block) ||
    v2.ContentBlock.isResourceLink(block) ||
    v2.ContentBlock.isImage(block) ||
    v2.ContentBlock.isAudio(block) ||
    v2.ContentBlock.isResource(block)
  )
    return [
      {
        ...block,
        annotations: block.annotations
          ? {
              ...block.annotations,
              audience: block.annotations.audience?.filter(
                (role) => role === 'user' || role === 'assistant',
              ),
            }
          : undefined,
      },
    ];
  return [];
}

function toolContent(item: v2.ToolCallContent): ToolCallContent[] {
  if (v2.ToolCallContent.isContent(item))
    return content(item.content).map((c) => ({ type: 'content', content: c }));
  if (v2.ToolCallContent.isDiff(item) && item.patch)
    return [
      {
        type: 'content',
        content: { type: 'text', text: item.patch.text },
        _meta: { patchFormat: item.patch.format },
      },
    ];
  if (v2.ToolCallContent.isSession(item)) return [item];
  if (v2.ToolCallContent.isTerminal(item))
    return [{ ...item, terminalId: 'agent:' + item.terminalId }];
  return [];
}

function kindOf(kind: string): ToolKind {
  switch (kind) {
    case 'read':
    case 'edit':
    case 'delete':
    case 'move':
    case 'search':
    case 'execute':
    case 'think':
    case 'fetch':
    case 'switch_mode':
      return kind;
    default:
      return 'other';
  }
}

export function previewTool(call: v2.ToolCallUpdate): ToolCallUpdate {
  const { name, title, toolCallId, locations, rawInput, rawOutput, _meta, kind, status } = call;
  const changes = new Set<string>();
  for (const block of call.content ?? []) {
    if (!v2.ToolCallContent.isDiff(block)) continue;
    for (const change of block.changes) {
      if (v2.DiffChange.isMove(change)) changes.add(change.oldPath);
      if (typeof change.path === 'string') changes.add(change.path);
    }
  }
  const paths = new Set(locations?.map((location) => location.path));
  return {
    name,
    title,
    toolCallId,
    locations:
      changes.size === 0
        ? locations === null
          ? []
          : locations
        : [
            ...(locations ?? []),
            ...[...changes].filter((path) => !paths.has(path)).map((path) => ({ path })),
          ],
    rawInput,
    rawOutput,
    _meta,
    kind: kind == null ? (changes.size ? 'edit' : kind) : kindOf(kind),
    status:
      status === 'cancelled'
        ? 'failed'
        : status === 'pending' ||
            status === 'in_progress' ||
            status === 'completed' ||
            status === 'failed' ||
            status == null
          ? status
          : 'in_progress',
    content: call.content === null ? [] : call.content?.flatMap(toolContent),
  };
}

const U = v2.SessionUpdate;
export class PreviewUpdates {
  private readonly calls = new Set<string>();
  private readonly compactions = new Map<string, string>();
  private used: number | null = null;
  private size: number | null = null;

  project(u: v2.SessionUpdate): SessionUpdate[] {
    if (U.isSessionMessageChunk(u)) return content(u.content).map((c) => ({ ...u, content: c }));
    if (U.isSessionMessage(u))
      return [{ ...u, content: u.content === null ? [] : u.content?.flatMap(content) }];
    if (U.isAgentMessageChunk(u) || U.isAgentThoughtChunk(u)) {
      return content(u.content).map((c) => ({
        ...u,
        content: c,
        _meta: { ...u._meta, replaceMessage: false },
      }));
    }
    if (U.isAgentMessage(u) || U.isAgentThought(u)) {
      if (u.content === undefined) return [];
      const text = (u.content ?? [])
        .flatMap(content)
        .map((c) => (c.type === 'text' ? c.text : ''))
        .join('');
      return [
        {
          sessionUpdate: U.isAgentMessage(u) ? 'agent_message_chunk' : 'agent_thought_chunk',
          messageId: u.messageId,
          content: { type: 'text', text },
          _meta: { ...u._meta, replaceMessage: true },
        },
      ];
    }
    if (U.isAvailableCommandsUpdate(u))
      return [{ ...u, availableCommands: previewCommands(u.availableCommands) }];
    if (U.isConfigOptionUpdate(u))
      return [{ ...u, configOptions: previewSettings(u.configOptions) }];
    if (U.isSessionInfoUpdate(u) || U.isPlanRemoved(u)) return [u];
    if (U.isUsageUpdate(u)) {
      if (u.used !== undefined) this.used = u.used;
      if (u.size !== undefined) this.size = u.size;
      return this.used !== null && this.size !== null
        ? [{ ...u, used: this.used, size: this.size }]
        : [];
    }
    if (U.isToolCallUpdate(u) || U.isToolCallContentChunk(u)) {
      const seen = this.calls.has(u.toolCallId);
      const call = U.isToolCallUpdate(u)
        ? previewTool({ ...u, _meta: { ...u._meta, appendToolContent: false } })
        : previewTool({
            toolCallId: u.toolCallId,
            content: [u.content],
            _meta: { appendToolContent: true },
          });
      this.calls.add(u.toolCallId);
      if (!seen)
        return [
          {
            ...call,
            sessionUpdate: 'tool_call',
            title: call.title ?? call.name ?? '',
            status: call.status ?? undefined,
            kind: call.kind ?? undefined,
            content: call.content ?? undefined,
            locations: call.locations ?? undefined,
          },
        ];
      return [{ sessionUpdate: 'tool_call_update', ...call }];
    }
    if (U.isPlanUpdate(u)) {
      if (v2.PlanUpdateContent.isMarkdown(u.plan))
        return [{ sessionUpdate: 'plan_update', plan: u.plan }];
      if (v2.PlanUpdateContent.isItems(u.plan)) {
        const entries = u.plan.entries.map(
          ({ priority, status, content }) =>
            ({
              content,
              priority: priority === 'high' || priority === 'low' ? priority : ('medium' as const),
              status:
                status === 'completed' || status === 'in_progress' ? status : ('pending' as const),
            }) as const,
        );
        return [{ sessionUpdate: 'plan_update', plan: { ...u.plan, entries } }];
      }
    }
    if (U.isNotice(u)) return [u];
    if (U.isCompactionUpdate(u)) {
      const status =
        u.status === undefined
          ? (this.compactions.get(u.compactionId) ?? 'in_progress')
          : (u.status ?? 'in_progress');
      this.compactions.set(u.compactionId, status);
      return [
        {
          ...u,
          status,
          summary: u.summary === null ? [] : u.summary?.flatMap(content),
        },
      ];
    }
    if (U.isCompactionSummaryChunk(u)) return content(u.content).map((c) => ({ ...u, content: c }));
    if (U.isSubagentUpdate(u)) {
      return [
        {
          sessionUpdate: 'subagent_update',
          sessionId: u.sessionId,
          title: u.title,
          description: u.description,
          state: u.state,
        },
      ];
    }
    return [];
  }
}
