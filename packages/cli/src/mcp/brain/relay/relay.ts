import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { PassThrough, type Writable } from 'node:stream';
import {
  agentConnectionType,
  assessProcessIdentity,
  backgroundHostPaths,
  chatGatewayBearer,
  compareAppVersions,
  DESKTOP_PRODUCTS,
  firstPartyHeaders,
  folderHeaderValue,
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
  gatewayToolFetch,
  inspectLiveGateway,
  isHeaderRepresentable,
  normalizeAgentDisplayName,
  OK_AGENT_NAME_ENV,
  OK_CONNECTION_ID_ENV,
  readMachineId,
  readSystemProcessStart,
  resolveDesktopProductName,
  validateAgentConnectionId,
  verdictHoldsLock,
} from '@inkeep/openknowledge-core/background-host/relay-client';
import {
  AGENT_HEARTBEAT_MS,
  AGENT_HEARTBEAT_PATH,
} from '../../../background-host/status/heartbeat.ts';
import { detectedIdentity } from '../../../brain/detected-identity.ts';
import { startHostLivenessWatch } from '../../shared/host-liveness.ts';
import {
  type FullServer,
  type McpMessage,
  type MessageId,
  onLines,
  startFullServer,
} from './full-server.ts';

const GATEWAY_CHECK_MS = 1_000;
const DISCOVERY_WAIT_MS = 5_000;
const FULL_SERVER_IDLE_MS = 60_000;
const SHUTDOWN_WAIT_MS = 6_000;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MODERN_PROTOCOL = '2026-07-28';
const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
const PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_INFO_META = 'io.modelcontextprotocol/clientInfo';
const SUBSCRIPTION_ID_META = 'io.modelcontextprotocol/subscriptionId';
const TOOLS_CHANGED = 'notifications/tools/list_changed';
const DISCOVERY_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'server/discover',
  'tools/list',
]);
const NOTHING_RAN_CODES: ReadonlySet<string> = new Set(['token-invalid', 'host-ending']);

export interface RelayOptions {
  readonly version: string;
  readonly startupCwd: string;
  readonly fullServer: {
    readonly command: string;
    readonly args: (connectionId: string) => readonly string[];
  };
  readonly brain?: string;
  readonly brainId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fullServerIdleMs?: number;
}

interface Gateway {
  readonly url: string;
  readonly token: string;
  readonly version: string | undefined;
}

type Forwarded = 'answered' | 'nothing-ran';

function metaText(message: McpMessage, key: string): string | undefined {
  const value = message.params?._meta?.[key];
  return typeof value === 'string' ? value : undefined;
}

