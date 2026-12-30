import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, type TestContext, vi } from 'vitest';
import type { AgentPresenceBroadcaster } from '../agent-presence.ts';
import type { AgentSessionManager } from '../agent-sessions.ts';
import type { LocalApiDispatch } from '../http/local-api-dispatch.ts';
import { getLogger, PinoLogger } from '../logger.ts';
import { AcpRegistry } from './registry.ts';
import { AcpThreadManager, type AcpThreadManagerOptions } from './thread-manager.ts';

export const log = getLogger('acp-thread-test');

export const fakeSessionManager = {
  getSession: async () => {
    throw new Error('example agent never uses client fs');
  },
  closeAllForAgent: async () => {},
} as unknown as AgentSessionManager;

let dirs: string[] = [];

let managers: AcpThreadManager[] = [];

let fileSinkLoggers: PinoLogger[] = [];

const createTempDir = () => mkdtempSync(join(tmpdir(), 'acp-thread-test-'));

export function tmp(): string {
  const d = createTempDir();
  dirs.push(d);
  return d;
}

export function fileSinkLogger(name: string, localDir: string): PinoLogger {
  const logger = new PinoLogger(name, {
    options: { level: 'info' },
    consoleFormat: 'json',
    fileSink: { projectDir: localDir, maxBytes: 1_000_000 },
  });
  fileSinkLoggers.push(logger);
  return logger;
}

const FAILURE_REPORT_RESERVE_MS = 2_000;

export const realNow = performance.now.bind(performance);

export let testDeadline = Number.POSITIVE_INFINITY;

function createManager(
  contentDir: AcpThreadManagerOptions['contentDir'],
  localDir: string,
  extra?: {
    acpPreviewAvailable?: boolean;
    acpPreviewDefault?: boolean;
    probePiAcpBridge?: AcpThreadManagerOptions['probePiAcpBridge'];
    ensurePiAcpBridge?: AcpThreadManagerOptions['ensurePiAcpBridge'];
    steerStallMs?: number;
    authenticateTimeoutMs?: number;
    handshakeTimeoutMs?: number;
    retryReplyWithinMs?: number;
    unwatchedTurnCancelMs?: number;
    unwatchedTurnKillMs?: number;
    turnStallMs?: number;
    resumedTurnQuietMs?: number;
    agentFileClaims?: AcpThreadManagerOptions['agentFileClaims'];
    permissionTimeoutMs?: number;
    isIgnoredPath?: (relPosix: string) => boolean;
    isExcludedPath?: (relPosix: string) => boolean;
    registry?: AcpRegistry;
    runtimeInstall?: AcpThreadManagerOptions['runtimeInstall'];
    resolveLoginShellPath?: () => Promise<string | null>;
    agentPresenceBroadcaster?: AgentPresenceBroadcaster;
    sessionManager?: AgentSessionManager;
    hostFileAccess?: boolean;
    environmentNote?: AcpThreadManagerOptions['environmentNote'];
    projectSkillReminder?: AcpThreadManagerOptions['projectSkillReminder'];
    onPromptSent?: AcpThreadManagerOptions['onPromptSent'];
    onThreadCreate?: AcpThreadManagerOptions['onThreadCreate'];
    onSessionEnd?: AcpThreadManagerOptions['onSessionEnd'];
    onThreadsChanged?: AcpThreadManagerOptions['onThreadsChanged'];
    localApi?: LocalApiDispatch;
    log?: PinoLogger;
    projectSkillSourceDir?: string | null;
    agentCli?: AcpThreadManagerOptions['agentCli'];
    checkProjectConfig?: AcpThreadManagerOptions['checkProjectConfig'];
    getMcpHttp?: AcpThreadManagerOptions['getMcpHttp'];
    resolveCloudMcp?: AcpThreadManagerOptions['resolveCloudMcp'];
    threadIdEnv?: boolean;
    terminalAuthAvailable?: boolean;
    globalDir?: string | null;
    legacyCwds?: readonly string[];
    testAgentsFile?: string;
    agentCapabilities?: AcpThreadManagerOptions['agentCapabilities'];
    openClock?: AcpThreadManagerOptions['openClock'];
    onOpenSettled?: AcpThreadManagerOptions['onOpenSettled'];
    probeHarnessManagedMcpEntry?: AcpThreadManagerOptions['probeHarnessManagedMcpEntry'];
    presenceOwner?: string;
    readDocText?: AcpThreadManagerOptions['readDocText'];
    updateHold?: AcpThreadManagerOptions['updateHold'];
    updateHoldClock?: AcpThreadManagerOptions['updateHoldClock'];
    maxThreads?: number;
  },
): AcpThreadManager {
  return new AcpThreadManager({
    attachmentSources: 'project',
    contentDir,
    localDir,
    testAgentsFile: join(localDir, 'acp-agents.json'),
    globalDir: null,
    registry: new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () => {
        throw new Error('offline test');
      }) as typeof fetch,
    }),
    sessionManager: fakeSessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    log,
    resolveLoginShellPath: async () => null,
    ...extra,
  });
}

