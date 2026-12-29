import type {
  ContentBlock,
  InitializeRequest,
  InitializeResponse,
  McpServer,
  PermissionOption,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import { CreateElicitationResponse } from '@agentclientprotocol/sdk';
import * as v2 from '@agentclientprotocol/sdk/experimental/v2';
import type { ThreadStopReason } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { AgentClientHandlers } from './agent-session.ts';
import { PreviewReplay } from './preview-replay.ts';
import {
  PreviewUpdates,
  previewCommands,
  previewSettings,
  previewTool,
} from './preview-updates.ts';
import { TranscriptLimit } from './terminals.ts';

export class PreviewDowngrade extends Error {}

interface Setup {
  cwd: string;
  additionalDirectories?: string[];
  mcpServers: McpServer[];
  _meta?: Record<string, unknown>;
}

function sessionCapabilities(init: v2.InitializeResponse): InitializeResponse {
  const session = init.capabilities?.session;
  if (!session) throw new Error('This ACP connection does not support sessions');
  const authMethods: NonNullable<InitializeResponse['authMethods']> = [];
  for (const method of init.authMethods ?? []) {
    if (v2.AuthMethod.isTerminal(method)) {
      authMethods.push({
        ...method,
        id: method.methodId,
        env: Object.fromEntries((method.env ?? []).map((e) => [e.name, e.value])),
      });
    } else if (v2.AuthMethod.isAgent(method)) {
      authMethods.push({ id: method.methodId, name: method.name, description: method.description });
    }
  }
  return {
    protocolVersion: 2,
    agentInfo: init.info,
    authMethods,
    agentCapabilities: {
      sessionCapabilities: {
        resume: {},
        list: {},
        close: {},
        additionalDirectories: session.additionalDirectories,
        options: session.options,
        title: session.title,
      },
      promptCapabilities: {
        image: !!session.prompt?.image,
        audio: !!session.prompt?.audio,
        embeddedContext: !!session.prompt?.embeddedContext,
      },
      mcpCapabilities: { http: !!session.mcp?.http },
    },
  };
}

function permissionOptions(options: v2.PermissionOption[]): PermissionOption[] {
  return options.flatMap<PermissionOption>((option) => {
    const kind = option.kind;
    switch (kind) {
      case 'allow_once':
      case 'allow_always':
      case 'reject_once':
      case 'reject_always':
        return [{ ...option, kind }];
      default:
        return [];
    }
  });
}

type PreviewEnd = { stopReason: ThreadStopReason };

export class PreviewTurn {
  private active = false;
  private readonly settled = Promise.withResolvers<PreviewEnd | Error>();
  readonly end = this.settled.promise;

  update(u: v2.StateUpdate) {
    if (!v2.StateUpdate.isIdle(u)) {
      this.active = true;
      return;
    }
    if (!this.active) return;
    if (v2.IdleStateUpdate.isError(u)) {
      this.settled.resolve(
        u.error
          ? new v2.RequestError(u.error.code, u.error.message, u.error.data)
          : new Error('Agent stopped with an error'),
      );
      return;
    }
    const stopReason = u.stopReason;
    switch (stopReason) {
      case 'end_turn':
      case 'max_tokens':
      case 'max_turn_requests':
      case 'refusal':
      case 'cancelled':
        this.settled.resolve({ stopReason });
        break;
      default:
        this.settled.resolve({ stopReason: 'unknown' });
    }
  }

  disconnect() {
    this.settled.resolve(new Error('Agent disconnected during a prompt'));
  }
}

export class PreviewConnection {
  private readonly conn: v2.ClientConnection;
  private readonly updates = new PreviewUpdates();
  private readonly handlers: AgentClientHandlers;
  private sessionId: string | undefined;
  private active: PreviewTurn | undefined;
  private capabilities: v2.SessionCapabilities | undefined;
  private downgraded = false;
  private readonly children = new Set<string>();
  history = new PreviewReplay();
  private readonly replayChildren = new Set<string>();
  private closing = false;
  private waiting?: ReturnType<typeof Promise.withResolvers<Error | undefined>>;
  private readonly snapshots = new Map<string, v2.SessionUpdate[]>();
  private snapshotSize = 0;
  private overflowed = false;
  private streamPrefix = '';
  get requiresAction() {
    return this.foreground?.state === 'requires_action';
  }
  decisionChanged() {
    if (!this.foreground && !this.handlers.awaitingDecision?.()) this.waiting?.resolve(undefined);
  }
  private project(u: v2.SessionUpdate) {
    const projected = this.updates.project(u);
    if (!this.streamPrefix) return projected;
    for (const update of projected) {
      if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')
        continue;
      update.toolCallId = this.streamPrefix + update.toolCallId;
      for (const block of update.content ?? [])
        if (block.type === 'terminal') block.terminalId = this.streamPrefix + block.terminalId;
    }
    return projected;
  }
  get visibilityLost() {
    return this.foreground?.state === 'unknown';
  }
  get backgroundCount() {
    return this.backgroundCountReported;
  }
  private readonly exitedTerminals = new Map<
    string,
    NonNullable<v2.TerminalUpdate['exitStatus']>
  >();
  private readonly terminals = new Map<
    string,
    { decoder: TextDecoder; limit: TranscriptLimit; command: string }
  >();
  private readonly early: Array<{ sessionId: string; update: v2.SessionUpdate }> = [];
  private foreground: v2.StateUpdate | undefined;
  private backgroundCountReported = 0;
  private replaying = false;

  constructor(stream: v2.Stream, handlers: AgentClientHandlers) {
    this.handlers = handlers;
    const readable = stream.readable.pipeThrough(
      new TransformStream({
        transform: (frame, controller) => {
          if (
            !this.capabilities &&
            'result' in frame &&
            frame.result &&
            typeof frame.result === 'object' &&
            'protocolVersion' in frame.result &&
            frame.result.protocolVersion === 1
          )
            this.downgraded = true;
          controller.enqueue(frame);
        },
      }),
    );
    this.conn = v2
      .client({ name: 'openknowledge' })
      .onRequest(v2.methods.client.elicitation.create, async ({ params, signal }) => {
        if (
          !v2.CreateElicitationRequest.isForm(params) ||
          ('sessionId' in params &&
            params.sessionId !== this.sessionId &&
            !this.children.has(params.sessionId))
        )
          return { action: 'cancel' };
        const child =
          'sessionId' in params && params.sessionId !== this.sessionId
            ? params.sessionId
            : undefined;
        const result = await handlers.createElicitation(
          child
            ? {
                ...params,
                message: child + ' — ' + params.message,
                toolCallId: crypto.randomUUID(),
              }
            : params,
          signal,
          !!child,
        );
        if (CreateElicitationResponse.isAccept(result)) return result;
        return result.action === 'decline' ? { action: 'decline' } : { action: 'cancel' };
      })
      .onRequest(v2.methods.client.session.requestPermission, async ({ params, signal }) => {
        const { subject, options, sessionId, title, description } = params;
        if (sessionId !== this.sessionId && !this.children.has(sessionId))
          return { outcome: { outcome: 'cancelled' } };
        const child = sessionId !== this.sessionId;
        const valid = permissionOptions(options);
        if (!valid.length || valid.length !== options.length)
          return { outcome: { outcome: 'cancelled' } };
        const call =
          subject && v2.RequestPermissionSubject.isToolCall(subject)
            ? previewTool(subject.toolCall)
            : subject && v2.RequestPermissionSubject.isCommand(subject)
              ? {
                  toolCallId: subject.toolCallId ?? crypto.randomUUID(),
                  kind: 'execute' as const,
                  title,
                  rawInput: { command: subject.command, cwd: subject.cwd, description },
                }
              : {
                  toolCallId: crypto.randomUUID(),
                  kind: 'other' as const,
                  title,
                };
        return handlers.requestPermission(
          {
            ...call,
            toolCallId: child ? crypto.randomUUID() : this.streamPrefix + call.toolCallId,
            title: [
              child ? sessionId : null,
              title,
              call.title !== title ? call.title : null,
              description,
            ]
              .filter(Boolean)
              .join(' — '),
          },
          valid,
          child ? undefined : params._meta,
          signal,
          child,
        );
      })
      .onNotification(v2.methods.client.session.update, ({ params }) => {
        handlers.activity();
        if (!this.sessionId) this.early.push(params);
        else this.update(params.sessionId, params.update);
      })
      .connect({ ...stream, readable });
    this.conn.signal.addEventListener(
      'abort',
      () => {
        this.active?.disconnect();
        this.waiting?.resolve(new Error('Agent disconnected before prompt admission'));
      },
      { once: true },
    );
  }
  get signal() {
    return this.conn.signal;
  }
  get selectedV1() {
    return this.downgraded;
  }
  get closed() {
    return this.conn.closed;
  }
  async closeSession() {
    this.closing = true;
    this.waiting?.resolve(undefined);
    if (!this.sessionId || this.signal.aborted) return;
    await this.conn.agent.request(
      v2.methods.agent.session.close,
      { sessionId: this.sessionId },
      { cancellationSignal: AbortSignal.timeout(1500), stopWaitingOnCancel: true },
    );
  }
  close() {
    this.conn.close();
  }

  async initialize(request: InitializeRequest): Promise<InitializeResponse> {
    try {
      const result = await this.conn.agent.request(v2.methods.agent.initialize, {
        protocolVersion: 2,
        info: request.clientInfo ?? { name: 'openknowledge', version: '1' },
        capabilities: {
          ...(request.clientCapabilities?.auth?.terminal ? { auth: { terminal: {} } } : {}),
          ...(request.clientCapabilities?.elicitation?.form ? { elicitation: { form: {} } } : {}),
        },
      });
      const init = sessionCapabilities(result);
      this.capabilities = result.capabilities?.session ?? undefined;
      return init;
    } catch (err) {
      if (this.downgraded) throw new PreviewDowngrade('Agent selected ACP v1');
      throw err;
    }
  }

  private emit(sessionId: string, update: SessionUpdate) {
    this.handlers.sessionUpdate({ sessionId, update });
  }

  private terminal(u: v2.TerminalUpdate | v2.TerminalOutputChunk) {
    const emit = this.handlers.terminalUpdate;
    if (!emit) return;
    const terminalId = this.streamPrefix + 'agent:' + u.terminalId;
    const previous = this.terminals.get(terminalId);
    const ts = Date.now();
    const snapshot = 'output' in u && u.output !== undefined;
    const wasExited = this.exitedTerminals.has(terminalId);
    if ('exitStatus' in u && u.exitStatus === null) {
      this.exitedTerminals.delete(terminalId);
      if (!snapshot) this.handlers.previewEvent?.({ kind: 'terminal_reopened', terminalId, ts });
    }
    const exited = this.exitedTerminals.get(terminalId);
    if (exited && !snapshot && !('data' in u) && !('exitStatus' in u)) return;
    const command = ('command' in u ? u.command : undefined) ?? previous?.command ?? '';
    const state =
      !previous || snapshot
        ? { decoder: new TextDecoder(), limit: new TranscriptLimit(), command }
        : previous;
    if (!previous || snapshot) {
      this.terminals.set(terminalId, state);
      if (snapshot || !wasExited)
        emit({
          kind: 'terminal_created',
          terminalId,
          command,
          args: [],
          ts,
          ...(!snapshot ? { preserveOutput: true as const } : {}),
        });
    }
    const bytes = 'data' in u ? u.data : u.output?.data;
    if (bytes) {
      const chunk = state.decoder.decode(Buffer.from(bytes, 'base64'), { stream: true });
      if (
        chunk &&
        (exited && !snapshot ? state.limit.admitsLate(chunk) : state.limit.admits(chunk))
      )
        emit({ kind: 'terminal_output', terminalId, chunk, ts });
    }
    const exit = ('exitStatus' in u ? u.exitStatus : undefined) ?? (snapshot ? exited : undefined);
    if (exit) {
      const last = state.decoder.decode();
      if (last && state.limit.admits(last))
        emit({ kind: 'terminal_output', terminalId, chunk: last, ts });
      const tail = state.limit.ending();
      if (tail) emit({ kind: 'terminal_output', terminalId, chunk: tail, ts });
      emit({
        kind: 'terminal_exit',
        terminalId,
        exitCode: exit.exitCode ?? null,
        signal: exit.signal ?? null,
        ts,
      });
      this.exitedTerminals.set(terminalId, exit);
      state.limit.releaseTail();
    }
  }
  private keepSnapshot(u: v2.SessionUpdate) {
    const key =
      v2.SessionUpdate.isToolCallUpdate(u) || v2.SessionUpdate.isToolCallContentChunk(u)
        ? 'tool:' + u.toolCallId
        : v2.SessionUpdate.isTerminalUpdate(u) || v2.SessionUpdate.isTerminalOutputChunk(u)
          ? 'terminal:' + u.terminalId
          : null;
    if (!key || this.overflowed) return;
    const size = JSON.stringify(u).length;
    if (this.snapshotSize + size > 2 * 1024 * 1024) {
      this.overflowed = true;
      this.snapshots.delete(key);
      return;
    }
    this.snapshotSize += size;
    const stored = this.snapshots.get(key) ?? [];
    stored.push(u);
    this.snapshots.set(key, stored);
  }
  private flushSnapshot(key: string) {
    const entries = this.snapshots.get(key);
    if (!entries) return;
    this.snapshots.delete(key);
    for (const snapshot of entries) {
      if (
        v2.SessionUpdate.isTerminalUpdate(snapshot) ||
        v2.SessionUpdate.isTerminalOutputChunk(snapshot)
      )
        this.terminal(snapshot);
      else
        for (const update of this.project(snapshot))
          this.handlers.previewEvent?.({
            kind: 'session_update',
            preview: true,
            update,
            ts: Date.now(),
          });
    }
  }
  private update(sessionId: string, u: v2.SessionUpdate) {
    if (sessionId !== this.sessionId) {
      if (this.replayChildren.has(sessionId)) {
        if (v2.SessionUpdate.isReplayComplete(u)) {
          this.replayChildren.delete(sessionId);
          this.children.add(sessionId);
        }
        return;
      }
      if (this.sessionId && this.children.has(sessionId) && v2.SessionUpdate.isStateUpdate(u))
        this.emit(this.sessionId, { sessionUpdate: 'subagent_update', sessionId, state: u });
      return;
    }
    if (this.replaying) {
      if (v2.SessionUpdate.isReplayComplete(u)) {
        this.replaying = false;
        for (const update of this.history.complete()) this.emit(sessionId, update);
      } else if (v2.SessionUpdate.isSubagentUpdate(u)) {
        this.replayChildren.add(u.sessionId);
      } else {
        this.history.read(u);
        this.keepSnapshot(u);
      }
      return;
    }
    if (v2.SessionUpdate.isStateUpdate(u)) {
      this.backgroundCountReported = Array.isArray(u.background) ? u.background.length : 0;
      if (Array.isArray(u.background)) {
        const ids = u.background
          .filter(v2.BackgroundWork.isToolCall)
          .map((item) => item.toolCallId);
        const terminals = u.background
          .filter(v2.BackgroundWork.isTerminal)
          .map((item) => 'agent:' + item.terminalId);
        for (const id of ids) this.flushSnapshot('tool:' + id);
        for (const id of terminals) this.flushSnapshot('terminal:' + id.slice('agent:'.length));
        this.handlers.previewEvent?.({
          kind: 'background_tools',
          ids: ids.map((id) => this.streamPrefix + id),
          terminals: terminals.map((id) => this.streamPrefix + id),
          idle: v2.StateUpdate.isIdle(u),
          ts: Date.now(),
        });
      } else
        this.handlers.previewEvent?.({
          kind: 'background_tools',
          ids: [],
          unreported: true,
          ts: Date.now(),
        });
      this.snapshots.clear();
      this.snapshotSize = 0;
      const lost = this.visibilityLost;
      this.foreground = v2.StateUpdate.isIdle(u) ? undefined : u;
      if (v2.StateUpdate.isIdle(u) && !this.active) {
        const error = v2.IdleStateUpdate.isError(u)
          ? u.error
            ? new v2.RequestError(u.error.code, u.error.message, u.error.data)
            : new Error('Agent stopped with an error')
          : undefined;
        if (this.waiting) this.waiting.resolve(error);
        else if (lost) this.handlers.visibilityRestored?.(error);
      }
      this.active?.update(u);
      if (this.foreground && !this.active && !this.visibilityLost)
        this.handlers.foregroundStarted?.();
      return;
    }
    if (v2.SessionUpdate.isTerminalUpdate(u) || v2.SessionUpdate.isTerminalOutputChunk(u)) {
      this.flushSnapshot('terminal:' + u.terminalId);
      return this.terminal(u);
    }
    if (v2.SessionUpdate.isToolCallUpdate(u) || v2.SessionUpdate.isToolCallContentChunk(u))
      this.flushSnapshot('tool:' + u.toolCallId);
    if (v2.SessionUpdate.isSubagentUpdate(u)) this.children.add(u.sessionId);
    const projected = this.project(u);
    if (
      v2.SessionUpdate.isUsageUpdate(u) &&
      !projected.length &&
      (u.used === null || u.size === null)
    )
      this.handlers.previewEvent?.({ kind: 'usage_cleared', ts: Date.now() });
    for (const update of projected) this.emit(sessionId, this.history.live(update));
  }

  async open(
    params: Setup,
    savedId?: string,
    preview?: (
      settings: ReturnType<typeof previewSettings>,
      commands: ReturnType<typeof previewCommands>,
    ) => void,
  ) {
    const mcpServers = params.mcpServers.map((server): v2.McpServer => {
      if ('type' in server) {
        if (server.type === 'http' && this.capabilities?.mcp?.http) return server;
        throw new Error('Agent does not support this MCP transport');
      }
      if (!this.capabilities?.mcp?.stdio) throw new Error('Agent does not support stdio MCP');
      return { ...server, type: 'stdio' };
    });
    const request = { ...params, mcpServers };
    if (this.capabilities?.options && savedId === undefined && preview) {
      const options = await this.conn.agent.request(v2.methods.agent.session.options, {
        cwd: params.cwd,
        additionalDirectories: params.additionalDirectories,
      });
      preview(previewSettings(options.configOptions), previewCommands(options.availableCommands));
    }
    this.sessionId = savedId;
    this.replaying = savedId !== undefined && this.history.hasAnchor;
    this.streamPrefix = this.replaying ? crypto.randomUUID() + ':' : '';
    const result =
      savedId === undefined
        ? await this.conn.agent.request(v2.methods.agent.session.new, request)
        : await this.conn.agent.request(v2.methods.agent.session.resume, {
            ...request,
            sessionId: savedId,
            ...(this.replaying ? { replayFrom: { type: 'start' as const } } : {}),
          });
    const sessionId =
      savedId ??
      ('sessionId' in result && typeof result.sessionId === 'string'
        ? result.sessionId
        : undefined);
    if (!sessionId) throw new Error('Agent did not return a session ID');
    this.sessionId = sessionId;
    this.replaying = false;
    for (const event of this.early.splice(0)) this.update(event.sessionId, event.update);
    this.emit(sessionId, {
      sessionUpdate: 'available_commands_update',
      availableCommands: previewCommands(result.availableCommands),
    });
    return { sessionId, configOptions: previewSettings(result.configOptions) };
  }

  resumeForeground(): Promise<PreviewEnd> | null {
    if (!this.foreground || this.active || this.visibilityLost) return null;
    const turn = new PreviewTurn();
    turn.update(this.foreground);
    this.active = turn;
    return this.finish(turn);
  }

  private async finish(turn: PreviewTurn): Promise<PreviewEnd> {
    try {
      const end = await turn.end;
      if (end instanceof Error) throw end;
      return end;
    } finally {
      this.active = undefined;
    }
  }

  async prompt(
    sessionId: string,
    prompt: ContentBlock[],
    cancelled: () => boolean,
    admitted?: () => void,
  ): Promise<PreviewEnd> {
    if (this.closing || cancelled()) return { stopReason: 'cancelled' };
    while ((this.foreground || this.handlers.awaitingDecision?.()) && !this.active) {
      this.signal.throwIfAborted();
      const waiting = Promise.withResolvers<Error | undefined>();
      this.waiting = waiting;
      const failure = await waiting.promise;
      this.waiting = undefined;
      if (failure) throw failure;
      if (this.closing || cancelled()) return { stopReason: 'cancelled' };
    }
    if (this.active || sessionId !== this.sessionId) throw new Error('ACP session is not idle');
    const turn = new PreviewTurn();
    this.active = turn;
    try {
      this.signal.throwIfAborted();
      admitted?.();
      await this.conn.agent.request(v2.methods.agent.session.prompt, { sessionId, prompt });
    } catch (error) {
      if (this.foreground && !this.signal.aborted) await turn.end;
      this.active = undefined;
      throw error;
    }
    return this.finish(turn);
  }

  async setConfigOption(sessionId: string, configId: string, value: string | boolean) {
    const result = await this.conn.agent.request(
      v2.methods.agent.session.setConfigOption,
      typeof value === 'boolean'
        ? { sessionId, configId, type: 'boolean', value }
        : { sessionId, configId, type: 'id', value },
    );
    return { configOptions: previewSettings(result.configOptions) };
  }
  setTitle(sessionId: string, title: string) {
    return this.conn.agent.request(v2.methods.agent.session.setTitle, { sessionId, title });
  }
  cancel(sessionId: string) {
    if (!this.foreground || this.visibilityLost) this.waiting?.resolve(undefined);
    return this.conn.agent.notify(v2.methods.agent.session.cancel, { sessionId });
  }
  authenticate(methodId: string) {
    return this.conn.agent.request(v2.methods.agent.auth.login, { methodId });
  }
}
