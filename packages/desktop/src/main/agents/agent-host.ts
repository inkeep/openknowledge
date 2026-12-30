import { createInterface } from 'node:readline';
import {
  LOGGER_OWNED_FIELDS,
  RENDERER_LOG_MAX_MESSAGE_BYTES,
  scrubSecrets,
  type TerminalCli,
  truncateLogMessage,
} from '@inkeep/openknowledge-core';
import type { OkAgentChat } from '@inkeep/openknowledge-core/desktop-bridge';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import type { AcpCatalogSuccess } from '@inkeep/openknowledge-core/schemas/api';
import type { AppChat } from '@inkeep/openknowledge-core/server';
import type {
  AgentBrain,
  AgentHostEndpoint,
  AgentHostIncoming,
  AgentHostOutgoing,
  TerminalSessionId,
  UpdateHoldReport,
} from '../../shared/agent-host.ts';
import { type SendableWebContents, sendToRenderer } from '../../shared/ipc-send.ts';
import type { DesktopLogger } from '../desktop-logger.ts';
import { createAgentHostRequests, TERMINAL_FOLDER_TIMEOUT_MS } from './agent-host-requests.ts';

type ForwardLog = Pick<DesktopLogger, 'debug' | 'info' | 'warn' | 'error'>;

function levelOf(level: unknown): keyof ForwardLog {
  if (typeof level !== 'number') return 'info';
  if (level < 30) return 'debug';
  if (level < 40) return 'info';
  if (level < 50) return 'warn';
  return 'error';
}