export function makeManager(...args: Parameters<typeof createManager>): AcpThreadManager {
  const manager = createManager(...args);
  managers.push(manager);
  return manager;
}

export function internals(manager: AcpThreadManager): {
  sweep: () => void;
  pendingPermissionCount: (threadId: string) => number;
  toolReportWaits: (threadId: string) => number;
  turnActive: (threadId: string) => boolean;
  turnKind: (threadId: string) => string | undefined;
  openTurnRequests: (threadId: string) => number;
  child: (threadId: string) => ChildProcess | null | undefined;
  connectionOpen: (threadId: string) => boolean;
  sessionId: (threadId: string) => string | null | undefined;
  cwd: (threadId: string) => string | undefined;
  persisted: (threadId: string) => Promise<void>;
  afterUpdateSettled: () => Promise<void>;
} {
  const m = manager as unknown as {
    reapIdleThreads: () => void;
    afterUpdateSettling: Promise<void>;
    persistence: { whenIdle: (threadId: string) => Promise<void> };
    threads: Map<
      string,
      {
        pendingPermissions: Map<unknown, unknown>;
        toolCallReportWaiters: Map<unknown, unknown>;
        turn: { kind: string; open?: ReadonlySet<number> };
        agent: {
          child: ChildProcess;
          exited: boolean;
          conn: { signal: AbortSignal } | null;
        } | null;
        sessionId: string | null;
        cwd: string;
      }
    >;
  };
  return {
    sweep: () => m.reapIdleThreads(),
    pendingPermissionCount: (threadId) => m.threads.get(threadId)?.pendingPermissions.size ?? 0,
    toolReportWaits: (threadId) => m.threads.get(threadId)?.toolCallReportWaiters.size ?? 0,
    turnActive: (threadId) => (m.threads.get(threadId)?.turn.kind ?? 'idle') !== 'idle',
    turnKind: (threadId) => m.threads.get(threadId)?.turn.kind,
    openTurnRequests: (threadId) => m.threads.get(threadId)?.turn.open?.size ?? 0,
    child: (threadId) => {
      const thread = m.threads.get(threadId);
      if (thread === undefined) return undefined;
      if (thread.agent === null || thread.agent.exited) return null;
      return thread.agent.child;
    },
    connectionOpen: (threadId) => {
      const conn = m.threads.get(threadId)?.agent?.conn ?? null;
      return conn !== null && !conn.signal.aborted;
    },
    sessionId: (threadId) => m.threads.get(threadId)?.sessionId,
    cwd: (threadId) => m.threads.get(threadId)?.cwd,
    persisted: (threadId) => m.persistence.whenIdle(threadId),
    afterUpdateSettled: () => m.afterUpdateSettling,
  };
}

