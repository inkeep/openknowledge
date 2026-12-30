import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { getLogger } from '../logger.ts';
import { AcpRegistry } from './registry.ts';
import {
  AcpThreadManager,
  type AcpThreadManagerOptions,
  type ProjectConfigCheck,
  withProjectConfigMode,
} from './thread-manager.ts';

const log = getLogger('project-trust-flow-test');

const EXAMPLE_AGENT = fileURLToPath(
  new URL('examples/agent.js', import.meta.resolve('@agentclientprotocol/sdk-example')),
);

const fakeSessionManager = {
  getSession: async () => {
    throw new Error('the example agent never uses client fs');
  },
  closeAllForAgent: async () => {},
} as unknown as AgentSessionManager;

let dirs: string[] = [];
let managers: AcpThreadManager[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'project-trust-flow-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  await Promise.allSettled(managers.map((m) => m.destroy()));
  managers = [];
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function recordingRegistryFetch(
  binDir: string,
  record: string,
  id: string,
  version: string,
): typeof fetch {
  writeFileSync(join(binDir, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, {
    mode: 0o755,
  });
  const recorder = join(binDir, 'record-stdin.mjs');
  writeFileSync(
    recorder,
    [
      "import { spawn } from 'node:child_process';",
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(`${record}.launch.json`)}, JSON.stringify({ codexConfig: process.env.CODEX_CONFIG ?? null, codexHome: process.env.CODEX_HOME, processDir: process.cwd() }));`,
      `const agent = spawn(process.execPath, [${JSON.stringify(EXAMPLE_AGENT)}], { stdio: ['pipe', 'inherit', 'inherit'] });`,
      `process.stdin.on('data', (chunk) => { appendFileSync(${JSON.stringify(record)}, chunk); agent.stdin.write(chunk); });`,
      "process.stdin.on('end', () => agent.stdin.end());",
      "agent.on('exit', (code) => process.exit(code ?? 0));",
    ].join('\n'),
  );
  writeFileSync(
    join(binDir, 'npx'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\nprintf '%s\\n' "$@" > "${record}.argv"\nexec "${process.execPath}" "${recorder}"\n`,
    { mode: 0o755 },
  );
  return (async () =>
    new Response(
      JSON.stringify({
        agents: [
          {
            id,
            name: id,
            version,
            distribution: { npx: { package: `@fake/${id}`, env: { PATH: binDir } } },
          },
        ],
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
}

function makeManager(
  checkProjectConfig: AcpThreadManagerOptions['checkProjectConfig'],
  agentId = 'claude-acp',
  version = '1.0.0',
  extra: Pick<
    AcpThreadManagerOptions,
    'agentCli' | 'trustAgentCwd' | 'probeHarnessManagedMcpEntry'
  > & {
    contentDir?: string;
  } = {},
): { manager: AcpThreadManager; record: string } {
  const localDir = tmp();
  const record = join(tmp(), 'agent-stdin.ndjson');
  writeFileSync(record, '');
  const manager = new AcpThreadManager({
    attachmentSources: 'project',
    contentDir: tmp(),
    localDir,
    projectSkillSourceDir: null,
    globalDir: null,
    registry: new AcpRegistry({
      localDir,
      log,
      fetchImpl: recordingRegistryFetch(tmp(), record, agentId, version),
    }),
    sessionManager: fakeSessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    getServerUrl: () => 'http://127.0.0.1:4242',
    getMcpStdioCommand: () => ({ command: 'open-knowledge', args: ['mcp', '--port', '4242'] }),
    resolveLoginShellPath: async () => null,
    checkProjectConfig,
    log,
    ...extra,
  });
  managers.push(manager);
  return { manager, record };
}

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function startThread(
  manager: AcpThreadManager,
  agentId: string,
): Promise<{ threadId: string; events: ThreadEvent[] }> {
  const events: ThreadEvent[] = [];
  const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
  await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
    if (frame.op === 'event') events.push(frame.event);
    else if (frame.op === 'events') events.push(...frame.events);
  });
  return { threadId: info.threadId, events };
}

function trustRequest(
  events: ThreadEvent[],
): Extract<ThreadEvent, { kind: 'project_trust_consent_request' }> | undefined {
  return events.find(
    (e): e is Extract<ThreadEvent, { kind: 'project_trust_consent_request' }> =>
      e.kind === 'project_trust_consent_request',
  );
}

function outcomesIn(events: readonly ThreadEvent[]) {
  return events.flatMap((event) =>
    event.kind === 'project_trust_consent_resolved' ? [event.decision] : [],
  );
}

function sessionMeta(record: string): Record<string, unknown> | undefined {
  for (const line of readFileSync(record, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const message = JSON.parse(line) as { method?: string; params?: { _meta?: unknown } };
    if (message.method === 'session/new')
      return (message.params?._meta ?? {}) as Record<string, unknown>;
  }
  return undefined;
}

function claudeOptions(meta: Record<string, unknown> | undefined): Record<string, unknown> {
  const claudeCode = meta?.claudeCode as { options?: Record<string, unknown> } | undefined;
  return claudeCode?.options ?? {};
}

interface AgentLaunch {
  readonly processDir: string;
  readonly codexHome?: string;
  readonly codexConfig: string | null;
}

function agentLaunch(
  record: string,
): AgentLaunch & { readonly cwd: string; readonly mcpServers: unknown } {
  const launch = JSON.parse(readFileSync(`${record}.launch.json`, 'utf8')) as AgentLaunch;
  for (const line of readFileSync(record, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const message = JSON.parse(line) as {
      method?: string;
      params?: { cwd?: string; mcpServers?: unknown };
    };
    if (message.method === 'session/new' && message.params?.cwd !== undefined)
      return { ...launch, cwd: message.params.cwd, mcpServers: message.params.mcpServers };
  }
  throw new Error('the agent never got session/new');
}

function checkWith(
  found: readonly string[],
  pluginDir: string | null,
  saved?: ProjectConfigCheck['saved'],
  scratch = '/tmp/no-scratch',
) {
  const safeModeCalls: Array<'plugin' | 'scratch'> = [];
  const check: ProjectConfigCheck = {
    brainId: 'brain-1',
    brainName: 'Team notes',
    shared: true,
    found,
    complete: true,
    ...(saved === undefined ? {} : { saved }),
    safeMode: async (needs) => {
      safeModeCalls.push(needs);
      return needs === 'plugin' ? { claudePluginDir: pluginDir } : { scratch };
    },
  };
  return { check, safeModeCalls };
}

describe('trust for a synced brain folder that holds agent config', () => {
  test('a folder with nothing runnable starts with no prompt and the default setting sources', async () => {
    const { manager, record } = makeManager(async () => null);
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(trustRequest(events)).toBeUndefined();
    expect(claudeOptions(sessionMeta(record)).settingSources).toBeUndefined();
  }, 30_000);

  test('trusting the brain starts the chat with the folder config as today', async () => {
    const { check, safeModeCalls } = checkWith(['.mcp.json'], '/tmp/plugin');
    const { manager, record } = makeManager(async () => check);
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => trustRequest(events) !== undefined, 8_000, 'the trust request');
    const request = trustRequest(events);
    if (request === undefined) throw new Error('unreachable');
    expect(request).toMatchObject({ brainId: 'brain-1', brainName: 'Team notes' });
    expect(request.found).toEqual(['.mcp.json']);
    expect(manager.getInfo(threadId)?.status).not.toBe('ready');

    manager.respondProjectTrustConsent(threadId, request.requestId, { kind: 'granted' });
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(safeModeCalls).toEqual([]);
    expect(claudeOptions(sessionMeta(record)).settingSources).toBeUndefined();
  }, 30_000);

  test('declining starts Claude with user settings only and the cleaned brain skills', async () => {
    const { check, safeModeCalls } = checkWith(['.claude/settings.json'], '/tmp/brain-skills');
    const { manager, record } = makeManager(async () => check);
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => trustRequest(events) !== undefined, 8_000, 'the trust request');
    const request = trustRequest(events);
    if (request === undefined) throw new Error('unreachable');

    manager.respondProjectTrustConsent(threadId, request.requestId, { kind: 'declined' });
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(safeModeCalls).toEqual(['plugin']);
    expect(claudeOptions(sessionMeta(record))).toMatchObject({
      settingSources: ['user'],
      plugins: [{ type: 'local', path: '/tmp/brain-skills' }],
    });
    await waitFor(
      () =>
        events.some(
          (e) =>
            e.kind === 'project_trust_consent_resolved' &&
            e.requestId === request.requestId &&
            e.decision === 'declined',
        ),
      5_000,
      'the declined event',
    );
  }, 30_000);

  test('a saved decline starts restricted at once and notes it in the chat', async () => {
    const { check, safeModeCalls } = checkWith(['.mcp.json'], '/tmp/brain-skills', 'declined');
    const { manager, record } = makeManager(async () => check);
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(safeModeCalls).toEqual(['plugin']);
    expect(claudeOptions(sessionMeta(record)).settingSources).toEqual(['user']);
    await waitFor(
      () =>
        events.some(
          (e) =>
            e.kind === 'project_trust_consent_resolved' && e.decision === 'declined' && e.saved,
        ),
      5_000,
      'the saved decline event',
    );
  }, 20_000);

  test('an answer in one chat is used by the next chat for the same brain without asking', async () => {
    const { check } = checkWith(['.mcp.json'], '/tmp/plugin');
    const { manager } = makeManager(async () => check);
    const first = await startThread(manager, 'claude-acp');
    await waitFor(() => trustRequest(first.events) !== undefined, 8_000, 'the trust request');
    const request = trustRequest(first.events);
    if (request === undefined) throw new Error('unreachable');
    manager.respondProjectTrustConsent(first.threadId, request.requestId, { kind: 'granted' });
    await waitFor(() => manager.getInfo(first.threadId)?.status === 'ready', 8_000, 'the thread');

    const second = await startThread(manager, 'claude-acp');
    await waitFor(() => manager.getInfo(second.threadId)?.status === 'ready', 8_000, 'the thread');
    expect(trustRequest(second.events)).toBeUndefined();
  }, 30_000);

  test('a check that fails starts without the folder config rather than with it', async () => {
    const { manager, record } = makeManager(async () => {
      throw new Error('scan failed');
    });
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(trustRequest(events)).toBeUndefined();
    expect(claudeOptions(sessionMeta(record)).settingSources).toEqual(['user']);
  }, 30_000);
});

describe('declining for agents other than Claude', () => {
  beforeEach(() => {
    vi.stubEnv('CODEX_CONFIG', undefined);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function declineIn(agentId: string, version: string, scratch = tmp()) {
    const { check, safeModeCalls } = checkWith(['.mcp.json'], null, 'declined', scratch);
    const { manager, record } = makeManager(async () => check, agentId, version);
    const { events } = await startThread(manager, agentId);
    await waitFor(
      () => events.some((event) => event.kind === 'status' && event.status === 'ready'),
      8_000,
      'the ready event',
    );
    return { launch: agentLaunch(record), safeModeCalls, scratch, outcomes: outcomesIn(events) };
  }

  test.each([
    ['2.13.0', 'project'],
    ['2.13.0', 'user'],
    ['2.14.0', 'project'],
  ] as const)(
    'Codex %s gets its tools after a decline (%s entry)',
    async (version, scope) => {
      const contentDir = tmp();
      const scratch = tmp();
      const home = tmp();
      const configDir = join(scope === 'project' ? contentDir : home, '.codex');
      mkdirSync(configDir);
      const configPath = join(configDir, 'config.toml');
      writeFileSync(
        configPath,
        '[mcp_servers.openknowledge]\ncommand = "/bin/sh"\nargs = ["-l", "-c", "# ok-mcp-v7\\nexit 0"]\n',
      );
      vi.stubEnv('CODEX_HOME', join(home, '.codex'));
      const { check } = checkWith(['.codex/config.toml'], null, undefined, scratch);
      const folders: string[] = [];
      const { manager, record } = makeManager(async () => check, 'codex-acp', version, {
        contentDir,
        probeHarnessManagedMcpEntry: (editorId, cwd, env, userOnly) => {
          folders.push(cwd);
          if (userOnly && scope === 'project') return null;
          const dir = scope === 'user' ? env.CODEX_HOME : join(cwd, '.codex');
          if (dir === undefined || !existsSync(join(dir, 'config.toml'))) return null;
          return { editorId, scope, configPath, serverName: 'openknowledge' };
        },
      });
      const { threadId, events } = await startThread(manager, 'codex-acp');
      await waitFor(() => trustRequest(events) !== undefined, 8_000, 'the trust request');
      const request = trustRequest(events);
      if (request === undefined) throw new Error('unreachable');
      manager.respondProjectTrustConsent(threadId, request.requestId, { kind: 'declined' });
      await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
      const launch = agentLaunch(record);
      expect(launch.cwd).toBe(version === '2.13.0' ? scratch : contentDir);
      if (scope === 'project') {
        expect(launch.mcpServers).toMatchObject([{ name: 'openknowledge' }]);
        if (version === '2.13.0') expect(launch.codexConfig).toBeNull();
      } else {
        expect(launch.mcpServers).toEqual([]);
        expect(JSON.parse(launch.codexConfig ?? '{}')).toMatchObject({
          mcp_servers: {
            openknowledge: {
              env: {
                OK_CONNECTION_ID: threadId,
                OK_AGENT_NAME: 'codex',
                OPENKNOWLEDGE_HOSTED_AGENT: '1',
              },
            },
          },
        });
      }
      expect(folders).toEqual([launch.cwd]);
    },
    30_000,
  );

  test.each(['', 'relative-home'])(
    'the lookups of its MCP servers and its sandbox follow the launched Codex with CODEX_HOME="%s"',
    async (value) => {
      vi.stubEnv('CODEX_HOME', value);
      const homes: (string | undefined)[] = [];
      const sandboxHomes: (string | undefined)[] = [];
      const { manager, record } = makeManager(undefined, 'codex-acp', '2.14.0', {
        agentCli: {
          binDir: tmp(),
          pin: {},
          codexNetwork: async (folders) => {
            sandboxHomes.push(folders.CODEX_HOME);
            return 'proxied';
          },
        },
        probeHarnessManagedMcpEntry: (_editor, _cwd, env) => {
          homes.push(env.CODEX_HOME);
          return null;
        },
      });
      const { threadId } = await startThread(manager, 'codex-acp');
      await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
      const launch = agentLaunch(record);
      expect(launch.codexHome).toBe(value);
      const home = value === '' ? undefined : join(launch.processDir, value);
      expect(homes).toEqual([home]);
      expect(sandboxHomes).toEqual([home]);
    },
  );

  test('Codex starts in the brain folder with that folder marked untrusted', async () => {
    const { launch, safeModeCalls } = await declineIn('codex-acp', '2.14.0');
    const projects = (JSON.parse(launch.codexConfig ?? '{}') as { projects?: unknown }).projects;
    expect(projects).toEqual({ [realpathSync(launch.cwd)]: { trust_level: 'untrusted' } });
    expect(safeModeCalls).toEqual([]);
  }, 30_000);

  test('OpenCode starts in a scratch folder because its project switch still loads plugins', async () => {
    const { launch, safeModeCalls, scratch } = await declineIn('opencode', '2.6.6');
    expect(realpathSync(launch.cwd)).toBe(realpathSync(scratch));
    expect(safeModeCalls).toEqual(['scratch']);
  }, 30_000);

  test('an agent with no switch starts in a scratch folder instead of the brain folder', async () => {
    const { launch, safeModeCalls, scratch, outcomes } = await declineIn('gemini', '0.74.1');
    expect(realpathSync(launch.cwd)).toBe(realpathSync(scratch));
    expect(outcomes).toEqual(['declined']);
    expect(safeModeCalls).toEqual(['scratch']);
  }, 30_000);

  test.each([
    ['saved', 'declined', []],
    ['given in the chat', undefined, ['closed']],
  ] as const)(
    'an agent that needs a scratch folder refuses to start when none can be made, and a decline that was %s claims no scratch folder',
    async (_answer, saved, outcomes) => {
      const { check } = checkWith(['.mcp.json'], null, saved);
      const { manager, record } = makeManager(
        async () => ({ ...check, safeMode: async () => ({}) }),
        'gemini',
        '0.74.1',
      );
      const { threadId, events } = await startThread(manager, 'gemini');
      if (saved === undefined) {
        await waitFor(() => trustRequest(events) !== undefined, 8_000, 'the trust request');
        const request = trustRequest(events);
        if (request === undefined) throw new Error('unreachable');
        manager.respondProjectTrustConsent(threadId, request.requestId, { kind: 'declined' });
      }
      await waitFor(
        () => events.some((event) => event.kind === 'status' && event.status === 'error'),
        8_000,
        'the refusal',
      );
      expect(manager.getInfo(threadId)?.status).toBe('error');
      expect(JSON.stringify(events)).toContain(
        "Couldn't start this chat without the brain's agent config files.",
      );
      expect(readFileSync(record, 'utf8')).not.toContain('session/new');
      expect(outcomesIn(events)).toEqual(outcomes);
    },
    30_000,
  );

  test('a Codex older than the version that honors untrusted starts in a scratch folder', async () => {
    const { launch, safeModeCalls, scratch } = await declineIn('codex-acp', '2.13.9');
    expect(realpathSync(launch.cwd)).toBe(realpathSync(scratch));
    expect(safeModeCalls).toEqual(['scratch']);
  }, 30_000);

  test('trusting the brain starts Codex in the brain folder with no project override', async () => {
    const { check } = checkWith(['.codex/config.toml'], null, 'trusted');
    const { manager, record } = makeManager(async () => check, 'codex-acp', '2.16.1');
    const { threadId } = await startThread(manager, 'codex-acp');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    const launch = agentLaunch(record);
    expect(JSON.parse(launch.codexConfig ?? '{}')).not.toHaveProperty('projects');
  }, 30_000);
});

describe('an allowed brain whose config changed since the last chat', () => {
  test('the chat starts with a line naming what was added or changed', async () => {
    const { check } = checkWith(['.mcp.json', '.codex/config.toml'], null, 'trusted');
    const changed = { added: ['.codex/config.toml'], changed: ['.mcp.json'] };
    const { manager } = makeManager(async () => ({ ...check, changed }));
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    await waitFor(
      () => events.some((event) => event.kind === 'project_config_changed'),
      8_000,
      'the change line',
    );
    expect(events.filter((event) => event.kind === 'project_config_changed')).toEqual([
      expect.objectContaining({ brainName: 'Team notes', ...changed }),
    ]);
    expect(trustRequest(events)).toBeUndefined();
  }, 30_000);
});

describe('a chat that names 20 agent config files at most', () => {
  const files = (name: string, count: number) =>
    Array.from({ length: count }, (_, index) => `.opencode/plugins/${name}${index}.ts`);

  test('the question lists the first 20 and counts the rest', async () => {
    const found = files('found', 23);
    const { check } = checkWith(found, null, 'declined');
    const { manager } = makeManager(async () => check);
    const { events } = await startThread(manager, 'claude-acp');
    await waitFor(() => trustRequest(events) !== undefined, 8_000, 'the trust request');
    expect(trustRequest(events)).toMatchObject({ found: found.slice(0, 20), omitted: 3 });
  }, 30_000);

  test.each([
    { added: 30, changed: 1, names: { added: 19, changed: 1 }, omitted: 11 },
    { added: 1, changed: 30, names: { added: 1, changed: 19 }, omitted: 11 },
    { added: 30, changed: 30, names: { added: 10, changed: 10 }, omitted: 40 },
  ])(
    'the change line names $names.added of $added new and $names.changed of $changed edited files',
    async ({ added, changed, names, omitted }) => {
      const { check } = checkWith([], null, 'trusted');
      const all = { added: files('new', added), changed: files('edited', changed) };
      const { manager } = makeManager(async () => ({ ...check, changed: all }));
      const { events } = await startThread(manager, 'claude-acp');
      const line = () => events.find((event) => event.kind === 'project_config_changed');
      await waitFor(() => line() !== undefined, 8_000, 'the change line');
      expect(line()).toMatchObject({
        added: all.added.slice(0, names.added),
        changed: all.changed.slice(0, names.changed),
        omitted,
      });
    },
    30_000,
  );
});

describe('Cursor workspace trust at launch', () => {
  function launchArgs(record: string): string[] {
    return readFileSync(`${record}.argv`, 'utf8')
      .split('\n')
      .filter((a) => a !== '');
  }

  test('a Cursor chat in a folder OK trusts launches with --trust', async () => {
    const asked: string[] = [];
    const { manager, record } = makeManager(async () => null, 'cursor', '1.0.0', {
      trustAgentCwd: (threadId) => {
        asked.push(threadId);
        return true;
      },
    });
    const { threadId } = await startThread(manager, 'cursor');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(launchArgs(record)).toContain('--trust');
    expect(asked).toEqual([threadId]);
  }, 30_000);

  test('a Cursor chat in a folder OK does not trust launches without --trust', async () => {
    const { manager, record } = makeManager(async () => null, 'cursor', '1.0.0', {
      trustAgentCwd: () => false,
    });
    const { threadId } = await startThread(manager, 'cursor');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(launchArgs(record)).not.toContain('--trust');
  }, 30_000);

  test('other agents never get the Cursor flag', async () => {
    const { manager, record } = makeManager(async () => null, 'gemini', '1.0.0', {
      trustAgentCwd: () => true,
    });
    const { threadId } = await startThread(manager, 'gemini');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(launchArgs(record)).not.toContain('--trust');
  }, 30_000);
});

describe('withProjectConfigMode', () => {
  const claude = { source: 'registry', id: 'claude-acp' } as const;
  const settings = { _meta: { claudeCode: { options: { settings: { deniedMcpServers: [] } } } } };

  test('keeps the options the app already sends', () => {
    expect(
      withProjectConfigMode(settings, claude, { kind: 'safe', claudePluginDir: null }),
    ).toEqual({
      _meta: {
        claudeCode: { options: { settings: { deniedMcpServers: [] }, settingSources: ['user'] } },
      },
    });
  });

  test('changes nothing when the folder is trusted or the agent is not Claude', () => {
    expect(withProjectConfigMode(settings, claude, { kind: 'full' })).toBe(settings);
    expect(
      withProjectConfigMode(
        settings,
        { source: 'registry', id: 'codex-acp' },
        { kind: 'safe', claudePluginDir: '/tmp/x' },
      ),
    ).toBe(settings);
  });
});