function parseRecord(text: string): Record<string, unknown> | null {
  if (!text.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function boundedFields(fields: Record<string, unknown>): Record<string, unknown> {
  const encoded = JSON.stringify(fields);
  return encoded.length <= RENDERER_LOG_MAX_MESSAGE_BYTES
    ? fields
    : { hostFields: truncateLogMessage(encoded) };
}

function forwardLine(line: string, stream: 'stdout' | 'stderr', log: ForwardLog): void {
  if (line === '') return;
  const scrubbed = scrubSecrets(line);
  const record = parseRecord(scrubbed);
  if (record === null || typeof record.msg !== 'string') {
    log[stream === 'stderr' ? 'warn' : 'info']({ stream }, truncateLogMessage(scrubbed));
    return;
  }
  const { level, pid, name, msg, err, error } = record;
  const fields: Record<string, unknown> = { ...record };
  for (const key of [...LOGGER_OWNED_FIELDS, 'err', 'error']) delete fields[key];
  if (err !== undefined) fields.hostErr = err;
  if (error !== undefined) fields.hostError = error;
  log[levelOf(level)](
    {
      ...boundedFields(fields),
      ...(typeof name === 'string' ? { hostLogger: name } : {}),
      hostPid: pid,
    },
    truncateLogMessage(msg),
  );
}

export function forwardAgentHostOutput(
  child: {
    readonly stdout?: NodeJS.ReadableStream | null;
    readonly stderr?: NodeJS.ReadableStream | null;
  },
  log: ForwardLog,
): Promise<void> {
  const streams = (['stdout', 'stderr'] as const).flatMap((name) => {
    const input = child[name];
    if (!input) return [];
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on('line', (line) => {
      try {
        forwardLine(line, name, log);
      } catch (err) {
        log.warn({ err, stream: name }, '[agent-host] output line could not be forwarded');
      }
    });
    return [
      new Promise<void>((resolve) => {
        lines.once('close', () => resolve());
        lines.on('error', (err) => {
          log.warn({ err, stream: name }, '[agent-host] output stream failed');
          lines.close();
          resolve();
        });
      }),
    ];
  });
  return Promise.all(streams).then(() => undefined);
}

export function broadcastAgentHostStopped(
  windows: Iterable<{ webContents: Required<SendableWebContents> }>,
): void {
  for (const { webContents } of windows)
    if (!webContents.isDestroyed()) sendToRenderer(webContents, 'ok:agents:stopped', undefined);
}

export type UpdateHoldRequest = Extract<AgentHostIncoming, { type: 'update' }>['request'];

export type UpdateHoldReply = UpdateHoldReport | { readonly kind: 'host-gone' };

export interface AgentHostChild {
  on(event: 'message', listener: (message: AgentHostOutgoing) => void): void;
  on(event: 'spawn', listener: () => void): void;
  on(event: 'exit', listener: (code: number) => void): void;
  postMessage(message: AgentHostIncoming): void;
  kill(): boolean;
}

export const AGENT_HOST_REPLY_TIMEOUT_MS = 15_000;
const SHUTDOWN_GRACE_MS = 5_000;
const RESTART_WINDOW_MS = 15_000;
const MAX_RAPID_EXITS = 3;

interface RetiringHost {
  readonly exited: PromiseWithResolvers<void>;
  readonly escalation: ReturnType<typeof setTimeout>;
  retryEndpoint: boolean;
}

export interface AgentHostDeps {
  readonly fork: () => AgentHostChild;
  readonly environmentRead?: () => Promise<void>;
  readonly onThreadStarted?: (key: string) => void;
  readonly onStopped?: () => void;
  readonly onChats?: (chats: readonly AppChat[]) => void;
  readonly onChatList?: (chats: readonly OkAgentChat[] | null) => void;
  readonly fetchFrom?: typeof fetch;
  readonly log: Pick<DesktopLogger, 'info' | 'warn'>;
}

export function createAgentHost({
  fork,
  environmentRead,
  onThreadStarted = () => {},
  onChats = () => {},
  onChatList = () => {},
  onStopped = () => {},
  fetchFrom = fetch,
  log,
}: AgentHostDeps) {
  let issuedEndpoint = false;
  let unexpectedExits: number[] = [];
  function withdraw() {
    onChats([]);
    onChatList(null);
    if (issuedEndpoint) {
      issuedEndpoint = false;
      onStopped();
    }
  }
  let retiring: RetiringHost | undefined;
  let child: AgentHostChild | undefined;
  let ready: Promise<{ url: string; token: string }> | undefined;
  const terminalFolders = createAgentHostRequests<AgentHostChild, string>(
    TERMINAL_FOLDER_TIMEOUT_MS,
    'The agent host did not prepare the terminal folder in time.',
  );
  const registrations = createAgentHostRequests<AgentHostChild, void>(
    AGENT_HOST_REPLY_TIMEOUT_MS,
    'The agent host did not register the brain in time.',
  );
  let holdEpoch = 0;
  let holdListener: { epoch: number; onReport: (reply: UpdateHoldReply) => void } | undefined;
  const hostGone = (): void => {
    const listener = holdListener;
    holdListener = undefined;
    listener?.onReport({ kind: 'host-gone' });
  };

  const waitForExit = async (closing: RetiringHost, request: 'endpoint' | 'terminal') => {
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      if (request === 'endpoint') closing.retryEndpoint = true;
      deadline.reject(new Error('The previous agent host did not exit in time.'));
    }, AGENT_HOST_REPLY_TIMEOUT_MS);
    try {
      await Promise.race([closing.exited.promise, deadline.promise]);
    } finally {
      clearTimeout(timer);
    }
  };

  const ensure = () => {
    if (retiring) throw new Error('The previous agent host is still stopping.');
    if (ready === undefined || child === undefined) {
      const forkedAt = performance.now();
      unexpectedExits = unexpectedExits.filter((exit) => forkedAt - exit < RESTART_WINDOW_MS);
      if (unexpectedExits.length >= MAX_RAPID_EXITS)
        throw new Error('The agent host exited repeatedly. Try again shortly.');
      const started = fork();
      let answered = false;
      child = started;
      ready = new Promise((resolve, reject) => {
        started.on('message', (message) => {
          if (child !== started || retiring) return;
          if (message?.type === 'ready') {
            answered = true;
            log.info(
              { event: 'agent-host.ready', elapsedMs: Math.round(performance.now() - forkedAt) },
              '[agent-host] ready',
            );
            resolve({ url: message.url, token: message.token });
          }
          if (message?.type === 'thread-started') onThreadStarted(message.key);
          if (message?.type === 'chats') onChats(message.chats);
          if (message?.type === 'chat-list') onChatList(message.chats);
          if (message?.type === 'registered') registrations.resolve(message.requestId);
          if (message?.type === 'terminal-folder')
            terminalFolders.resolve(message.requestId, message.folder);
          if (message?.type === 'terminal-folder-failed')
            terminalFolders.reject(message.requestId, new Error(message.reason));
          if (message?.type === 'update-hold' && message.epoch === holdListener?.epoch)
            holdListener.onReport(message.hold);
        });
        started.on('exit', (code) => {
          terminalFolders.hostExited(started, code);
          registrations.hostExited(started, code);
          if (child !== started) return;
          child = undefined;
          hostGone();
          if (retiring) {
            clearTimeout(retiring.escalation);
            const { retryEndpoint } = retiring;
            retiring.exited.resolve();
            retiring = undefined;
            if (retryEndpoint) onStopped();
          } else {
            ready = undefined;
            if (issuedEndpoint) unexpectedExits.push(performance.now());
            withdraw();
            if (!answered)
              log.warn(
                {
                  event: 'agent-host.exited-before-ready',
                  code,
                  elapsedMs: Math.round(performance.now() - forkedAt),
                },
                '[agent-host] exited before it was ready',
              );
          }
          reject(new Error(`The agent host exited with code ${code} before it was ready.`));
        });
      });
    }
    return { child, ready };
  };

  const register = async (
    running: AgentHostChild,
    started: Promise<unknown>,
    resolveBrain: () => AgentBrain | null,
  ) => {
    let phase = 'startup';
    try {
      await registrations.request(running, started, (requestId) => {
        phase = 'registration';
        if (child !== running || retiring)
          throw new Error('The agent host stopped before registration.');
        const project = resolveBrain();
        if (project === null) registrations.resolve(requestId);
        else running.postMessage({ type: 'register', requestId, project });
      });
    } catch (err) {
      if (child === running) stop();
      throw new Error(
        `Agent host ${phase} failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  };

  function stop() {
    const running = child;
    if (!running || retiring) return;
    const escalation = setTimeout(() => {
      if (child !== running || running.kill()) return;
      running.on('spawn', () => {
        if (child === running && !running.kill())
          log.warn({ event: 'agent-host.stop-failed' }, '[agent-host] could not stop after spawn');
      });
    }, SHUTDOWN_GRACE_MS);
    retiring = { exited: Promise.withResolvers<void>(), escalation, retryEndpoint: false };
    ready = undefined;
    running.postMessage({ type: 'shutdown' });
    withdraw();
  }

  const warmNow = (): void => {
    if (retiring) return;
    try {
      void ensure().ready.catch(() => undefined);
    } catch (err) {
      log.warn({ event: 'agent-host.start-failed', err }, '[agent-host] could not start');
    }
  };

  return {
    warm(): void {
      if (environmentRead === undefined) warmNow();
      else void environmentRead().then(warmNow);
    },
    async refreshBrainIfRunning(resolveBrain: () => AgentBrain | null): Promise<void> {
      if (child === undefined || ready === undefined) return;
      await register(child, ready, resolveBrain);
    },
    async endpointFor(
      brain: AgentBrain,
      current: () => AgentBrain | null = () => brain,
    ): Promise<AgentHostEndpoint> {
      if (environmentRead !== undefined) await environmentRead();
      if (retiring) await waitForExit(retiring, 'endpoint');
      const running = ensure();
      let registered = false;
      await register(running.child, running.ready, () => {
        const project = current();
        if (project?.key !== brain.key) return null;
        registered = true;
        return project;
      });
      if (!registered) throw new Error('The window changed before registration.');
      const { url, token } = await running.ready;
      if (child !== running.child || retiring)
        throw new Error('The agent host stopped during registration.');
      const threadUrl = new URL('/collab/thread', url.replace(/^http/, 'ws'));
      threadUrl.searchParams.set('project', brain.key);
      threadUrl.searchParams.set('token', token);
      issuedEndpoint = true;
      return { threadUrl: threadUrl.toString(), apiBase: url, token };
    },
    async catalog(): Promise<AcpCatalogSuccess> {
      if (environmentRead !== undefined) await environmentRead();
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error('The agent host did not answer in time.'));
        }, AGENT_HOST_REPLY_TIMEOUT_MS);
      });
      try {
        if (retiring) await Promise.race([retiring.exited.promise, deadline]);
        const { url, token } = await Promise.race([ensure().ready, deadline]);
        const api = createLocalApiClient({
          origin: url,
          headers: { authorization: `Bearer ${token}` },
          fetch: fetchFrom,
          validation: 'full',
        });
        return await Promise.race([
          api.agents.catalog.get(undefined, { signal: abort.signal }),
          deadline,
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async terminalSession(
      project: AgentBrain,
      cli: TerminalCli,
      sessionId: TerminalSessionId,
    ): Promise<string> {
      if (environmentRead !== undefined) await environmentRead();
      if (retiring) await waitForExit(retiring, 'terminal');
      const running = ensure();
      return terminalFolders.request(running.child, running.ready, (requestId) => {
        if (child !== running.child || retiring)
          throw new Error('The agent host stopped before terminal setup.');
        running.child.postMessage({
          type: 'prepare-terminal-session',
          requestId,
          project,
          cli,
          sessionId,
        });
      });
    },
    async update(request: UpdateHoldRequest, onReport: (reply: UpdateHoldReply) => void) {
      if (environmentRead !== undefined) await environmentRead();
      const running = child;
      const started = ready;
      if (running === undefined || started === undefined || retiring) {
        holdListener = undefined;
        onReport({ kind: 'host-gone' });
        return;
      }
      holdEpoch += 1;
      const epoch = holdEpoch;
      holdListener = { epoch, onReport };
      void started.then(
        () => {
          if (child === running && !retiring)
            running.postMessage({ type: 'update', epoch, request });
        },
        () => undefined,
      );
    },
    stop,
  };
}