function waits(deadlineForTest: () => number) {
  async function waitUntil(pred: () => boolean, ms: number, what: string): Promise<void> {
    const allowedMs = Math.min(ms, deadlineForTest() - realNow());
    if (allowedMs <= 0) {
      throw new Error(`the test's wait budget was spent before waiting for ${what} began`);
    }
    const deadline = realNow() + allowedMs;
    while (!pred()) {
      if (realNow() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async function runOneTurn(
    manager: AcpThreadManager,
    agentId: string,
    prompt: string,
  ): Promise<string> {
    const info = await manager.createThread({ agent: { source: 'custom', id: agentId } });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      'agent ready',
    );
    manager.sendPrompt(info.threadId, prompt);
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'turn ended');
    return info.threadId;
  }

  return { waitUntil, runOneTurn };
}

export const { waitUntil, runOneTurn } = waits(() => testDeadline);

function deadlineFrom(timeout: number): number {
  return timeout > 0 ? realNow() + timeout - FAILURE_REPORT_RESERVE_MS : Number.POSITIVE_INFINITY;
}

export function setup({ expect, onTestFinished, task }: TestContext) {
  const deadline = deadlineFrom(task.timeout);
  return {
    expect,
    ...waits(() => deadline),
    tmp() {
      const dir = createTempDir();
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      return dir;
    },
    makeManager(...args: Parameters<typeof createManager>) {
      const manager = createManager(...args);
      onTestFinished(() => manager.destroy());
      return manager;
    },
  };
}

const RESUMABLE_AGENT_TOOL_NAME = 'mcp__open-knowledge-cloud__projects';

export const RESUMABLE_AGENT_SOURCE = `
const { appendFileSync, existsSync, readFileSync } = process.getBuiltinModule('node:fs');
if (process.env.FAKE_PID_FILE) appendFileSync(process.env.FAKE_PID_FILE, process.pid + '\\n');
const hangs = (method) =>
  process.env.FAKE_HANG_METHOD === method &&
  Boolean(process.env.FAKE_HANG_FILE) &&
  existsSync(process.env.FAKE_HANG_FILE);
const caps = (process.env.FAKE_CAPS ?? '').split(',').filter(Boolean);
const withConfig = process.env.FAKE_CONFIG === '1';
const withModes = Boolean(process.env.FAKE_MODES);
const modeIds = (process.env.FAKE_MODES || 'ask,plan').split(',');
let modeValue = modeIds[0];
const modeState = () => ({
  currentModeId: modeValue,
  availableModes: modeIds.map((id) => ({ id, name: id + '#' + process.pid })),
});
// applyInitialMode records a successful set locally rather than storing an
// agent-returned object, so unlike configOptions the mode cannot be proven to
// have reached the agent by inspecting the manager. This log is that proof:
// the test truncates it before resuming, so any line in it came from the
// process the resume started.
const logSetMode = (modeId) => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, modeId + '\\n');
};
// A resumed agent is a NEW process, so this resets to the default on every
// resume — which is exactly what a real agent does with a fresh session.
let modelValue = 'sonnet';
// The pid tags every option this process hands out, so a test can tell values
// that came from THIS session's response apart from ones the manager merely
// replayed out of the persisted meta.
const configOptions = () => [
  {
    id: 'model',
    name: 'Model#' + process.pid,
    type: 'select',
    category: 'model',
    currentValue: modelValue,
    options: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus' }],
  },
];
// FAKE_CONFIG_ON_RESUME=0 models an agent that resumes without reporting its
// config — legal per ACP, both response types mark configOptions optional.
const resumeReply = () => {
  const reportState = process.env.FAKE_CONFIG_ON_RESUME !== '0';
  const out = {};
  if (withConfig && reportState) out.configOptions = configOptions();
  if (withModes && reportState) out.modes = modeState();
  return out;
};
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (process.env.FAKE_SESSION_LOG && ['session/new', 'session/load', 'session/resume'].includes(msg.method)) appendFileSync(process.env.FAKE_SESSION_LOG, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
    if (process.env.FAKE_CWD_LOG && ['session/new', 'session/load', 'session/resume'].includes(msg.method)) appendFileSync(process.env.FAKE_CWD_LOG, JSON.stringify({ method: msg.method, cwd: process.cwd(), requestedCwd: msg.params.cwd, sessionId: msg.params.sessionId }) + '\\n');
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    const replyErr = (code, message) => write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    const notify = (update) =>
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-fixed', update } });
    const replyThenModelUpdate = (result) => {
      const model = process.env.FAKE_MODEL_AFTER_OPEN;
      if (!model) {
        reply(result);
        return;
      }
      const answer = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n';
      modelValue = model;
      const update = {
        sessionUpdate: 'config_option_update',
        configOptions: configOptions().map((option) => ({ ...option, description: 'published after the open reply' })),
      };
      process.stdout.write(
        answer +
          JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-fixed', update } }) +
          '\\n',
      );
    };
    if (msg.method === process.env.FAKE_SESSION_ERROR_METHOD) {
      replyErr(-32603, process.env.FAKE_SESSION_ERROR);
      continue;
    }
    const hung = hangs(msg.method);
    if (hung) appendFileSync(process.env.FAKE_HANG_FILE + '.received', msg.method + '\\n');
    const answerAtFile = process.env.FAKE_HANG_FILE ? process.env.FAKE_HANG_FILE + '.answer-at' : '';
    const answerAt = answerAtFile && existsSync(answerAtFile) ? Number(readFileSync(answerAtFile, 'utf8')) : null;
    if (msg.method === 'session/load' && (answerAt !== null || Number(process.env.FAKE_LOAD_REPLAY_MS || 0) > 0)) {
      const replayEndsAt = answerAt ?? Date.now() + Number(process.env.FAKE_LOAD_REPLAY_MS);
      const trailEndsAt = replayEndsAt + Number(process.env.FAKE_LOAD_TRAIL_MS || 0);
      let answered = false;
      const replaying = setInterval(() => {
        notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } });
        if (Date.now() < replayEndsAt) return;
        if (!answered && !hung) reply(resumeReply());
        answered = true;
        if (Date.now() >= trailEndsAt) clearInterval(replaying);
      }, 100);
      continue;
    }
    if (hung) continue;
    if (msg.method === 'initialize') {
      const agentCapabilities = {};
      if (caps.includes('load')) agentCapabilities.loadSession = true;
      if (caps.includes('directories')) agentCapabilities.sessionCapabilities = { additionalDirectories: {} };
      if (caps.includes('resume')) agentCapabilities.sessionCapabilities = { ...agentCapabilities.sessionCapabilities, resume: {} };
      const hangSwitchOn = Boolean(process.env.FAKE_HANG_FILE) && existsSync(process.env.FAKE_HANG_FILE);
      const initDelayMs = hangSwitchOn ? Number(process.env.FAKE_INIT_DELAY_MS || 0) : 0;
      if (initDelayMs > 0) setTimeout(() => reply({ protocolVersion: 1, agentCapabilities }), initDelayMs);
      else reply({ protocolVersion: 1, agentCapabilities });
    } else if (msg.method === 'session/new') {
      const newSession = { sessionId: 'sess-fixed' };
      if (withConfig) newSession.configOptions = configOptions();
      if (withModes) newSession.modes = modeState();
      replyThenModelUpdate(newSession);
      notify({
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'fresh_only', description: 'advertised on session/new only' }],
      });
    } else if (msg.method === 'session/set_config_option') {
      if (msg.params.configId === 'model') modelValue = msg.params.value;
      reply({ configOptions: configOptions() });
    } else if (msg.method === 'session/set_mode') {
      if (
        msg.params.modeId === process.env.FAKE_REFUSED_MODE ||
        !modeState().availableModes.some((m) => m.id === msg.params.modeId)
      ) {
        replyErr(-32602, 'unknown mode');
      } else {
        modeValue = msg.params.modeId;
        logSetMode(msg.params.modeId);
        reply({});
      }
    } else if (msg.method === 'session/prompt') {
      if (process.env.FAIL_PROMPT === '1') {
        replyErr(-32603, 'prompt failed');
      } else {
        if (process.env.FAKE_TOOL_FAILURE_CODE && msg.params.prompt[0].text.endsWith('call-tool')) {
          const toolName = process.env.FAKE_TOOL_NAME ?? '${RESUMABLE_AGENT_TOOL_NAME}'; notify({ sessionUpdate: 'tool_call', toolCallId: 't1', title: process.env.FAKE_TOOL_TITLE || 'mcp__open-knowledge-cloud__projects', status: 'in_progress', ...(toolName === '' ? {} : { _meta: { claudeCode: { toolName } } }) });
          notify({
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            status: 'failed',
            rawOutput: { structuredContent: { error: {
              code: process.env.FAKE_TOOL_FAILURE_CODE,
              ...(process.env.FAKE_TOOL_RETRYABLE ? { retryable: process.env.FAKE_TOOL_RETRYABLE === 'true' } : {}),
              ...(process.env.FAKE_TOOL_APPLIED_NOTHING === 'true' ? { data: { appliedNothing: true } } : {}),
            } } },
          });
          if (process.env.FAKE_TOOL_SECOND_RETRYABLE) {
            notify({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'mcp__open-knowledge-cloud__exec', status: 'in_progress', _meta: { claudeCode: { toolName: 'mcp__open-knowledge-cloud__exec' } } });
            notify({
              sessionUpdate: 'tool_call_update',
              toolCallId: 't2',
              status: 'failed',
              rawOutput: { structuredContent: { error: { code: process.env.FAKE_TOOL_FAILURE_CODE, retryable: process.env.FAKE_TOOL_SECOND_RETRYABLE === 'true' } } },
            });
          }
        }
        notify({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'echo:' + msg.params.prompt[0].text },
        });
        reply({ stopReason: 'end_turn' });
      }
    } else if (msg.method === 'session/load') {
      if (process.env.FAIL_LOAD === '1' || msg.params.sessionId !== 'sess-fixed') {
        replyErr(-32002, 'unknown session');
      } else {
        notify({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old-user' } });
        notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old-agent' } });
        reply(resumeReply());
      }
    } else if (msg.method === 'session/resume') {
      if (msg.params.sessionId !== 'sess-fixed') replyErr(-32002, 'unknown session');
      // Holding the reply widens the window between the manager clearing
      // 'archived' and the session actually being back, which is the state a
      // concurrency guard has to be tested against.
      else if (Number(process.env.FAKE_RESUME_DELAY_MS ?? 0) > 0)
        setTimeout(() => reply(resumeReply()), Number(process.env.FAKE_RESUME_DELAY_MS));
      else replyThenModelUpdate(resumeReply());
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`;

const RESUMABLE_AGENT_SWITCHES_OFF: Readonly<Record<string, string>> = {
  FAIL_LOAD: '',
  FAIL_PROMPT: '',
  FAKE_CAPS: '',
  FAKE_CONFIG: '',
  FAKE_CONFIG_ON_RESUME: '',
  FAKE_CWD_LOG: '',
  FAKE_HANG_FILE: '',
  FAKE_HANG_METHOD: '',
  FAKE_INIT_DELAY_MS: '',
  FAKE_LOAD_REPLAY_MS: '',
  FAKE_LOAD_TRAIL_MS: '',
  FAKE_LOG: '',
  FAKE_MODEL_AFTER_OPEN: '',
  FAKE_MODES: '',
  FAKE_PID_FILE: '',
  FAKE_REFUSED_MODE: '',
  FAKE_RESUME_DELAY_MS: '',
  FAKE_SESSION_ERROR: '',
  FAKE_SESSION_ERROR_METHOD: '',
  FAKE_SESSION_LOG: '',
  FAKE_TOOL_APPLIED_NOTHING: '',
  FAKE_TOOL_FAILURE_CODE: '',
  FAKE_TOOL_NAME: RESUMABLE_AGENT_TOOL_NAME,
  FAKE_TOOL_RETRYABLE: '',
  FAKE_TOOL_SECOND_RETRYABLE: '',
  FAKE_TOOL_TITLE: '',
};

export function writeResumableAgentEntry(
  localDir: string,
  id: string,
  env: Record<string, string>,
): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(agentPath, RESUMABLE_AGENT_SOURCE);
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      {
        id,
        name: `Fake ${id}`,
        command: 'node',
        args: [agentPath],
        env: { ...RESUMABLE_AGENT_SWITCHES_OFF, ...env },
      },
    ]),
  );
}