function nameOf(value: unknown): string | undefined {
  const name = (value as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' ? name : undefined;
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuseOversized(): Writable {
  const message = new PassThrough();
  void import('../../shared/stdin-message-cap.ts').then(({ createCappedStdioTransport }) =>
    createCappedStdioTransport(message, process.stdout, (line) =>
      process.stderr.write(`[openknowledge mcp] ${line}\n`),
    ),
  );
  return message;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function wasNotSent(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error && 'code' in cause && cause.code === 'ECONNREFUSED';
}

function eventData(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .filter((data) => data !== '');
}

export function runMcpRelay(options: RelayOptions): void {
  const env = options.env ?? process.env;
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS[resolveDesktopProductName(env)]);
  const detected = detectedIdentity(env);
  const connectionId =
    validateAgentConnectionId(env[OK_CONNECTION_ID_ENV] ?? detected.connectionId) ?? randomUUID();
  let agentName =
    validateAgentConnectionId(env[OK_AGENT_NAME_ENV] ?? detected.agentName) ?? undefined;
  let initialize: McpMessage | undefined;
  let protocol: string | undefined;
  let session: { readonly token: string; readonly id: string | null } | undefined;
  let announcedTo: string | undefined;
  let listedVersion: string | undefined;
  let fullServer: FullServer | undefined;
  const inFlight = new Map<MessageId, AbortController>();
  const listening = new Set<MessageId>();
  let readOnlyTools: ReadonlySet<unknown> = new Set();

  const write = (line: string) => void process.stdout.write(`${line}\n`);
  const reply = (message: object) => write(JSON.stringify({ jsonrpc: '2.0', ...message }));
  let lastNote: string | undefined;
  const note = (subject: string, error: unknown) => {
    const line = `[openknowledge mcp] ${subject}: ${reasonOf(error)}\n`;
    if (line !== lastNote) process.stderr.write(line);
    lastNote = line;
  };
  const lostAnswer = ({ id, method, params }: McpMessage, reason: string) => {
    const readOnly = readOnlyTools.has(params?.name);
    const exec = params?.name === 'exec';
    const message = readOnly
      ? `The connection to OpenKnowledge ended before the answer arrived (${reason}). Try again shortly.`
      : `The connection to OpenKnowledge ended before the answer arrived (${reason}). The tool may already have run, so ${exec ? 'if the command changes files, ' : ''}read the current state before trying again.`;
    if (method !== 'tools/call')
      return reply({ id, error: { code: -32000, message: `${reason}. Try again.` } });
    const failure = {
      error: {
        code: 'brain-unavailable',
        message,
        retryable: readOnly,
        ...(exec ? { data: { appliedNothing: false } } : {}),
      },
    };
    return reply({
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(failure) }],
        structuredContent: failure,
        isError: true,
        ...(params?._meta?.[PROTOCOL_VERSION_META] === undefined ? {} : { resultType: 'complete' }),
      },
    });
  };

  const liveGateway = async (): Promise<Gateway | undefined> => {
    const machineId = readMachineId(paths.home);
    const state = await inspectLiveGateway(paths, {
      client: 'pipe',
      version: options.version,
      timeoutMs: GATEWAY_CHECK_MS,
      lock: {
        assess: (holder, check = {}) =>
          assessProcessIdentity(
            holder,
            { ...check, readProcessStart: readSystemProcessStart },
            (lock) =>
              typeof lock.machineId === 'string' && machineId
                ? lock.machineId === machineId
                : lock.hostname === hostname(),
          ),
        holds: verdictHoldsLock,
      },
    });
    if (state.kind !== 'live') return undefined;
    const version = state.discovery.runtimeVersion;
    if (version !== undefined && (compareAppVersions(version, options.version) ?? 0) < 0)
      return undefined;
    return { url: state.discovery.url, token: state.token, version };
  };

  const sessionHeaders = (gateway: Gateway): Record<string, string> => {
    const sessionName = normalizeAgentDisplayName(agentName);
    return {
      authorization: `Bearer ${chatGatewayBearer(gateway.token, env)}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      [GATEWAY_CLIENT_CWD_HEADER]: folderHeaderValue(options.startupCwd),
      ...firstPartyHeaders({
        connectionType: agentConnectionType(env, 'mcp'),
        sessionId: connectionId,
        ...(sessionName !== null && isHeaderRepresentable(sessionName) ? { sessionName } : {}),
      }),
      ...(options.brain ? { [GATEWAY_BRAIN_HEADER]: encodeURIComponent(options.brain) } : {}),
      ...(options.brainId === undefined
        ? {}
        : { [GATEWAY_BRAIN_ID_HEADER]: encodeURIComponent(options.brainId) }),
    };
  };

  const protocolHeaders = (message: McpMessage): Record<string, string> => {
    const modern = metaText(message, PROTOCOL_VERSION_META);
    if (modern !== undefined) {
      const name = nameOf(message.params);
      return {
        'mcp-protocol-version': modern,
        'mcp-method': message.method ?? '',
        ...(name === undefined ? {} : { 'mcp-name': name }),
      };
    }
    if (message.method === 'initialize') return {};
    return {
      ...(protocol === undefined ? {} : { 'mcp-protocol-version': protocol }),
      ...(session?.id ? { 'mcp-session-id': session.id } : {}),
    };
  };

  const post = (gateway: Gateway, line: string, message: McpMessage, signal: AbortSignal) =>
    gatewayToolFetch(message.params?.name, message.params?.arguments)(
      new URL('/mcp', gateway.url),
      {
        method: 'POST',
        redirect: 'error',
        headers: { ...sessionHeaders(gateway), ...protocolHeaders(message) },
        body: line,
        signal,
      },
    );

  const announce = async (gateway: Gateway) => {
    const response = await fetch(new URL(AGENT_HEARTBEAT_PATH, gateway.url), {
      method: 'POST',
      redirect: 'error',
      headers: sessionHeaders(gateway),
      body: JSON.stringify({ pipePid: process.pid }),
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    announcedTo = gateway.token;
    lastNote = undefined;
  };

  const answered = (line: string, request: McpMessage | undefined) => {
    if (request?.method === 'tools/list') {
      const tools = (JSON.parse(line) as McpMessage).result?.tools;
      if (Array.isArray(tools))
        readOnlyTools = new Set(
          tools.filter((tool) => tool?.annotations?.readOnlyHint === true).map((tool) => tool.name),
        );
    }
    write(line);
  };

  const toolsListedBy = (version: string | undefined, listing: boolean) => {
    const changed = listedVersion !== undefined && listedVersion !== version;
    if (listing || changed) listedVersion = version;
    if (listing || !changed) return;
    if (initialize) reply({ method: TOOLS_CHANGED });
    for (const id of listening)
      reply({ method: TOOLS_CHANGED, params: { _meta: { [SUBSCRIPTION_ID_META]: id } } });
  };

  const joinSession = async (gateway: Gateway, message: McpMessage) => {
    if (!initialize || message.method === 'initialize' || session?.token === gateway.token) return;
    const response = await post(
      gateway,
      JSON.stringify(initialize),
      initialize,
      AbortSignal.timeout(5_000),
    );
    await response.text();
    session = { token: gateway.token, id: response.headers.get('mcp-session-id') };
  };

  const forward = async (
    gateway: Gateway,
    line: string,
    message: McpMessage,
    signal: AbortSignal,
  ): Promise<Forwarded> => {
    const response = await post(gateway, line, message, signal);
    const text = await response.text();
    const answers = response.headers.get('content-type')?.startsWith('text/event-stream')
      ? eventData(text)
      : [JSON.stringify(JSON.parse(text))];
    if (!response.ok) {
      const refusal = JSON.parse(answers[0] ?? '{}') as {
        error?: { data?: { code?: unknown } };
      };
      if (NOTHING_RAN_CODES.has(String(refusal.error?.data?.code))) return 'nothing-ran';
      reply({ ...refusal, id: message.id });
      return 'answered';
    }
    if (message.method === 'initialize') {
      session = { token: gateway.token, id: response.headers.get('mcp-session-id') };
      const answer = JSON.parse(answers.at(-1) ?? '{}') as McpMessage;
      if (typeof answer.result?.protocolVersion === 'string')
        protocol = answer.result.protocolVersion;
    }
    toolsListedBy(gateway.version, message.method === 'tools/list');
    for (const answer of answers) answered(answer, message);
    return 'answered';
  };

  const useFullServer = async (line: string, message: McpMessage, signal: AbortSignal) => {
    while (fullServer?.ending()) {
      const ending = fullServer;
      await ending.exited;
      if (fullServer === ending) fullServer = undefined;
    }
    if (signal.aborted) return;
    fullServer ??= startFullServer({
      command: options.fullServer.command,
      args: options.fullServer.args(connectionId),
      env,
      initialize: message.method === 'initialize' ? undefined : initialize,
      idleMs: options.fullServerIdleMs ?? FULL_SERVER_IDLE_MS,
      answered: (answer, request) => {
        if (protocol === undefined && answer.includes('"protocolVersion"')) {
          const { result } = JSON.parse(answer) as McpMessage;
          if (typeof result?.protocolVersion === 'string') protocol = result.protocolVersion;
        }
        answered(answer, request);
      },
      lost: lostAnswer,
    });
    if (message.method === 'tools/list') toolsListedBy(options.version, true);
    fullServer.send(line, message);
  };

  const route = async (line: string, message: McpMessage) => {
    const discovery = DISCOVERY_METHODS.has(message.method ?? '');
    const abort = new AbortController();
    if (message.id !== undefined) inFlight.set(message.id, abort);
    try {
      const gateway = await liveGateway().catch((error: unknown) => {
        note('could not check the background app', error);
        return undefined;
      });
      if (!gateway || fullServer?.busy()) return await useFullServer(line, message, abort.signal);
      await fullServer?.end();
      if (abort.signal.aborted) return;
      if (announcedTo !== gateway.token)
        void announce(gateway).catch((error: unknown) =>
          note('could not reach the background app', error),
        );
      const joined = await joinSession(gateway, message).then(
        () => true,
        (error: unknown) => {
          note('could not open a session', error);
          return false;
        },
      );
      if (abort.signal.aborted) return;
      if (!joined) return await useFullServer(line, message, abort.signal);
      const forwarded = await forward(
        gateway,
        line,
        message,
        discovery
          ? AbortSignal.any([abort.signal, AbortSignal.timeout(DISCOVERY_WAIT_MS)])
          : abort.signal,
      );
      if (forwarded === 'nothing-ran') await useFullServer(line, message, abort.signal);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (discovery || wasNotSent(error)) return await useFullServer(line, message, abort.signal);
      if (message.id !== undefined) lostAnswer(message, reasonOf(error));
    } finally {
      if (message.id !== undefined) inFlight.delete(message.id);
    }
  };

  const receive = async (line: string, message: McpMessage): Promise<void> => {
    agentName ??= nameOf(
      message.method === 'initialize'
        ? message.params?.clientInfo
        : message.params?._meta?.[CLIENT_INFO_META],
    );
    if (message.method === 'initialize') initialize = message;
    if (message.method === 'ping') return reply({ id: message.id, result: {} });
    if (message.method === 'notifications/cancelled') {
      const id = message.params?.requestId as MessageId;
      if (listening.delete(id)) return;
      if (fullServer?.owns(id)) return fullServer.cancel(line, id);
      return inFlight.get(id)?.abort();
    }
    if (
      message.method === 'subscriptions/listen' &&
      message.id !== undefined &&
      metaText(message, PROTOCOL_VERSION_META) === MODERN_PROTOCOL &&
      isObject(message.params?._meta?.[CLIENT_CAPABILITIES_META]) &&
      isObject(message.params?.notifications) &&
      (typeof message.id === 'string' || typeof message.id === 'number')
    ) {
      const tools = message.params.notifications.toolsListChanged === true;
      if (tools) listening.add(message.id);
      return reply({
        method: 'notifications/subscriptions/acknowledged',
        params: {
          notifications: tools ? { toolsListChanged: true } : {},
          _meta: { [SUBSCRIPTION_ID_META]: message.id },
        },
      });
    }
    if (message.method === undefined) return;
    if (message.id === undefined) {
      if (fullServer && !fullServer.ending()) fullServer.send(line, message);
      return;
    }
    return route(line, message);
  };

  const heartbeat = setInterval(() => {
    void liveGateway()
      .then(async (gateway) => {
        if (!gateway) return;
        toolsListedBy(gateway.version, false);
        await announce(gateway);
        if (!fullServer?.busy()) await fullServer?.end();
      })
      .catch((error: unknown) => note('could not reach the background app', error));
  }, AGENT_HEARTBEAT_MS);
  heartbeat.unref();

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(heartbeat);
    setTimeout(() => process.exit(0), SHUTDOWN_WAIT_MS).unref();
    void Promise.resolve(fullServer?.end()).then(() => process.exit(0));
  };
  let handshake = Promise.resolve();
  onLines(
    process.stdin,
    (line) => {
      if (!line.trim()) return;
      let message: McpMessage | null;
      try {
        message = JSON.parse(line) as McpMessage | null;
      } catch {
        return reply({ error: { code: -32700, message: 'Parse error' } });
      }
      if (!isObject(message)) return reply({ error: { code: -32600, message: 'Invalid Request' } });
      const received = message;
      const handled = handshake
        .then(() => receive(line, received))
        .catch((error: unknown) => {
          note('could not handle a message', error);
          if (received.id !== undefined) lostAnswer(received, reasonOf(error));
        });
      if (received.method === 'initialize') handshake = handled;
    },
    { bytes: MAX_MESSAGE_BYTES, oversized: refuseOversized },
  );
  process.stdin.once('end', stop);
  process.stdout.once('error', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  startHostLivenessWatch({ getPpid: () => process.ppid, onHostGone: stop });
}