export interface RequestingAgentOptions {
  loadable?: boolean;
  resumable?: boolean;
  resumeBody?: string;
  loadBody?: string;
  initMeta?: unknown;
  steeringBody?: string;
  wireLog?: string;
  embeddedContext?: true;
}

export function writeRequestingAgentScript(
  agentPath: string,
  promptBody: string,
  options: RequestingAgentOptions = {},
): void {
  const steeringHandler =
    options.steeringBody === undefined
      ? ''
      : `} else if (msg.method === '_session/steering') {
      handleSteering(msg).catch((err) => {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
      });
    `;
  const initMeta =
    options.initMeta === undefined ? '' : `, _meta: ${JSON.stringify(options.initMeta)}`;
  const resumeHandler =
    options.resumeBody === undefined
      ? ''
      : `} else if (msg.method === 'session/resume') {
      handleResume(msg);
    `;
  const loadHandler =
    options.loadBody === undefined
      ? ''
      : `} else if (msg.method === 'session/load') {
      handleLoad(msg);
    `;
  const capabilities = JSON.stringify({
    ...(options.resumable === true
      ? { sessionCapabilities: { resume: {} } }
      : options.loadable === true
        ? { loadSession: true }
        : {}),
    ...(options.embeddedContext === true && { promptCapabilities: { embeddedContext: true } }),
  });
  writeFileSync(
    agentPath,
    `
import { appendFileSync as appendToWireLog } from 'node:fs';
const WIRE_LOG = ${JSON.stringify(options.wireLog ?? null)};
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let nextId = 1000;
const pending = new Map();
const request = (method, params) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    write({ jsonrpc: '2.0', id, method, params: { sessionId: 'sess-1', ...params } });
  });
const notify = (update) =>
  write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update } });
let clientCaps = {};
let cancelled = false;
let sessionParams = {};
let sessionMethod = '';
async function handlePrompt(msg) {
  cancelled = false;
  const finish = () => write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  const finishCancelled = () =>
    write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
${promptBody}
}
async function handleResume(msg) {
  const refuse = (message) =>
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message } });
${options.resumeBody ?? ''}
}
async function handleLoad(msg) {
${options.loadBody ?? ''}
}
async function handleSteering(msg) {
  const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
  const refuse = (message) =>
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message } });
${options.steeringBody ?? ''}
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (WIRE_LOG !== null && msg.method !== undefined) appendToWireLog(WIRE_LOG, msg.method + '\\n');
    if (msg.method === undefined && msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
      continue;
    }
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    if (['session/new', 'session/load', 'session/resume'].includes(msg.method)) {
      sessionParams = msg.params;
      sessionMethod = msg.method;
    }
    if (msg.method === 'initialize') {
      clientCaps = (msg.params && msg.params.clientCapabilities) || {};
      reply({ protocolVersion: 1, agentCapabilities: ${capabilities}${initMeta} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 'sess-1' });
    ${resumeHandler}${loadHandler}${steeringHandler}} else if (msg.method === 'session/cancel') {
      // A notification, so no reply — the prompt loop is what reads the flag.
      cancelled = true;
    } else if (msg.method === 'session/prompt') {
      handlePrompt(msg).catch((err) => {
        notify({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'agent-error:' + err.message },
        });
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
}

export function writeRequestingAgentEntry(
  localDir: string,
  id: string,
  promptBody: string,
  options: RequestingAgentOptions = {},
): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeRequestingAgentScript(agentPath, promptBody, options);
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

export function cleanUpAfterEachTest(): void {
  beforeEach(({ task }) => {
    if (!task.concurrent) testDeadline = deadlineFrom(task.timeout);
  });

  afterEach(async ({ task }) => {
    if (task.concurrent) return;
    testDeadline = Number.POSITIVE_INFINITY;
    await Promise.allSettled(managers.map((m) => m.destroy()));
    managers = [];
    vi.restoreAllMocks();
    await Promise.allSettled(fileSinkLoggers.map((logger) => logger.flushFileSink()));
    fileSinkLoggers = [];
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });
}
